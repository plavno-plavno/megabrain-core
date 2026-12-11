import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import { MockActivityEnvironment } from "@temporalio/testing";
import { CortexClient } from "@megabrain/auth";
import { startStub, type RunningStub } from "@megabrain/cortex-stub";
import { PresenceRegistry, RedisStreamPort } from "@megabrain/stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { emailChannel, whatsappChannel } from "./channels.js";
import { createNotifyActivities, type NotifyInput } from "./notify.js";

// Tasks 13.1–13.3, 13.5, 13.7, 13.8 on testbed: Redis stream, Mailpit (SMTP), cortex stub for contacts,
// HTTP stub for WhatsApp Cloud API (the real provider sandbox requires a customer account).
const MAILPIT = "http://127.0.0.1:18025";
const redis = new Redis(process.env.MB_REDIS_URL ?? "redis://127.0.0.1:16379");

interface WaRequest {
  to: string;
  template: { name: string; components: { parameters: { text: string }[] }[] };
  biz_opaque_callback_data: string;
}

describe("notifications: доставка", () => {
  let stub: RunningStub;
  let wa: Server;
  let waUrl: string;
  const waRequests: WaRequest[] = [];
  let waStatus = 200;
  const tag = randomUUID().slice(0, 8);
  const stream = new RedisStreamPort({ redis, keyPrefix: `test:${tag}:stream:` });
  const presence = new PresenceRegistry(redis, 60, `test:${tag}:presence:`);

  const mails = async (subject: string): Promise<{ To: { Address: string }[]; Subject: string; Snippet: string }[]> => {
    const res = await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`subject:"${subject}"`)}`);
    return ((await res.json()) as { messages: { To: { Address: string }[]; Subject: string; Snippet: string }[] }).messages;
  };
  const acts = (withWhatsapp = true) =>
    createNotifyActivities({
      stream,
      presence,
      redis,
      cortex: new CortexClient(stub.clientOptions),
      email: emailChannel({ host: "127.0.0.1", port: 11025, from: "megabrain@example.com" }),
      ...(withWhatsapp ? { whatsapp: whatsappChannel({ phoneNumberId: "123", token: async () => "wa-token", template: { name: "watch_fired", language: "ru" }, baseUrl: waUrl }) } : {}),
    });
  const run = (input: NotifyInput, withWhatsapp = true) => new MockActivityEnvironment().run(acts(withWhatsapp).notifyOwner, input);
  const n = (over: Partial<NotifyInput> = {}): NotifyInput => ({ tenant: "acme", userId: "user:42", notificationId: `n-${randomUUID()}`, title: `Наблюдение ${tag} ${randomUUID().slice(0, 4)}`, body: "Условие выполнено: скидка 20%", ...over });

  beforeAll(async () => {
    stub = await startStub((c) => {
      (c.users["user:7"] as { phone: string | null }).phone = null;
      // User without email (not provided by SSO) and without phone number.
      c.users["user:8"] = { ...(c.users["user:7"] as object), email: null, phone: null } as (typeof c.users)[string];
    });
    wa = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        waRequests.push(JSON.parse(body) as WaRequest);
        res.writeHead(waStatus, { "content-type": "application/json" }).end(waStatus === 200 ? '{"messages":[{"id":"wamid.1"}]}' : '{"error":{"message":"bad number"}}');
      });
    });
    await new Promise<void>((r) => wa.listen(0, "127.0.0.1", r));
    waUrl = `http://127.0.0.1:${(wa.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    for (const k of await redis.keys(`test:${tag}:*`)) await redis.del(k);
    redis.disconnect();
    wa.close();
    await stub.close();
  });

  it("notifications: Клиент открыт — уведомление приходит в клиент, внешний канал не нужен", async () => {
    await presence.announce("acme", "user:42", { deviceId: "dev-1", capabilities: [], roots: [], gatewayId: "g", connectionId: "c", updatedAt: Date.now() });
    const input = n();
    expect(await run(input)).toEqual({ delivered: "client" });
    const ev = (await stream.readAfter("harness/acme/user:42", undefined)).records.map((r) => r.event);
    expect(ev.some((e) => e.type === "notification" && e.notificationId === input.notificationId)).toBe(true);
    expect(await mails(input.title)).toEqual([]);
    await presence.leave("acme", "user:42", "dev-1", "c");
  });

  it("notifications: Клиент закрыт и Канал не задан — уведомление уходит на e-mail из профиля", async () => {
    const input = n();
    expect(await run(input)).toEqual({ delivered: "email" });
    const m = await mails(input.title);
    expect(m).toHaveLength(1);
    expect(m[0]?.To[0]?.Address).toBe("user42@example.com");
  });

  it("notifications: Повтор после сбоя — адресат получает уведомление один раз", async () => {
    const input = n();
    await run(input);
    expect(await run(input)).toEqual({ delivered: "duplicate" });
    expect(await mails(input.title)).toHaveLength(1);
  });

  it("notifications: Канал задан наблюдением — WhatsApp по шаблону на номер из профиля", async () => {
    const input = n({ channel: "whatsapp" });
    expect(await run(input)).toEqual({ delivered: "whatsapp" });
    const req = waRequests.find((r) => r.biz_opaque_callback_data === input.notificationId);
    expect(req?.to).toBe("375291234567");
    expect(req?.template.name).toBe("watch_fired");
  });

  it("notifications: В профиле нет номера телефона — уходит на e-mail, замена фиксируется", async () => {
    const input = n({ userId: "user:7", channel: "whatsapp" });
    expect(await run(input)).toEqual({ delivered: "email", fallback: "no_phone" });
  });

  it("notifications: Нет ни e-mail, ни WhatsApp — уведомление остаётся только в клиенте, внешней отправки нет", async () => {
    const input = n({ userId: "user:8" });
    expect(await run(input)).toEqual({ delivered: "client", fallback: "no_external_contact" });
    expect(await run(n({ userId: "user:8", channel: "whatsapp" }))).toEqual({ delivered: "client", fallback: "no_external_contact" });
    expect(await mails(input.title)).toHaveLength(0);
    const { records } = await stream.readAfter("harness/acme/user:8", undefined);
    expect(JSON.stringify(records)).toContain(input.notificationId);
  });

  it("notifications: Провайдер отклонил сообщение — один раз на e-mail", async () => {
    waStatus = 400;
    const input = n({ channel: "whatsapp" });
    expect(await run(input)).toEqual({ delivered: "email", fallback: "whatsapp_rejected" });
    expect(await mails(input.title)).toHaveLength(1);
    waStatus = 200;
  });

  it("notifications: Канал не настроен в установке — WhatsApp недоступен, письмо на e-mail", async () => {
    const input = n({ channel: "whatsapp" });
    expect(await run(input, false)).toEqual({ delivered: "email", fallback: "whatsapp_not_configured" });
  });

  it("notifications: Срабатывание наблюдения — во внешний канал только короткий текст, без всей страницы", async () => {
    const input = n({ body: `Условие выполнено: ${"очень длинная страница ".repeat(200)}` });
    await run(input);
    const m = await mails(input.title);
    expect(m[0]?.Snippet.length ?? 0).toBeLessThan(600);
  });

  it("notifications: Внешний канал недоступен — activity падает временной ошибкой и повторяется по политике", async () => {
    const broken = createNotifyActivities({
      stream,
      presence,
      redis,
      cortex: new CortexClient(stub.clientOptions),
      email: emailChannel({ host: "127.0.0.1", port: 9, from: "x@example.com" }),
    });
    const err = await new MockActivityEnvironment().run(broken.notifyOwner, n()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as { nonRetryable?: boolean }).nonRetryable).not.toBe(true);
  });
});

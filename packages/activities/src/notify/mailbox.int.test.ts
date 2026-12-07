import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import { CortexClient } from "@megabrain/auth";
import { startStub, type RunningStub } from "@megabrain/cortex-stub";
import { PresenceRegistry, RedisStreamPort } from "@megabrain/stream";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { emailChannel, mailboxSender, whatsappCodeSender } from "./channels.js";
import { createNotifyActivities, type NotifyInput } from "./notify.js";

// cortex change notification-setup-wizard, задачи 3.2–3.3: письмо через подключённый ящик (заглушки Gmail API и
// Microsoft Graph), резервный SMTP (Mailpit), код подтверждения номера шаблоном WhatsApp, пробное уведомление.
const MAILPIT = "http://127.0.0.1:18025";
const redis = new Redis(process.env.MB_REDIS_URL ?? "redis://127.0.0.1:16379");

interface Hit {
  path: string;
  auth: string;
  body: Record<string, unknown>;
}

describe("notifications: подключённый ящик и код подтверждения", () => {
  let stub: RunningStub;
  let api: Server;
  let apiUrl: string;
  const hits: Hit[] = [];
  let apiStatus = 202;
  const tag = randomUUID().slice(0, 8);
  const vid = randomUUID();
  const stream = new RedisStreamPort({ redis, keyPrefix: `test:${tag}:stream:` });
  const presence = new PresenceRegistry(redis, 60, `test:${tag}:presence:`);
  const mails = async (subject: string) => {
    const res = await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`subject:"${subject}"`)}`);
    return ((await res.json()) as { messages: { To: { Address: string }[] }[] }).messages;
  };
  const acts = () =>
    createNotifyActivities({
      stream,
      presence,
      redis,
      cortex: new CortexClient(stub.clientOptions),
      email: emailChannel({ host: "127.0.0.1", port: 11025, from: "megabrain@example.com" }),
      mailbox: mailboxSender({ gmailBaseUrl: apiUrl, graphBaseUrl: apiUrl }),
      phoneCode: whatsappCodeSender({ phoneNumberId: "123", token: async () => "wa-token", template: { name: "megabrain_verification_code", language: "ru" }, baseUrl: apiUrl }),
    });
  const n = (userId: string, over: Partial<NotifyInput> = {}): NotifyInput => ({
    tenant: "acme",
    userId,
    notificationId: `n-${randomUUID()}`,
    title: `Задача готова ${tag} ${randomUUID().slice(0, 4)}`,
    body: "Отчёт собран",
    ...over,
  });

  beforeAll(async () => {
    stub = await startStub((c) => {
      const base = c.users["user:7"] as object;
      c.users["user:20"] = { ...base, email: "ivan@corp.example", phone: null, mailbox: { provider: "google", address: "ivan@gmail.test", state: "connected" } } as (typeof c.users)[string];
      c.users["user:21"] = { ...base, email: null, phone: null, mailbox: { provider: "microsoft", address: "anna@outlook.test", state: "connected" } } as (typeof c.users)[string];
      c.users["user:22"] = { ...base, email: "olga@corp.example", phone: null, mailbox: { provider: "google", address: "olga@gmail.test", state: "reauth_required" } } as (typeof c.users)[string];
      c.phoneVerifications["user:23"] = { [vid]: { phone: "+48512345678", code: "482913" } };
    });
    api = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        hits.push({ path: req.url ?? "", auth: req.headers.authorization ?? "", body: JSON.parse(body || "{}") as Record<string, unknown> });
        res.writeHead(apiStatus, { "content-type": "application/json" }).end("{}");
      });
    });
    await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
    apiUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  });
  beforeEach(() => {
    hits.length = 0;
    apiStatus = 202;
  });
  afterAll(async () => {
    for (const k of await redis.keys(`test:${tag}:*`)) await redis.del(k);
    await redis.del(`mb:phone-code:${vid}`);
    redis.disconnect();
    api.close();
    await stub.close();
  });

  it("Gmail: письмо уходит через Gmail API от имени ящика самому пользователю, не по SMTP", async () => {
    const input = n("user:20");
    expect(await acts().notifyOwner(input)).toEqual({ delivered: "email", via: "google" });
    const hit = hits.find((h) => h.path === "/gmail/v1/users/me/messages/send");
    expect(hit?.auth).toBe("Bearer stub-google-token");
    const raw = Buffer.from(hit?.body.raw as string, "base64url").toString("utf8");
    expect(raw).toContain("To: ivan@gmail.test");
    expect(raw).toContain(`Subject: =?UTF-8?B?${Buffer.from(input.title).toString("base64")}?=`);
    expect(await mails(input.title)).toHaveLength(0);
  });

  it("Outlook: письмо через Microsoft Graph; адреса в профиле нет — используется адрес ящика", async () => {
    const input = n("user:21");
    expect(await acts().notifyOwner(input)).toEqual({ delivered: "email", via: "microsoft" });
    const hit = hits.find((h) => h.path === "/v1.0/me/sendMail");
    const msg = hit?.body.message as { subject: string; toRecipients: { emailAddress: { address: string } }[] };
    expect(msg.subject).toBe(input.title);
    expect(msg.toRecipients[0]?.emailAddress.address).toBe("anna@outlook.test");
    expect(hit?.body.saveToSentItems).toBe(false);
  });

  it("Доступ к ящику отозван: письмо по SMTP на адрес из профиля, замена фиксируется", async () => {
    const input = n("user:22");
    expect(await acts().notifyOwner(input)).toEqual({ delivered: "email", fallback: "mailbox_reauth_required" });
    expect(hits).toHaveLength(0);
    const m = await mails(input.title);
    expect(m[0]?.To[0]?.Address).toBe("olga@corp.example");
  });

  it("провайдер отклонил письмо (401) — резервный SMTP; без адреса в профиле — отказ без повторов", async () => {
    apiStatus = 401;
    const a = n("user:20");
    expect(await acts().notifyOwner(a)).toEqual({ delivered: "email", fallback: "mailbox_rejected" });
    expect(await mails(a.title)).toHaveLength(1);
    const err = await acts()
      .notifyOwner(n("user:21"))
      .catch((e: unknown) => e);
    expect((err as { nonRetryable?: boolean }).nonRetryable).toBe(true);
  });

  it("повтор того же уведомления через ящик не даёт второго письма", async () => {
    const input = n("user:20");
    await acts().notifyOwner(input);
    expect(await acts().notifyOwner(input)).toEqual({ delivered: "duplicate" });
    expect(hits.filter((h) => h.path.includes("messages/send"))).toHaveLength(1);
  });

  it("код подтверждения: номер и код берутся из cortex, отправка шаблоном один раз", async () => {
    expect(await acts().sendPhoneCode("acme", "user:23", vid)).toEqual({ sent: true });
    expect(await acts().sendPhoneCode("acme", "user:23", vid)).toEqual({ sent: false });
    const sent = hits.filter((h) => h.path === "/123/messages");
    expect(sent).toHaveLength(1);
    const body = sent[0]?.body as { to: string; template: { name: string; components: { parameters: { text: string }[] }[] } };
    expect(body.to).toBe("48512345678");
    expect(body.template.name).toBe("megabrain_verification_code");
    expect(body.template.components.map((c) => c.parameters[0]?.text)).toEqual(["482913", "482913"]);
  });

  it("пробное уведомление уходит во внешний канал даже при открытом клиенте", async () => {
    await presence.announce("acme", "user:20", { deviceId: "d", capabilities: [], roots: [], gatewayId: "g", connectionId: "c", updatedAt: Date.now() });
    try {
      expect(await acts().sendTest("acme", "user:20", randomUUID())).toEqual({ delivered: "email", via: "google" });
    } finally {
      await presence.leave("acme", "user:20", "d", "c");
    }
  });
});

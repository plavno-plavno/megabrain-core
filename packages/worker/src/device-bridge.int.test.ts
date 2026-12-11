import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { S3BlobStore, ScriptedLanguageModel, type ScriptedReply } from "@megabrain/activities";
import { TokenVerifier } from "@megabrain/auth";
import type { ServerMessage, StreamEvent } from "@megabrain/contracts";
import { startStub, type RunningStub } from "@megabrain/cortex-stub";
import { openClient, startGateway, TemporalRuntime, type Gateway, type TestClient } from "@megabrain/gateway";
import { DeviceRevocations, StreamHub } from "@megabrain/stream";
import { snapshotQuery } from "@megabrain/workflows";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRuntime, type Runtime } from "./runtime.js";

// Tasks 10.1–10.3, 10.5 on staging: a local tool call from the harness reaches the device through the gateway,
// another gateway instance receives the response and completes the activity; offline fails fast; farm is denied.
const env = { temporal: "127.0.0.1:7233", redis: process.env.MB_REDIS_URL ?? "redis://127.0.0.1:16379" };
const s3 = { endpoint: "http://127.0.0.1:18333", bucket: "megabrain", accessKeyId: "megabrain", secretAccessKey: "megabrain-dev-secret", prefix: `test/${process.pid}-${Date.now()}/` };  // separate prefix: tests do not touch staging texts (platform/)

type Prompt = LanguageModelV4CallOptions["prompt"];
const userText = (p: Prompt) => {
  const m = [...p].reverse().find((x) => x.role === "user");
  return m && Array.isArray(m.content) ? m.content.map((c) => ("text" in c ? c.text : "")).join("") : "";
};

function script(o: LanguageModelV4CallOptions): ScriptedReply {
  const last = o.prompt[o.prompt.length - 1];
  const text = userText(o.prompt);
  if (last?.role === "user") {
    if (text.includes("снова")) return { delayMs: 300, toolCalls: [{ id: `s-${randomUUID().slice(0, 6)}`, name: "fs_search", input: { root: "r1", query: "Ромашка" } }] };
    if (text.includes("договоры")) return { toolCalls: [{ id: `s-${randomUUID().slice(0, 6)}`, name: "fs_search", input: { root: "r1", query: "Ромашка" } }] };
    if (text.includes("политик") || text.includes("молчит")) return { toolCalls: [{ id: `r-${randomUUID().slice(0, 6)}`, name: "fs_read", input: { root: "r1", path: "secret.txt" } }] };
    if (text.includes("наблюдай")) return { toolCalls: [{ id: `w-${randomUUID().slice(0, 6)}`, name: "create_watch", input: { url: "http://127.0.0.1:1/promo", condition: "скидка", interval: "1h", until: new Date(Date.now() + 86_400_000).toISOString() } }] };
    if (text.includes("медленн")) return { delayMs: 2_000, text: ["Готово медленно"] };
    if (text.includes("большой")) return { toolCalls: [{ id: `r-${randomUUID().slice(0, 6)}`, name: "fs_read", input: { root: "r1", path: "big.txt" } }] };
    return { text: ["ок"] };
  }
  return { text: [`Результат: ${JSON.stringify(last).slice(0, 300)}`] };
}

describe("device-tools-bridge: сквозной на стенде", () => {
  const tag = randomUUID().slice(0, 8);
  let stub: RunningStub;
  let rt: Runtime;
  const gateways: Gateway[] = [];
  const clients: TestClient[] = [];
  const model = new ScriptedLanguageModel(script);
  const key = "harness/acme/user:42";
  const events = async (): Promise<StreamEvent[]> => (await rt.stream.readAfter(key, undefined)).records.map((r) => r.event);
  const until = async (fn: () => Promise<boolean> | boolean, ms = 30_000) => {
    const deadline = Date.now() + ms;
    while (!(await fn())) {
      if (Date.now() > deadline) throw new Error("timeout");
      await delay(100);
    }
  };
  const session = async (deviceId?: string) =>
    ((await (await fetch(`${stub.baseUrl}/stub/session`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ userId: "user:42", ...(deviceId ? { deviceId } : {}) }) })).json()) as { token: string }).token;

  beforeAll(async () => {
    stub = await startStub();
    const blobs = new S3BlobStore({ bucket: s3.bucket, prefix: s3.prefix, config: { endpoint: s3.endpoint, credentials: { accessKeyId: s3.accessKeyId, secretAccessKey: s3.secretAccessKey } } });
    await blobs.putText("blob://specs/harness/1/instructions.md", "test harness");
    rt = await createRuntime(
      {
        temporalAddress: env.temporal,
        namespace: "acme",
        buildId: "test",
        redisUrl: env.redis,
        cortexUrl: stub.baseUrl,
        cortexToken: stub.technicalToken,
        s3,
        vault: { address: "http://127.0.0.1:18200", token: "dev-root" },
        mcpConnections: [],
        harnessTaskQueue: `harness-${tag}`,
        farmTaskQueue: `farm-${tag}`,
        unversioned: true,
      },
      { modelResolver: () => model },
    );
    await rt.client.workflow.getHandle(key).terminate("setup").catch(() => undefined);
    await rt.redis.del(rt.stream.key(key), "mb:presence:acme:user:42");
    void rt.run();
    for (let i = 0; i < 2; i += 1) {
      gateways.push(
        await startGateway({
          runtime: new TemporalRuntime(rt.client),
          hub: new StreamHub(rt.stream, 200),
          presence: rt.presence,
          bridge: rt.bridge,
          revocations: new DeviceRevocations(rt.redis),
          verifier: new TokenVerifier({ cortexUrl: stub.baseUrl }),
          gatewayId: `gw-${i}`,
          maxDeviceResultBytes: 4096,
          async subscribeDeviceCalls(deviceId, onCall) {
            const sub = rt.redis.duplicate();
            await sub.subscribe(rt.bridge.channel(deviceId));
            sub.on("message", (_c: string, m: string) => onCall(JSON.parse(m)));
            return () => sub.disconnect();
          },
        }),
      );
    }
    await rt.client.workflow.execute("provisionUserWorkflow", { taskQueue: `harness-${tag}`, workflowId: `provision/acme/user:42/${tag}`, args: [{ tenant: "acme", userId: "user:42" }] });
  }, 120_000);

  afterAll(async () => {
    for (const c of clients) await c.close().catch(() => undefined);
    for (const g of gateways) await g.close();
    await rt.client.workflow.getHandle(key).terminate("test done").catch(() => undefined);
    await rt.shutdown();
    await stub.close();
  }, 60_000);

  it("device-tools-bridge: Успешный локальный вызов и Фрагмент в пределах лимита — устройство отвечает через другой экземпляр шлюза", async () => {
    // Device is connected to gateway 0 (receives device.call); response is sent via gateway 1.
    const desk = await openClient(gateways[0]!.url, await session("dev-1"));
    clients.push(desk);
    desk.send({ type: "client.hello", protocol: 1, deviceId: "dev-1", capabilities: ["fs.search", "fs.read"], roots: [{ id: "r1", name: "Договоры", path: "/d" }] });
    desk.send({ type: "stream.resume" });
    await delay(300);
    desk.send({ type: "user.message", clientMessageId: `m1-${tag}`, text: "найди договоры с Ромашкой" });
    const call = (await desk.waitFor((m) => m.type === "device.call", 20_000)) as Extract<ServerMessage, { type: "device.call" }>;
    expect(call.tool).toBe("fs.search");
    const other = await openClient(gateways[1]!.url, await session("dev-1"));
    clients.push(other);
    other.send({ type: "client.hello", protocol: 1, deviceId: "dev-1", capabilities: ["fs.search", "fs.read"], roots: [] });
    await delay(200);
    other.send({ type: "device.result", callId: call.callId, ok: true, result: { matches: [{ path: "Договор-Ромашка.pdf", kind: "file" }], truncated: false } });
    await until(async () => (await events()).some((e) => e.type === "assistant.message" && e.text.includes("Договор-Ромашка")));
  }, 60_000);

  it("device-tools-bridge: Крупные файлы не идут через диалог — результат больше лимита отклоняется", async () => {
    const desk = clients[0]!;
    desk.send({ type: "user.message", clientMessageId: `m2-${tag}`, text: "прочитай большой файл" });
    const call = (await desk.waitFor((m) => m.type === "device.call" && m.tool === "fs.read", 20_000)) as Extract<ServerMessage, { type: "device.call" }>;
    desk.send({ type: "device.result", callId: call.callId, ok: true, result: { text: "x".repeat(10_000), offset: 0, truncated: false } });
    await until(async () => (await events()).some((e) => e.type === "assistant.message" && e.text.includes("too_large")));
  }, 60_000);

  it("device-tools-bridge: Устройство отключилось до вызова — быстрая ошибка «устройство недоступно»", async () => {
    for (const c of clients.splice(0)) await c.close();
    await until(async () => (await rt.presence.list("acme", "user:42")).length === 0, 10_000);
    // Device is still listed as connected at the start of the turn, but disconnects while the model is thinking.
    await rt.presence.announce("acme", "user:42", { deviceId: "dev-1", capabilities: ["fs.search"], roots: [], gatewayId: "g", connectionId: "c-gone", updatedAt: Date.now() });
    const { userMessageSignal } = await import("@megabrain/workflows");
    const h = rt.client.workflow.getHandle(key);
    const before = Date.now();
    await h.signal(userMessageSignal, { clientMessageId: `m3-${tag}`, text: "найди договоры снова", deviceId: "dev-1" });
    await until(async () => model.calls.some((c) => userText(c.prompt).includes("снова")), 10_000);
    await rt.presence.leave("acme", "user:42", "dev-1", "c-gone");
    await until(async () => (await h.query(snapshotQuery)).messages.some((m) => m.role === "tool" && JSON.stringify(m).includes("device_unavailable")), 20_000).catch(async (e) => {
      const snap = await h.query(snapshotQuery);
      process.stdout.write(`DBG ${JSON.stringify(snap.messages.slice(-4)).slice(0, 1500)} status=${snap.status}\n`);
      throw e;
    });
    expect(Date.now() - before).toBeLessThan(10_000);
  }, 60_000);

  const desktop = async (deviceId: string) => {
    const c = await openClient(gateways[0]!.url, await session(deviceId));
    clients.push(c);
    c.send({ type: "client.hello", protocol: 1, deviceId, capabilities: ["fs.search", "fs.read"], roots: [{ id: "r1", name: "Договоры", path: "/d" }] });
    c.send({ type: "stream.resume" });
    await delay(300);
    return c;
  };
  const replies = async () => (await events()).filter((e) => e.type === "assistant.message").length;

  it("device-tools-bridge: Результат с ошибкой устройства — модель получает «отказано устройством» с причиной", async () => {
    const desk = await desktop("dev-1");
    desk.send({ type: "user.message", clientMessageId: `m4-${tag}`, text: "прочитай файл, если политика позволит" });
    const call = (await desk.waitFor((m) => m.type === "device.call" && m.tool === "fs.read", 20_000)) as Extract<ServerMessage, { type: "device.call" }>;
    desk.send({ type: "device.result", callId: call.callId, ok: false, error: { code: "denied_by_policy", message: "закрыто политикой ИБ" } });
    await until(async () => model.calls.some((c) => JSON.stringify(c.prompt).includes("denied_by_policy") && JSON.stringify(c.prompt).includes("закрыто политикой ИБ")));
    await until(async () => (await events()).some((e) => e.type === "assistant.message" && e.text.includes("denied_by_policy")));
  }, 60_000);

  it("device-tools-bridge: Устройство не ответило и Результат после таймаута — ошибка таймаута, поздний результат игнорируется", async () => {
    const desk = clients[clients.length - 1]!;
    desk.send({ type: "user.message", clientMessageId: `m5-${tag}`, text: "прочитай файл, а устройство молчит" });
    const seen = desk.received.filter((m) => m.type === "device.call").length;
    await until(() => desk.received.filter((m) => m.type === "device.call").length > seen, 20_000);
    const call = desk.received.filter((m) => m.type === "device.call")[seen] as Extract<ServerMessage, { type: "device.call" }>;
    // Device is silent: call ends on `device` queue timeout (30 s), and the model receives the timeout code.
    await until(async () => (await events()).some((e) => e.type === "assistant.message" && e.text.includes("timeout")), 60_000);
    const before = await replies();
    const errorsBefore = desk.received.filter((m) => m.type === "error").length;
    desk.send({ type: "device.result", callId: call.callId, ok: true, result: { text: "поздно", offset: 0, truncated: false } });
    await delay(1_500);
    expect(await replies()).toBe(before);
    expect(desk.received.filter((m) => m.type === "error")).toHaveLength(errorsBefore);
    expect(model.calls.some((c) => JSON.stringify(c.prompt).includes("поздно"))).toBe(false);
  }, 90_000);

  it("client-gateway: Решено на другом устройстве и Клиент был офлайн — остальные устройства получают approval.resolved, вернувшийся клиент видит запрос решённым", async () => {
    const a = clients[clients.length - 1]!;
    const b = await desktop("dev-2");
    const start = await replies();
    a.send({ type: "user.message", clientMessageId: `m6-${tag}`, text: "наблюдай за страницей акций" });
    const req = (await b.waitFor((m) => m.type === "approval.request", 20_000)) as Extract<ServerMessage, { type: "approval.request" }>;
    await a.waitFor((m) => m.type === "approval.request" && m.requestId === req.requestId, 10_000);
    a.send({ type: "approval.decision", requestId: req.requestId, decisionId: `d6-${tag}`, decision: "approve" });
    const resolved = await b.waitFor((m) => m.type === "approval.resolved" && m.requestId === req.requestId, 10_000);
    expect(resolved).toMatchObject({ type: "approval.resolved", requestId: req.requestId, outcome: "approved" });
    await until(async () => (await replies()) > start);

    // The third device was offline: on stream resume, the request arrives along with the decision, leaving nothing pending.
    const late = await desktop("dev-3");
    await late.waitFor((m) => m.type === "approval.resolved" && m.requestId === req.requestId, 10_000);
    const reqIdx = late.received.findIndex((m) => m.type === "approval.request" && m.requestId === req.requestId);
    const resIdx = late.received.findIndex((m) => m.type === "approval.resolved" && m.requestId === req.requestId);
    expect(resIdx).toBeGreaterThan(reqIdx);
  }, 60_000);

  it("harness: Клиент закрыт посреди хода — ход завершается на сервере, ответ виден при следующем подключении", async () => {
    for (const c of clients.splice(0)) await c.close();
    const c = await desktop("dev-1");
    c.send({ type: "user.message", clientMessageId: `m7-${tag}`, text: "ответь медленно" });
    await until(async () => model.calls.some((x) => userText(x.prompt).includes("медленно")), 10_000);
    await c.close();
    clients.splice(clients.indexOf(c), 1);
    // Client closed while the model is responding; the turn runs to completion without it.
    await until(async () => (await events()).some((e) => e.type === "assistant.message" && e.text === "Готово медленно"), 20_000);
    const back = await desktop("dev-1");
    await back.waitFor((m) => m.type === "assistant.message" && m.text === "Готово медленно", 10_000);
  }, 60_000);
});

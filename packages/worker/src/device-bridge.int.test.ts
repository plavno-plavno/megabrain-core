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

// Задачи 10.1–10.3, 10.5 на стенде: вызов локального инструмента из harness'а доходит до устройства через шлюз,
// ответ принимает другой экземпляр шлюза и завершает activity; офлайн — быстрая ошибка; ферма — отказ.
const env = { temporal: "127.0.0.1:7233", redis: process.env.MB_REDIS_URL ?? "redis://127.0.0.1:16379" };
const s3 = { endpoint: "http://127.0.0.1:18333", bucket: "megabrain", accessKeyId: "megabrain", secretAccessKey: "megabrain-dev-secret" };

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
    const blobs = new S3BlobStore({ bucket: s3.bucket, config: { endpoint: s3.endpoint, credentials: { accessKeyId: s3.accessKeyId, secretAccessKey: s3.secretAccessKey } } });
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
    // Устройство подключено к шлюзу 0 (получает device.call), ответ отправляется через шлюз 1.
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
    // Устройство ещё числится подключённым в начале хода, но уходит, пока модель думает.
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
});

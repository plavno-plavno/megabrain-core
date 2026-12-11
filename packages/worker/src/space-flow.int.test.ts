import { createHash, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { S3BlobStore, ScriptedLanguageModel, type ScriptedReply } from "@megabrain/activities";
import { TokenVerifier } from "@megabrain/auth";
import type { ServerMessage, StreamEvent } from "@megabrain/contracts";
import { startStub, type RunningStub } from "@megabrain/cortex-stub";
import { openClient, startGateway, TemporalRuntime, type Gateway, type TestClient } from "@megabrain/gateway";
import { buildSpaceServer, migrate, ObjectStore, SpaceDb } from "@megabrain/space";
import { DeviceRevocations, StreamHub } from "@megabrain/stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRuntime, type Runtime } from "./runtime.js";

// Tasks 11.6, 11.6a, 11.7, 9.6 on staging: upload from device to inbox/ with platform confirmation,
// attachment for farm agent with user approval, agent artifact in the run folder.
const s3 = { endpoint: "http://127.0.0.1:18333", bucket: "megabrain", accessKeyId: "megabrain", secretAccessKey: "megabrain-dev-secret", prefix: `test/${process.pid}-${Date.now()}/` };  // separate prefix: tests do not touch staging texts (platform/)
type Prompt = LanguageModelV4CallOptions["prompt"];
const userText = (p: Prompt) => {
  const m = [...p].reverse().find((x) => x.role === "user");
  return m && Array.isArray(m.content) ? m.content.map((c) => ("text" in c ? c.text : "")).join("") : "";
};
const names = (o: LanguageModelV4CallOptions) => (o.tools ?? []).map((t) => ("name" in t ? t.name : ""));
const id = () => `c-${randomUUID().slice(0, 6)}`;

describe("user-space: пространство в сквозном потоке", () => {
  const tag = randomUUID().slice(0, 8);
  const file = `offer-${tag}.txt`;
  const content = `Оферта поставщика ${tag}: цена 100`;
  let stub: RunningStub;
  let rt: Runtime;
  let gw: Gateway;
  let desk: TestClient;
  let spaceUrl: string;
  let closeSpace: () => Promise<void>;
  let db: SpaceDb;
  const key = "harness/acme/user:42";
  const events = async (): Promise<StreamEvent[]> => (await rt.stream.readAfter(key, undefined)).records.map((r) => r.event);
  const until = async (fn: () => Promise<boolean> | boolean, ms = 30_000) => {
    const deadline = Date.now() + ms;
    while (!(await fn())) {
      if (Date.now() > deadline) throw new Error("timeout");
      await delay(100);
    }
  };

  const model = new ScriptedLanguageModel((o): ScriptedReply => {
    const last = o.prompt[o.prompt.length - 1];
    const text = userText(o.prompt);
    const harness = names(o).includes("run_agent");
    if (last?.role === "user") {
      if (harness && text.includes("удали")) return { toolCalls: [{ id: id(), name: "space_delete_1", input: { path: `inbox/${file}` } }] };
      if (harness && text.includes("загрузи")) return { toolCalls: [{ id: id(), name: "fs_upload", input: { root: "r1", path: file } }] };
      if (harness && text.includes("поручи")) {
        return { toolCalls: [{ id: id(), name: "run_agent", input: { agentId: "supplier-monitor", task: `прочитай inbox/${file}`, attach: [`files:inbox/${file}`] } }] };
      }
      if (!harness && text.includes("прочитай")) return { toolCalls: [{ id: id(), name: "space_read_1", input: { path: `inbox/${file}` } }] };
      return { text: ["ок"] };
    }
    const r = JSON.stringify(last);
    if (!harness && r.includes("Оферта")) return { toolCalls: [{ id: id(), name: "space_save_artifact_1", input: { name: "summary.md", title: "Сводка оферты", content: "Цена 100" } }] };
    if (!harness && r.includes("artifacts/")) return { text: ["Прочитал оферту: цена 100. Сводка сохранена."] };
    return { text: [`Готово: ${r.slice(0, 200)}`] };
  });

  beforeAll(async () => {
    await migrate("postgres://temporal:temporal@127.0.0.1:15432/megabrain");
    stub = await startStub((c) => {
      const v8 = c.agents["supplier-monitor"]?.versions["8"];
      if (v8) v8.tools.push({ ref: "registry:space.read@1" }, { ref: "registry:space.save_artifact@1" });
    });
    db = new SpaceDb("postgres://megabrain_space:megabrain_space@127.0.0.1:15432/megabrain");
    const objects = new ObjectStore({ bucket: s3.bucket, config: { endpoint: s3.endpoint, credentials: { accessKeyId: s3.accessKeyId, secretAccessKey: s3.secretAccessKey } } });
    const space = buildSpaceServer({ db, objects, verifier: new TokenVerifier({ cortexUrl: stub.baseUrl }), technicalTokens: [stub.technicalToken] });
    await space.listen({ port: 0, host: "127.0.0.1" });
    spaceUrl = `http://127.0.0.1:${(space.server.address() as AddressInfo).port}`;
    closeSpace = () => space.close();
    const blobs = new S3BlobStore({ bucket: s3.bucket, prefix: s3.prefix, config: { endpoint: s3.endpoint, credentials: { accessKeyId: s3.accessKeyId, secretAccessKey: s3.secretAccessKey } } });
    for (const [a, v] of [["harness", 1], ["supplier-monitor", 8]] as const) await blobs.putText(`blob://specs/${a}/${v}/instructions.md`, "test");
    rt = await createRuntime(
      {
        temporalAddress: "127.0.0.1:7233",
        namespace: "acme",
        buildId: "test",
        redisUrl: "redis://127.0.0.1:16379",
        cortexUrl: stub.baseUrl,
        cortexToken: stub.technicalToken,
        technicalToken: stub.technicalToken,
        spaceUrl,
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
    gw = await startGateway({
      runtime: new TemporalRuntime(rt.client),
      hub: new StreamHub(rt.stream, 200),
      presence: rt.presence,
      bridge: rt.bridge,
      revocations: new DeviceRevocations(rt.redis),
      verifier: new TokenVerifier({ cortexUrl: stub.baseUrl }),
      gatewayId: "gw",
      async subscribeDeviceCalls(deviceId, onCall) {
        const sub = rt.redis.duplicate();
        await sub.subscribe(rt.bridge.channel(deviceId));
        sub.on("message", (_c: string, m: string) => onCall(JSON.parse(m)));
        return () => sub.disconnect();
      },
    });
    await rt.client.workflow.execute("provisionUserWorkflow", { taskQueue: `harness-${tag}`, workflowId: `provision/acme/user:42/${tag}`, args: [{ tenant: "acme", userId: "user:42" }] });
    const token = ((await (await fetch(`${stub.baseUrl}/stub/session`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ userId: "user:42", deviceId: "dev-1" }) })).json()) as { token: string }).token;
    desk = await openClient(gw.url, token);
    desk.send({ type: "client.hello", protocol: 1, deviceId: "dev-1", capabilities: ["fs.upload"], roots: [{ id: "r1", name: "Загрузки", path: "/d" }] });
    desk.send({ type: "stream.resume" });
    await delay(300);
  }, 120_000);

  afterAll(async () => {
    await desk?.close();
    await gw?.close();
    await rt.client.workflow.getHandle(key).terminate("done").catch(() => undefined);
    await rt?.shutdown();
    await closeSpace?.();
    await db?.close();
    await stub?.close();
  }, 60_000);

  it("user-space: Успешная загрузка и Ответ устройства потерян после загрузки — одна запись каталога", async () => {
    desk.send({ type: "user.message", clientMessageId: `u1-${tag}`, text: "загрузи файл оферты" });
    const call = (await desk.waitFor((m) => m.type === "device.call", 20_000)) as Extract<ServerMessage, { type: "device.call" }>;
    expect(call.tool).toBe("fs.upload");
    expect(call.args.targetPath).toBe(`inbox/${file}`);
    const put = await fetch(call.args.uploadUrl as string, { method: "PUT", body: content });
    expect(put.ok).toBe(true);
    const result = { size: Buffer.byteLength(content), sha256: createHash("sha256").update(content).digest("hex") };
    desk.send({ type: "device.result", callId: call.callId, ok: true, result });
    desk.send({ type: "device.result", callId: call.callId, ok: true, result }); // retry does not create a duplicate entry
    await until(async () => (await events()).some((e) => e.type === "assistant.message" && e.text.includes(`inbox/${file}`)));
    const rows = await db.as("acme", "user:42", (q) => q.query("SELECT count(*)::int AS n FROM files WHERE path = $1 AND deleted_at IS NULL", [`inbox/${file}`]));
    expect(rows.rows[0].n).toBe(1);
  }, 60_000);

  it("harness: Файл из inbox — вложение открывается агенту после согласия; артефакт сохраняется в папку запуска", async () => {
    desk.send({ type: "user.message", clientMessageId: `u2-${tag}`, text: "поручи агенту разобрать оферту" });
    const req = (await desk.waitFor((m) => m.type === "approval.request" && m.tool === "run_agent", 20_000)) as Extract<ServerMessage, { type: "approval.request" }>;
    expect(JSON.stringify(req.args)).toContain(`files:inbox/${file}`);
    desk.send({ type: "approval.decision", requestId: req.requestId, decisionId: `d-${tag}`, decision: "approve" });
    await until(async () => (await events()).some((e) => e.type === "assistant.message" && e.text.includes("Прочитал оферту")), 60_000);
    const art = await db.as("acme", "user:42", (q) => q.query("SELECT path FROM files WHERE path LIKE 'artifacts/supplier-monitor/%' AND path LIKE '%summary.md'"));
    expect(art.rows.length).toBeGreaterThanOrEqual(1);
  }, 90_000);

  it("harness: Пользователь отклонил доступ — запуск агента не стартует", async () => {
    const before = (await events()).filter((e) => e.type === "task.update").length;
    desk.send({ type: "user.message", clientMessageId: `u3-${tag}`, text: "поручи агенту ещё раз" });
    const req = (await desk.waitFor((m) => m.type === "approval.request" && m.tool === "run_agent" && !desk.received.some((x) => x.type === "approval.resolved" && x.requestId === m.requestId), 20_000)) as Extract<ServerMessage, { type: "approval.request" }>;
    desk.send({ type: "approval.decision", requestId: req.requestId, decisionId: `d2-${tag}`, decision: "reject" });
    await until(async () => (await events()).some((e) => e.type === "approval.resolved" && e.requestId === req.requestId));
    await delay(1_000);
    expect((await events()).filter((e) => e.type === "task.update").length).toBe(before);
  }, 60_000);

  it("user-space: Удаление файла — запрос согласования, файл удаляется только после одобрения", async () => {
    const live = async () =>
      (await db.as("acme", "user:42", (q) => q.query("SELECT count(*)::int AS n FROM files WHERE path = $1 AND current AND deleted_at IS NULL", [`inbox/${file}`]))).rows[0].n as number;
    expect(await live()).toBe(1);
    desk.send({ type: "user.message", clientMessageId: `u4-${tag}`, text: "удали файл оферты" });
    const req = (await desk.waitFor((m) => m.type === "approval.request" && m.tool === "space.delete@1", 20_000)) as Extract<ServerMessage, { type: "approval.request" }>;
    await delay(1_000);
    expect(await live()).toBe(1); // file remains in place before approval
    desk.send({ type: "approval.decision", requestId: req.requestId, decisionId: `d4-${tag}`, decision: "approve" });
    await until(async () => (await live()) === 0);
  }, 60_000);
});

import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { Consumer, stringDeserializers } from "@platformatic/kafka";
import { Agent } from "undici";
import { S3BlobStore, ScriptedLanguageModel, webFetchTool, type ScriptedReply } from "@megabrain/activities";
import { AGENT_EVENTS_TOPIC, AgentEvent } from "@megabrain/contracts";
import { startStub, type RunningStub } from "@megabrain/cortex-stub";
import { decideApprovalUpdate, userMessageSignal } from "@megabrain/workflows";
import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { kafkaSender, startAgentEventsRelay } from "./agent-events-relay.js";
import { createRuntime, type Runtime } from "./runtime.js";

// Tasks 13.4–13.6 on the test bench: turn events to mb.agent.events via Redis outbox and relay,
// without payload content or secrets; an unavailable bus does not stop the turn.
const BROKERS = ["127.0.0.1:19092"];
const s3 = { endpoint: "http://127.0.0.1:18333", bucket: "megabrain", accessKeyId: "megabrain", secretAccessKey: "megabrain-dev-secret", prefix: `test/${process.pid}-${Date.now()}/` };  // own prefix: tests do not touch test-bench texts (platform/)

describe("agent-events: события агентов", () => {
  const tag = randomUUID().slice(0, 8);
  const outbox = `test:${tag}:agent-events:outbox`;
  const SECRET = `sk-secret-${tag}`;
  const DOC = `Конфиденциальный договор ${tag}: цена 777`;
  const user = "user:42";
  const key = `harness/acme/${user}`;
  let stub: RunningStub;
  let rt: Runtime;
  let page: Server;
  let base: string;
  let consumer: Consumer<string, string, string, string>;
  const received: AgentEvent[] = [];
  const raw: string[] = [];

  const model = new ScriptedLanguageModel((o): ScriptedReply => {
    const last = o.prompt[o.prompt.length - 1];
    if (last?.role === "user") {
      return { toolCalls: [{ id: `c-${randomUUID().slice(0, 6)}`, name: "create_watch", input: { url: `${base}/promo`, condition: `${DOC}; ключ ${SECRET}`, interval: "1h", until: new Date(Date.now() + 86_400_000).toISOString() } }] };
    }
    return { text: ["Наблюдение создано."] };
  });

  beforeAll(async () => {
    page = createServer((_q, res) => res.writeHead(200, { "content-type": "text/html" }).end("<p>Цены обычные</p>"));
    await new Promise<void>((r) => page.listen(0, "127.0.0.1", r));
    base = `http://shop.example.test:${(page.address() as AddressInfo).port}`;
    const toLocal = (_h: string, opts: unknown, cb?: unknown) => {
      const done = (typeof opts === "function" ? opts : cb) as (e: null, a: unknown, f?: number) => void;
      if (typeof opts === "object" && opts !== null && (opts as { all?: boolean }).all) done(null, [{ address: "127.0.0.1", family: 4 }]);
      else done(null, "127.0.0.1", 4);
    };
    stub = await startStub();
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
        s3,
        vault: { address: "http://127.0.0.1:18200", token: "dev-root" },
        mcpConnections: [],
        harnessTaskQueue: `harness-${tag}`,
        farmTaskQueue: `farm-${tag}`,
        unversioned: true,
        agentEventsOutbox: outbox,
        smtp: { host: "127.0.0.1", port: 11025, from: "megabrain@example.com" },
      },
      { modelResolver: () => model, webFetch: webFetchTool({ dispatcher: new Agent({ connect: { lookup: toLocal as never } }) }) },
    );
    await rt.client.workflow.getHandle(key).terminate("setup").catch(() => undefined);
    await rt.redis.del(rt.stream.key(key));
    void rt.run();

    consumer = new Consumer({ groupId: `test-${tag}`, clientId: "agent-events-test", bootstrapBrokers: BROKERS, deserializers: stringDeserializers });
    const stream = await consumer.consume({ autocommit: true, topics: [AGENT_EVENTS_TOPIC], sessionTimeout: 10_000, heartbeatInterval: 500, mode: "latest" } as never);
    void (async () => {
      for await (const m of stream as AsyncIterable<{ value: string }>) {
        if (!m.value.includes(tag) && !m.value.includes(`"user":"${user}"`)) continue;
        raw.push(m.value);
        received.push(AgentEvent.parse(JSON.parse(m.value)));
      }
    })();
    await delay(2_000); // consumer group assigned
  }, 120_000);

  afterAll(async () => {
    for await (const wf of rt.client.workflow.list({ query: `tenant = 'acme' AND owner = '${user}' AND kind = 'watch' AND ExecutionStatus = 'Running'` })) {
      await rt.client.workflow.getHandle(wf.workflowId).terminate("test done").catch(() => undefined);
    }
    await rt.client.workflow.getHandle(key).terminate("done").catch(() => undefined);
    await consumer?.close(true);
    await rt.redis.del(outbox);
    await rt?.shutdown();
    await stub?.close();
    page?.close();
  }, 60_000);

  it("agent-events: Шина недоступна во время хода — ход завершается штатно, событие публикуется после восстановления", async () => {
    // Relay points to a nonexistent broker: the bus is "down".
    const dead = kafkaSender(["127.0.0.1:19999"]);
    const down = startAgentEventsRelay({ redis: rt.redis, send: dead.send, key: outbox, consumer: "relay-1", retryMs: 200 });

    await rt.client.workflow.execute("provisionUserWorkflow", { taskQueue: `harness-${tag}`, workflowId: `provision/acme/${user}/${tag}`, args: [{ tenant: "acme", userId: user }] });
    const h = rt.client.workflow.getHandle(key);
    await h.signal(userMessageSignal, { clientMessageId: `m-${tag}`, text: `Следи за страницей. ${DOC}` });
    const events = async () => (await rt.stream.readAfter(key, undefined)).records.map((r) => r.event);
    let req: { requestId: string } | undefined;
    for (let i = 0; i < 100 && !req; i += 1) {
      req = (await events()).find((e) => e.type === "approval.request") as { requestId: string } | undefined;
      await delay(200);
    }
    expect(req).toBeDefined();
    let harnessStatus: unknown;
    for (let i = 0; i < 40; i += 1) {
      harnessStatus = (await h.describe()).searchAttributes.status;
      if (Array.isArray(harnessStatus) && harnessStatus[0] === "waiting_approval") break;
      await delay(100);
    }
    expect(harnessStatus).toEqual(["waiting_approval"]);
    await h.executeUpdate(decideApprovalUpdate, { args: [{ requestId: req?.requestId as string, decisionId: `d-${tag}`, decision: "approve", userId: user }] });
    for (let i = 0; i < 100; i += 1) {
      if ((await events()).some((e) => e.type === "assistant.message")) break;
      await delay(200);
    }
    for (let i = 0; i < 40; i += 1) {
      harnessStatus = (await h.describe()).searchAttributes.status;
      if (Array.isArray(harnessStatus) && harnessStatus[0] === "idle") break;
      await delay(100);
    }
    expect(harnessStatus).toEqual(["idle"]);
    // Turn completed even though the bus is unavailable; events are waiting in the outbox.
    expect((await events()).some((e) => e.type === "assistant.message")).toBe(true);
    await delay(1_000);
    expect(received).toHaveLength(0);
    expect(await rt.redis.xlen(outbox)).toBeGreaterThan(0);
    await down.close();
    await dead.close().catch(() => undefined);

    // Bus is "up": restarted relay (same name) flushes the queue, starting with its own undelivered entries.
    const live = kafkaSender(BROKERS);
    const up = startAgentEventsRelay({ redis: rt.redis, send: live.send, key: outbox, consumer: "relay-1", retryMs: 200 });
    for (let i = 0; i < 100 && ((await rt.redis.xlen(outbox)) > 0 || !received.some((e) => e.type === "watch.created")); i += 1) await delay(200);
    await delay(500);
    await up.close();
    await live.close();
    expect(await rt.redis.xlen(outbox)).toBe(0);

    // Search attributes: SA_AGENT="watch" on watches and SA_SPACE in the namespace.
    const watches: unknown[] = [];
    for await (const wf of rt.client.workflow.list({ query: `tenant = 'acme' AND owner = '${user}' AND kind = 'watch' AND ExecutionStatus = 'Running'` })) {
      watches.push(wf.searchAttributes.agent);
    }
    expect(watches).toContainEqual(["watch"]);
    const saList = await rt.client.connection.operatorService.listSearchAttributes({ namespace: "acme" });
    expect(saList.customAttributes.space).toBeDefined();
  }, 120_000);

  it("agent-events: Вызов инструмента с согласованием (watches: Подтверждено — наблюдение стартует после одобрения) — запрос, решение, вызов и завершение хода с расходом", () => {
    const types = received.map((e) => e.type);
    expect(types).toEqual(expect.arrayContaining(["run.started", "approval.requested", "approval.decided", "tool.called", "turn.completed", "watch.created"]));
    const tool = received.find((e) => e.type === "tool.called");
    expect(tool).toMatchObject({ tool: "create_watch", outcome: "ok", tenant: "acme", user });
    const decided = received.find((e) => e.type === "approval.decided");
    expect(decided).toMatchObject({ decision: "approved", decidedBy: "user" });
    const turn = received.find((e) => e.type === "turn.completed");
    expect(turn).toMatchObject({ agent: { id: "harness", version: 1 }, steps: 2 });
    expect(turn && "usage" in turn ? turn.usage.totalTokens : 0).toBeGreaterThan(0);
    // Ordering within a run is preserved: the message key is tenant.
    expect(types.indexOf("approval.requested")).toBeLessThan(types.indexOf("approval.decided"));
  });

  it("agent-events: Вызов инструмента с документом и Поток токенов — ни текста, ни секрета, ни фрагментов ответа", () => {
    expect(raw.length).toBeGreaterThan(0);
    for (const r of raw) {
      expect(r).not.toContain(SECRET);
      expect(r).not.toContain(DOC);
      expect(r).not.toContain("Наблюдение создано");
    }
  });

  it("agent-events: Повтор публикации — повторное событие имеет тот же идентификатор", async () => {
    const redis = new Redis("redis://127.0.0.1:16379");
    const k = `test:${tag}:retry-outbox`;
    await redis.xadd(k, "*", "e", JSON.stringify({ ...received[0], tenant: "acme" }));
    const calls: string[][] = [];
    let fail = true;
    const relay = startAgentEventsRelay({
      redis,
      key: k,
      retryMs: 50,
      async send(events) {
        calls.push(events.map((e) => (JSON.parse(e.value) as { id: string }).id));
        if (fail) {
          fail = false;
          throw new Error("broker connection lost after send");
        }
      },
    });
    for (let i = 0; i < 50 && calls.length < 2; i += 1) await delay(50);
    await relay.close();
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(calls[0]);
    expect(await redis.xlen(k)).toBe(0);
    await redis.del(k);
    redis.disconnect();
  });
});

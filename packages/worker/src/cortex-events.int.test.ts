import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { S3BlobStore, ScriptedLanguageModel, SA_AGENT, SA_KIND, SA_OWNER, SA_SPACE, SA_TENANT, type ScriptedReply } from "@megabrain/activities";
import { TokenVerifier } from "@megabrain/auth";
import { startStub, KafkaEventPublisher, type RunningStub } from "@megabrain/cortex-stub";
import { CortexSpaceAccess, FakeRuntime, followSpaceRevocations, openClient, startGateway } from "@megabrain/gateway";
import { DEVICE_REVOKED_CHANNEL, DeviceBridge, DeviceRevocations, PresenceRegistry, SpacePresenceRegistry, StreamHub } from "@megabrain/stream";
import { spaceThreadSearchAttributes, spaceThreadWorkflowId } from "@megabrain/workflows";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startCortexEventsConsumer } from "./cortex-events.js";
import { createRuntime, type Runtime } from "./runtime.js";

// Task 4.5 on the test bench: cortex events from Redpanda reach affected workflows and gateways; retries are safe.
const s3 = { endpoint: "http://127.0.0.1:18333", bucket: "megabrain", accessKeyId: "megabrain", secretAccessKey: "megabrain-dev-secret", prefix: `test/${process.pid}-${Date.now()}/` };  // own prefix: tests do not touch test-bench texts (platform/)

describe("run-authorization: Реакция на события отзыва (стенд)", () => {
  const tag = randomUUID().slice(0, 8);
  let stub: RunningStub;
  let rt: Runtime;
  let consumer: { close(): Promise<void> };
  const calls: string[] = [];
  const model = new ScriptedLanguageModel((o: LanguageModelV4CallOptions): ScriptedReply => {
    const last = o.prompt[o.prompt.length - 1];
    if (last?.role === "user") {
      // Farm agent pauses on approval — this keeps it observable while running.
      if ((o.tools ?? []).some((t) => "name" in t && t.name === "mcp_erp_po_create")) return { toolCalls: [{ id: `p-${randomUUID().slice(0, 6)}`, name: "mcp_erp_po_create", input: { qty: 1 } }] };
      return { text: ["ок"] };
    }
    return { text: ["готово"] };
  });
  const until = async (fn: () => Promise<boolean>, ms = 30_000) => {
    const deadline = Date.now() + ms;
    while (!(await fn())) {
      if (Date.now() > deadline) throw new Error("timeout");
      await delay(200);
    }
  };
  const statusOf = async (id: string) => (await rt.client.workflow.getHandle(id).describe()).status.name;
  const signals = async (id: string) =>
    (await rt.client.workflow.getHandle(id).fetchHistory()).events?.flatMap((e) => (e.workflowExecutionSignaledEventAttributes?.signalName ? [e.workflowExecutionSignaledEventAttributes.signalName] : [])) ?? [];

  beforeAll(async () => {
    stub = await startStub((c) => {
      c.spaces["spc-events"] = {
        title: "Events Space",
        status: "active",
        quotaBytes: 1024 * 1024 * 1024,
        members: { "user:42": "owner", "user:7": "editor" },
        agents: ["supplier-monitor"],
        connections: [{ id: "mcp:erp" }],
      };
      if (c.users["user:7"] && !c.users["user:7"].canRun.includes("supplier-monitor")) {
        c.users["user:7"].canRun.push("supplier-monitor");
      }
    });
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
      },
      { modelResolver: () => model },
    );
    for (const u of ["user:42", "user:7"]) await rt.client.workflow.getHandle(`harness/acme/${u}`).terminate("setup").catch(() => undefined);
    void rt.run();
    consumer = await startCortexEventsConsumer(["127.0.0.1:19092"], { client: rt.client, redis: rt.redis, revocations: new DeviceRevocations(rt.redis), notifications: { sendPhoneCode: async (_t, u, v) => void calls.push(`code ${u} ${v}`), sendTest: async (_t, u) => void calls.push(`test ${u}`) } }, `test-${tag}`);
    await delay(2_000);
  }, 120_000);

  afterAll(async () => {
    await consumer?.close();
    for (const u of ["user:42", "user:7"]) await rt.client.workflow.getHandle(`harness/acme/${u}`).terminate("done").catch(() => undefined);
    await rt?.shutdown();
    await stub?.close();
  }, 60_000);

  const publisher = () => new KafkaEventPublisher(["127.0.0.1:19092"]);
  const event = (body: Record<string, unknown>) => ({ id: `e-${randomUUID()}`, time: new Date().toISOString(), tenant: "acme", pv: 99, ...body });

  it("run-authorization: Изменение ролей и Событие доставлено повторно — harness получает сигнал пересчёта; повтор события ничего не меняет", async () => {
    await rt.client.workflow.execute("provisionUserWorkflow", { taskQueue: `harness-${tag}`, workflowId: `provision/acme/user:7/${tag}`, args: [{ tenant: "acme", userId: "user:7" }] });
    await delay(1_500); // search attribute visibility
    const pub = publisher();
    const e = event({ type: "user.roles_changed", userId: "user:7" });
    await pub.publish(e as never);
    await pub.publish(e as never);
    await until(async () => (await signals("harness/acme/user:7")).includes("permissionsChanged"));
    await delay(1_500);
    expect((await signals("harness/acme/user:7")).filter((s) => s === "permissionsChanged")).toHaveLength(1);
    await pub.close();
  }, 60_000);

  it("run-authorization: Закрыто подключение — идущие workflow клиента получают сигнал пересчёта прав", async () => {
    // harness user:7 was started by the previous test.
    const before = (await signals("harness/acme/user:7")).filter((s) => s === "permissionsChanged").length;
    const pub = publisher();
    await pub.publish(event({ type: "connection.closed", connectionId: "mcp:erp" }) as never);
    await until(async () => (await signals("harness/acme/user:7")).filter((s) => s === "permissionsChanged").length > before);
    await pub.close();
  }, 60_000);

  it("run-authorization: Остановлен агент — идущие запуски агента отменяются", async () => {
    const runId = `run/acme/stop-${tag}`;
    // Capability token — before starting the workflow and into the shared cache, same as run_agent.
    const res = await fetch(`${stub.baseUrl}/internal/v1/runs`, { method: "POST", headers: { authorization: `Bearer ${stub.technicalToken}`, "content-type": "application/json" }, body: JSON.stringify({ runId, userId: "user:42", agentId: "supplier-monitor", version: 8 }) });
    await rt.redis.set(`mb:run-token:${runId}`, ((await res.json()) as { token: string }).token, "EX", 3600);
    await rt.client.workflow.start("agentWorkflow", {
      taskQueue: `farm-${tag}`,
      workflowId: runId,
      args: [{ runId, kind: "farm", tenant: "acme", userId: "user:42", agentId: "supplier-monitor", agentVersion: 8, task: "создай заказ" }],
      typedSearchAttributes: [
        { key: SA_TENANT, value: "acme" },
        { key: SA_OWNER, value: "user:42" },
        { key: SA_KIND, value: "agent_run" },
        { key: SA_AGENT, value: "supplier-monitor" },
      ],
    });
    await delay(1_500);
    const pub = publisher();
    const sent = Date.now();
    await pub.publish(event({ type: "agent.stopped", agentId: "supplier-monitor" }) as never);
    await until(async () => (await statusOf(runId)) === "COMPLETED");
    const result = (await rt.client.workflow.getHandle(runId).result()) as { status: string };
    expect(result.status).toBe("cancelled");
    // Task 14.4: latency from cortex event to run termination.
    const stopped = (await rt.client.workflow.getHandle(runId).describe()).closeTime?.getTime() ?? Date.now();
    console.log(`[14.4] agent.stopped → запуск остановлен за ${stopped - sent} мс`);
    expect(stopped - sent).toBeLessThan(10_000);
    await pub.close();
  }, 60_000);

  it("run-authorization: Отключён пользователь — его harness останавливается", async () => {
    await rt.client.workflow.execute("provisionUserWorkflow", { taskQueue: `harness-${tag}`, workflowId: `provision/acme/user:42/${tag}`, args: [{ tenant: "acme", userId: "user:42" }] });
    // The owner's watch must also stop (spec `watches`, "Owner disabled").
    const watchId = `watch/acme/disabled-${tag}`;
    await rt.client.workflow.start("watchWorkflow", {
      taskQueue: `harness-${tag}`,
      workflowId: watchId,
      args: [{ spec: { id: watchId, owner: { tenant: "acme", userId: "user:42" }, title: "t", target: { kind: "web", url: "https://shop.example.com/" }, schedule: { interval: "1h" }, condition: "c", onMatch: { then: "stop" }, exit: { expiresAt: new Date(Date.now() + 86_400_000).toISOString(), maxConsecutiveErrors: 3 }, budget: { maxLlmCalls: 1 }, model: { provider: "fake", id: "fake" } } }],
      typedSearchAttributes: [
        { key: SA_TENANT, value: "acme" },
        { key: SA_OWNER, value: "user:42" },
        { key: SA_KIND, value: "watch" },
      ],
    });
    await delay(1_500);
    const pub = publisher();
    const sent = Date.now();
    await pub.publish(event({ type: "user.disabled", userId: "user:42" }) as never);
    await until(async () => (await statusOf("harness/acme/user:42")) === "COMPLETED" && (await statusOf(watchId)) === "COMPLETED");
    expect(((await rt.client.workflow.getHandle(watchId).result()) as { status: string }).status).toBe("cancelled");
    const closes = await Promise.all(["harness/acme/user:42", watchId].map(async (id) => (await rt.client.workflow.getHandle(id).describe()).closeTime?.getTime() ?? Date.now()));
    console.log(`[14.4] user.disabled → harness остановлен за ${(closes[0] as number) - sent} мс, наблюдение — за ${(closes[1] as number) - sent} мс`);
    expect(Math.max(...closes) - sent).toBeLessThan(10_000);
    await pub.close();
  }, 60_000);

  it("client-gateway: Устройство отозвано — время отзыва записано и шлюзы оповещены", async () => {
    const sub = rt.redis.duplicate();
    const got: string[] = [];
    await sub.subscribe(DEVICE_REVOKED_CHANNEL);
    sub.on("message", (_c: string, m: string) => got.push(m));
    const pub = publisher();
    const revokedAt = new Date().toISOString();
    await pub.publish(event({ type: "device.revoked", userId: "user:42", deviceId: `dev-${tag}`, revokedAt }) as never);
    await until(async () => got.some((m) => m.includes(`dev-${tag}`)));
    expect(await new DeviceRevocations(rt.redis).isRevoked(`dev-${tag}`, Math.floor(Date.parse(revokedAt) / 1000) - 1)).toBe(true);
    sub.disconnect();
    await pub.close();
  }, 60_000);

  it("notification-channels: код подтверждения и пробное уведомление — по событиям cortex, без номера и кода в событии", async () => {
    const pub = publisher();
    const vid = randomUUID();
    await pub.publish(event({ type: "user.phone_verification_requested", userId: "user:42", verificationId: vid }) as never);
    await pub.publish(event({ type: "user.test_notification_requested", userId: "user:42" }) as never);
    await until(async () => calls.includes(`code user:42 ${vid}`) && calls.includes("test user:42"));
    await pub.close();
  }, 60_000);

  it("collaborative-spaces: 4 события space.* отменяют/сигналят workflow по SA_SPACE и отзывают доступ на шлюзе", async () => {
    const spaceAccess = new CortexSpaceAccess(rt.cortex, rt.redis, 60, `test-sa-${tag}:`);
    const spacePresence = new SpacePresenceRegistry(rt.redis, 60, `test-sp-${tag}:`);
    const gw = await startGateway({
      runtime: new FakeRuntime(),
      hub: new StreamHub(rt.stream, 200),
      presence: new PresenceRegistry(rt.redis),
      spacePresence,
      spaceAccess,
      bridge: new DeviceBridge(rt.redis),
      revocations: new DeviceRevocations(rt.redis),
      verifier: new TokenVerifier({ cortexUrl: stub.baseUrl }),
      gatewayId: `gw-ev-${tag}`,
      subscribeDeviceCalls: async () => () => undefined,
    });
    const revSub = rt.redis.duplicate();
    const stopFeed = await followSpaceRevocations(gw, revSub);

    const tokenFor = async (userId: string) => {
      const res = await fetch(`${stub.baseUrl}/stub/session`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ userId }),
      });
      return ((await res.json()) as { token: string }).token;
    };

    const pub = publisher();
    const publishBoth = async (body: Record<string, unknown>) => {
      const ev = event(body);
      await fetch(`${stub.baseUrl}/stub/events`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(ev),
      });
      await pub.publish(ev as never);
    };

    const startBlockedSpaceRun = async (runId: string, userId: string, spaceId: string) => {
      const res = await fetch(`${stub.baseUrl}/internal/v1/runs`, {
        method: "POST",
        headers: { authorization: `Bearer ${stub.technicalToken}`, "content-type": "application/json" },
        body: JSON.stringify({ runId, userId, agentId: "supplier-monitor", version: 8, spaceId, threadId: `thr-${tag}` }),
      });
      await rt.redis.set(`mb:run-token:${runId}`, ((await res.json()) as { token: string }).token, "EX", 3600);
      await rt.client.workflow.start("agentWorkflow", {
        taskQueue: `farm-${tag}`,
        workflowId: runId,
        args: [{ runId, kind: "farm", tenant: "acme", userId, agentId: "supplier-monitor", agentVersion: 8, task: "создай заказ", spaceId, threadId: `thr-${tag}` }],
        typedSearchAttributes: [
          { key: SA_TENANT, value: "acme" },
          { key: SA_OWNER, value: userId },
          { key: SA_KIND, value: "agent_run" },
          { key: SA_AGENT, value: "supplier-monitor" },
          { key: SA_SPACE, value: spaceId },
        ],
      });
    };

    const client7 = await openClient(gw.url, await tokenFor("user:7"));
    const client42 = await openClient(gw.url, await tokenFor("user:42"));
    try {
      // Warm up the role cache and user:7 subscription in spc-events.
      client7.send({ type: "space.subscribe", spaceId: "spc-events", threadId: `thr-${tag}` });
      client42.send({ type: "space.subscribe", spaceId: "spc-events", threadId: `thr-${tag}` });
      await until(async () => (await spacePresence.list("acme", "spc-events")).length === 2);

      // 1. space.member_removed → cancels user:7's run, clears cache, and unsubscribes the stream on the gateway.
      const runRm = `run/acme/spc-rm-${tag}`;
      await startBlockedSpaceRun(runRm, "user:7", "spc-events");
      await delay(1_500);
      await publishBoth({ type: "space.member_removed", spaceId: "spc-events", userId: "user:7" });
      await until(async () => (await statusOf(runRm)) === "COMPLETED");
      expect(((await rt.client.workflow.getHandle(runRm).result()) as { status: string }).status).toBe("cancelled");
      await client7.waitFor((m) => m.type === "error" && m.code === "forbidden" && m.ref === "space.subscribe");
      await until(async () => !(await spacePresence.list("acme", "spc-events")).some((p) => p.userId === "user:7"));
      client7.send({ type: "threads.list", requestId: "after-rm", spaceId: "spc-events" });
      await client7.waitFor((m) => m.type === "error" && m.code === "forbidden" && m.ref === "after-rm");

      // 2. space.member_role_changed (to non-viewer) + 3. space.roster_changed → permissionsChanged signal to agentWorkflow.
      const runKeep = `run/acme/spc-keep-${tag}`;
      await startBlockedSpaceRun(runKeep, "user:42", "spc-events");
      await delay(1_500);
      await publishBoth({ type: "space.member_role_changed", spaceId: "spc-events", userId: "user:42", role: "editor" });
      await until(async () => (await signals(runKeep)).filter((s) => s === "permissionsChanged").length >= 1);

      await publishBoth({ type: "space.roster_changed", spaceId: "spc-events" });
      await until(async () => (await signals(runKeep)).filter((s) => s === "permissionsChanged").length >= 2);

      // 4. space.archived → stops both agentWorkflow and the thread's SpaceThreadWorkflow, and unsubscribes the remaining member.
      const threadId = `thr-arch-${tag}`;
      const threadWfId = spaceThreadWorkflowId("acme", "spc-events", threadId);
      await rt.client.workflow.start("spaceThreadWorkflow", {
        taskQueue: `harness-${tag}`,
        workflowId: threadWfId,
        args: [{ tenant: "acme", spaceId: "spc-events", threadId, title: "Архивный", createdBy: "user:42" }],
        typedSearchAttributes: spaceThreadSearchAttributes("acme", "spc-events", "user:42"),
      });
      await delay(1_500);

      await publishBoth({ type: "space.archived", spaceId: "spc-events" });
      await until(async () => (await statusOf(runKeep)) === "COMPLETED" && (await statusOf(threadWfId)) === "COMPLETED");
      expect(((await rt.client.workflow.getHandle(runKeep).result()) as { status: string }).status).toBe("cancelled");
      expect(((await rt.client.workflow.getHandle(threadWfId).result()) as { archived: boolean }).archived).toBe(true);
      await client42.waitFor((m) => m.type === "error" && m.code === "forbidden" && m.ref === "space.subscribe");
    } finally {
      await pub.close();
      await client7.close();
      await client42.close();
      await stopFeed();
      revSub.disconnect();
      await gw.close();
    }
  }, 90_000);
});

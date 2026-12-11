import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { S3BlobStore, ScriptedLanguageModel, SA_AGENT, SA_KIND, SA_OWNER, SA_TENANT, startTestMcpServer, type ScriptedReply, type TestMcpServer } from "@megabrain/activities";
import { TokenVerifier } from "@megabrain/auth";
import { followDeviceRevocations, openClient, startGateway, TemporalRuntime, type Gateway } from "@megabrain/gateway";
import { DeviceBridge, DeviceRevocations, PresenceRegistry, RedisStreamPort, StreamHub } from "@megabrain/stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startCortexEventsConsumer } from "./cortex-events.js";
import { createRuntime, type Runtime } from "./runtime.js";

/**
 * Group 12 stage-1-first-launch: end-to-end verification against the REAL cortex on the stand (not a stub).
 * Run: infra/stand/scripts/e2e-stage1.sh (creates service accounts and passes tokens via environment).
 * Skipped if MB_E2E_CORTEX_URL is not set.
 */
const CORTEX = process.env.MB_E2E_CORTEX_URL;
const env = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} is required`);
  return v;
};
const s3 = { endpoint: "http://127.0.0.1:18333", bucket: "megabrain", accessKeyId: "megabrain", secretAccessKey: "megabrain-dev-secret", prefix: `test/${process.pid}-${Date.now()}/` };  // dedicated prefix: tests do not touch stand texts (platform/)
const VAULT = { address: "http://127.0.0.1:18200", token: "dev-root" };
const TENANT = process.env.MB_E2E_TENANT ?? "acme";
const QUEUE = "harness-e2e";
/** Dedicated stand namespace: queues do not overlap with the client's dev stack in `acme`. */
const NAMESPACE = process.env.MB_E2E_NAMESPACE ?? "e2e";

/** Run log: each scenario step with its result — printed at the end (docs/e2e-stage-1.md in cortex). */
const journal: string[] = [];
const step = (s: string) => {
  journal.push(`- ${new Date().toISOString().slice(11, 19)} ${s}`);
};

/** Switchable proxy to cortex: simulates a "stopped cortex" for runtime and gateway (task 12.3). */
async function cortexProxy(target: string) {
  let up = true;
  const t = new URL(target);
  const server: Server = createServer((req, res) => {
    if (!up) return void req.socket.destroy();
    const p = httpRequest({ host: t.hostname, port: t.port, path: req.url, method: req.method, headers: req.headers }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    p.on("error", () => res.writeHead(502).end());
    req.pipe(p);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    set: (v: boolean) => void (up = v),
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

describe.skipIf(!CORTEX)("stage-1: сквозная проверка с cortex (группа 12)", () => {
  const tag = randomUUID().slice(0, 6);
  const conn = `erp${tag}`;
  const secret = `e2e-${randomUUID()}`;
  let mcp: TestMcpServer;
  let proxy: Awaited<ReturnType<typeof cortexProxy>>;
  let rt: Runtime;
  let gw: Gateway;
  let stopFeed: () => Promise<void>;
  let consumer: { close(): Promise<void> };
  let admin: string;
  let author: { id: number; ref: string; token: string };
  let runRole: number;
  const runAgents = new Set<string>(["harness"]);
  /** Launch role permissions: harness, e2e agents, and connection tools (set only grows). */
  const grant = async (agentId?: string) => {
    if (agentId) runAgents.add(agentId);
    await ok("PUT", `/api/v1/roles/${runRole}/grants`, admin, {
      permissions: [...[...runAgents].map((a) => `agent:run:${a}`), "agent:publish:harness", `connection:use:${conn}:stock.get`, `connection:use:${conn}:po.create`],
    });
  };

  const model = new ScriptedLanguageModel((o: LanguageModelV4CallOptions): ScriptedReply => {
    const last = o.prompt[o.prompt.length - 1];
    const tools = (o.tools ?? []).map((t) => ("name" in t ? t.name : ""));
    if (last?.role === "user") {
      const text = JSON.stringify(last.content);
      const po = tools.find((n) => n.endsWith("_po_create"));
      const stock = tools.find((n) => n.endsWith("_stock_get"));
      if (text.includes("заказ") && po) return { toolCalls: [{ id: `p-${randomUUID().slice(0, 6)}`, name: po, input: { qty: 1 } }] };
      if (text.includes("склад") && stock) return { toolCalls: [{ id: `s-${randomUUID().slice(0, 6)}`, name: stock, input: { sku: "A-1" } }] };
      return { text: ["ок"] };
    }
    return { text: ["готово"] };
  });

  const api = async <T = Record<string, unknown>>(method: string, path: string, token: string, body?: unknown): Promise<{ status: number; body: T }> => {
    const r = await fetch(`${CORTEX}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    return { status: r.status, body: (text ? JSON.parse(text) : {}) as T };
  };
  const ok = async <T = Record<string, unknown>>(method: string, path: string, token: string, body?: unknown): Promise<T> => {
    const r = await api<T>(method, path, token, body);
    if (r.status >= 300) throw new Error(`${method} ${path}: ${r.status} ${JSON.stringify(r.body)}`);
    return r.body;
  };
  const login = async (email: string, password: string) => {
    const r = await fetch(`${CORTEX}/api/v1/auth/email/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password }) });
    if (!r.ok) throw new Error(`login ${email}: ${r.status}`);
    return ((await r.json()) as { token: string }).token;
  };
  const roleId = async (name: string) => (await ok<{ data: { id: number; name: string }[] }>("GET", "/api/v1/admin/roles?limit=200", admin)).data.find((r) => r.name === name)?.id as number;
  const newUser = async (roles: number[]) => {
    const email = `e2e-${randomUUID().slice(0, 8)}@acme.local`;
    const password = `pw-${randomUUID()}`;
    const u = await ok<{ id: number }>("POST", "/api/v1/users", admin, { email, password, firstName: "E2E", lastName: tag, roles: roles.map((id) => ({ id })), status: { id: 1 } });
    return { id: u.id, ref: `user:${u.id}`, email, password };
  };
  const registerDevice = async (token: string, deviceId = `dev-${randomUUID().slice(0, 8)}`) => {
    const r = await ok<{ session: { access_token: string; refresh_token: string }; policy: unknown }>("POST", "/api/v1/me/devices", token, { deviceId, name: "E2E", platform: "linux" });
    return { deviceId, ...r.session, policy: r.policy };
  };
  const refresh = (refreshToken: string, deviceId: string) =>
    fetch(`${CORTEX}/oauth/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: "megabrain-desktop", device_id: deviceId }) });
  const until = async (fn: () => Promise<boolean>, ms = 30_000) => {
    const deadline = Date.now() + ms;
    while (!(await fn())) {
      if (Date.now() > deadline) throw new Error("timeout");
      await delay(250);
    }
  };
  const statusOf = async (id: string) => (await rt.client.workflow.getHandle(id).describe()).status.name;
  const blobs = new S3BlobStore({ bucket: s3.bucket, prefix: s3.prefix, config: { endpoint: s3.endpoint, credentials: { accessKeyId: s3.accessKeyId, secretAccessKey: s3.secretAccessKey } } });

  /** Version upload from CI (service account) and publication by an administrator. */
  const uploadAndPublish = async (spec: Record<string, unknown>) => {
    const r = await ok<{ agentId: string; version: number }>("POST", "/internal/v1/agents/versions", env("MB_E2E_CI_TOKEN"), { spec });
    await blobs.putText(`blob://specs/${r.agentId}/${r.version}/instructions.md`, "Ты агент проверки.");
    // Published by the agent owner (author), as in production; an operator without agent:publish permission cannot.
    await ok("POST", `/api/v1/agents/${r.agentId}/versions/${r.version}/publish`, author.token, {});
    return r;
  };
  const agentSpec = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    version: 1,
    owner: { tenant: TENANT, createdBy: author.ref },
    model: { provider: "deepseek", id: "deepseek-chat" },
    instructions: `blob://specs/${id}/1/instructions.md`,
    tools: [{ ref: `mcp:${conn}`, allow: ["stock.get", { name: "po.create", approval: "always" }] }],
    limits: { maxSteps: 20, maxTokens: 100000, timeout: "10m" },
    ...extra,
  });
  /** Launches the agent the same way run_agent does: cortex capability token -> cache -> workflow. */
  const startRun = async (userRef: string, agentId: string, version: number, task: string) => {
    const runId = `run/${TENANT}/e2e-${randomUUID().slice(0, 8)}`;
    const issued = await api<{ token: string; code?: string }>("POST", "/internal/v1/runs", env("MB_E2E_RUNTIME_TOKEN"), { runId, userId: userRef, agentId, version });
    if (issued.status !== 200) return { runId, issued };
    await rt.redis.set(`mb:run-token:${runId}`, issued.body.token, "EX", 3600);
    await rt.client.workflow.start("agentWorkflow", {
      taskQueue: `farm-${tag}`,
      workflowId: runId,
      args: [{ runId, kind: "farm", tenant: TENANT, userId: userRef, agentId, agentVersion: version, task }],
      typedSearchAttributes: [
        { key: SA_TENANT, value: TENANT },
        { key: SA_OWNER, value: userRef },
        { key: SA_KIND, value: "agent_run" },
        { key: SA_AGENT, value: agentId },
      ],
    });
    return { runId, issued };
  };

  beforeAll(async () => {
    mcp = await startTestMcpServer(secret);
    await fetch(`${VAULT.address}/v1/secret/data/megabrain/e2e/${conn}`, { method: "POST", headers: { "x-vault-token": VAULT.token }, body: JSON.stringify({ data: { token: secret } }) });
    proxy = await cortexProxy(CORTEX as string);
    admin = await login(env("MB_E2E_OPERATOR_EMAIL"), env("MB_E2E_OPERATOR_PASSWORD"));

    // ERP connection with a service account: cortex stores only a secret reference.
    await ok("POST", "/api/v1/connections", admin, { id: conn, title: "ERP e2e", url: mcp.url, transport: "streamable-http", auth: { mode: "service_account", secretRef: `megabrain/e2e/${conn}#token` } });
    await ok("POST", `/api/v1/connections/${conn}/tools/refresh`, admin, {});
    await ok("PUT", `/api/v1/connections/${conn}/tools/stock.get/risk-class`, admin, { riskClass: "read" });
    await ok("PUT", `/api/v1/connections/${conn}/tools/po.create/risk-class`, admin, { riskClass: "irreversible" });

    // Launch role: permission for harness, e2e agents, and connection tools.
    const role = await ok<{ id: number }>("POST", "/api/v1/roles", admin, { name: `e2e-run-${tag}`, description: "e2e" });
    runRole = role.id;
    const a = await newUser([await roleId("agent-author"), runRole]);
    author = { id: a.id, ref: a.ref, token: await login(a.email, a.password) };
    await grant();
    // Installation's personal agent (harness): preparation does not start the harness without a published version.
    const h = await api<{ currentVersion: number | null }>("GET", "/internal/v1/agents/harness", env("MB_E2E_RUNTIME_TOKEN"));
    if (h.status === 404) {
      await uploadAndPublish(agentSpec("harness", { tools: [{ ref: `mcp:${conn}`, allow: ["stock.get"] }] }));
      step("подготовка стенда: harness загружен из CI и опубликован");
    } else if (!h.body.currentVersion) {
      const [latest] = await ok<{ version: number }[]>("GET", "/api/v1/admin/agents/harness/versions", admin);
      await blobs.putText(`blob://specs/harness/${latest.version}/instructions.md`, "Ты персональный агент.");
      await ok("POST", `/api/v1/agents/harness/versions/${latest.version}/publish`, author.token, {});
      step(`подготовка стенда: опубликована harness v${latest.version}`);
    }

    rt = await createRuntime(
      {
        temporalAddress: "127.0.0.1:7233",
        namespace: NAMESPACE,
        buildId: "e2e",
        // Dedicated Redis DB: cortex processed-event markers do not overlap with the client's dev stack.
        redisUrl: "redis://127.0.0.1:16379/1",
        cortexUrl: proxy.url,
        cortexToken: env("MB_E2E_RUNTIME_TOKEN"),
        s3,
        vault: VAULT,
        mcpConnections: [`mcp:${conn}`],
        harnessTaskQueue: QUEUE,
        farmTaskQueue: `farm-${tag}`,
        unversioned: true,
      },
      { modelResolver: () => model },
    );
    void rt.run();
    consumer = await startCortexEventsConsumer(
      [process.env.MB_KAFKA_BROKERS ?? "127.0.0.1:19092"],
      { client: rt.client, redis: rt.redis, revocations: new DeviceRevocations(rt.redis), notifications: { sendPhoneCode: async () => undefined, sendTest: async () => undefined } },
      `e2e-${tag}`,
    );
    gw = await startGateway({
      runtime: new TemporalRuntime(rt.client),
      hub: new StreamHub(new RedisStreamPort({ redis: rt.redis }), 200),
      presence: new PresenceRegistry(rt.redis),
      bridge: new DeviceBridge(rt.redis),
      revocations: new DeviceRevocations(rt.redis),
      verifier: new TokenVerifier({ cortexUrl: proxy.url }),
      gatewayId: `e2e-${tag}`,
      subscribeDeviceCalls: async () => () => undefined,
    });
    stopFeed = await followDeviceRevocations(gw, rt.redis.duplicate());
    await delay(2_000);
  }, 180_000);

  afterAll(async () => {
    await stopFeed?.().catch(() => undefined);
    await gw?.close();
    await consumer?.close();
    await rt?.shutdown();
    await proxy?.close();
    await mcp?.close();
    console.log(`\n=== Журнал прогона ${new Date().toISOString()} (tag ${tag}) ===\n${journal.join("\n")}\n`);
  }, 60_000);

  it("12.1 первый запуск: вход с устройством → подготовка → агент из CI → публикация → токен полномочий → продление", async () => {
    const u = await newUser([await roleId("employee"), runRole]);
    const session = await login(u.email, u.password);
    const dev = await registerDevice(session);
    step(`12.1 вход ${u.ref}, устройство ${dev.deviceId} зарегистрировано, политика ${JSON.stringify(dev.policy)}`);
    const c = await openClient(gw.url, dev.access_token);
    step("12.1 шлюз принял сессионный токен устройства (проверка по ключам cortex)");
    await c.close();

    await ok("POST", `/api/v1/users/${u.id}/provisioning`, admin, {});
    await until(async () => (await ok<{ state: string }>("GET", `/api/v1/users/${u.id}/provisioning`, admin)).state === "done", 90_000);
    step(`12.1 подготовка ${u.ref}: done (workflow provision в Temporal стенда, namespace ${NAMESPACE}, очередь ${QUEUE})`);

    const agentId = `e2e-check-${tag}`;
    await grant(agentId);
    const up = await uploadAndPublish(agentSpec(agentId));
    step(`12.1 агент ${agentId} v${up.version} загружен из CI и опубликован`);

    const { runId, issued } = await startRun(u.ref, agentId, up.version, "проверь склад");
    expect(issued.status).toBe(200);
    const claims = await new TokenVerifier({ cortexUrl: CORTEX as string }).verifyCapability(issued.body.token);
    step(`12.1 токен полномочий выдан: run ${runId}, инструменты ${JSON.stringify((claims as { tools?: unknown }).tools ?? "hash")}`);
    const result = (await rt.client.workflow.getHandle(runId).result()) as { status: string };
    expect(["cancelled", "failed"]).not.toContain(result.status);
    expect(mcp.calls.get("stock.get")).toBeGreaterThan(0);
    step(`12.1 запуск завершён: ${result.status}, stock.get вызван ${mcp.calls.get("stock.get")} раз через MCP с секретом из vault`);

    const renewed = await ok<{ token: string }>("POST", `/internal/v1/runs/${encodeURIComponent(runId)}/renew`, env("MB_E2E_RUNTIME_TOKEN"), { token: issued.body.token });
    const rc = await new TokenVerifier({ cortexUrl: CORTEX as string }).verifyCapability(renewed.token);
    expect(rc.exp).toBeGreaterThanOrEqual(claims.exp);
    step("12.1 продление токена полномочий: новый токен проверен по ключам cortex");
  }, 240_000);

  it("12.2 отключение: остановка агента и отключение пользователя при идущем запуске", async () => {
    const u = await newUser([await roleId("employee"), runRole]);
    const agentId = `e2e-stop-${tag}`;
    await grant(agentId);
    const up = await uploadAndPublish(agentSpec(agentId));
    const run = await startRun(u.ref, agentId, up.version, "создай заказ");
    expect(run.issued.status).toBe(200);
    await delay(2_000);
    expect(await statusOf(run.runId)).toBe("RUNNING");
    const sent = Date.now();
    await ok("POST", `/api/v1/agents/${agentId}/stop`, admin, { reason: "e2e 12.2" });
    await until(async () => (await statusOf(run.runId)) !== "RUNNING");
    const r = (await rt.client.workflow.getHandle(run.runId).result()) as { status: string };
    expect(r.status).toBe("cancelled");
    step(`12.2 агент остановлен в cortex → agent.stopped → запуск ${run.runId} отменён за ${Date.now() - sent} мс`);
    const denied = await startRun(u.ref, agentId, up.version, "создай заказ");
    expect([denied.issued.status, denied.issued.body.code]).toEqual([403, "agent_stopped"]);
    step("12.2 новый запуск остановленного агента: cortex отказал (403 agent_stopped)");
    await ok("POST", `/api/v1/agents/${agentId}/resume`, admin, {});

    const run2 = await startRun(u.ref, agentId, up.version, "создай заказ");
    await delay(2_000);
    const sent2 = Date.now();
    await ok("POST", `/api/v1/users/${u.id}/disable`, admin, { reason: "e2e 12.2" });
    await until(async () => (await statusOf(run2.runId)) !== "RUNNING");
    step(`12.2 пользователь отключён → user.disabled → запуск ${run2.runId}: ${await statusOf(run2.runId)} за ${Date.now() - sent2} мс`);
    const renew = await api<{ code: string }>("POST", `/internal/v1/runs/${encodeURIComponent(run2.runId)}/renew`, env("MB_E2E_RUNTIME_TOKEN"), { token: run2.issued.body.token });
    expect([renew.status, renew.body.code]).toEqual([403, "user_disabled"]);
    step("12.2 продление токена отключённого пользователя: 403 user_disabled");
  }, 240_000);

  it("12.3 cortex недоступен: идущий запуск продолжается, шлюз проверяет сессии локально", async () => {
    const u = await newUser([await roleId("employee"), runRole]);
    const session = await login(u.email, u.password);
    const dev = await registerDevice(session);
    const agentId = `e2e-down-${tag}`;
    await grant(agentId);
    const up = await uploadAndPublish(agentSpec(agentId));
    // Cortex keys are already in the gateway cache (first connection); the run passed preparation and is awaiting approval.
    await (await openClient(gw.url, dev.access_token)).close();
    const run = await startRun(u.ref, agentId, up.version, "создай заказ");
    await delay(3_000);
    expect(await statusOf(run.runId)).toBe("RUNNING");
    proxy.set(false);
    step("12.3 cortex недоступен для runtime и шлюза");
    try {
      // Permission recalculation while cortex is unavailable: continues with the active token, the run does not fail.
      await rt.client.workflow.getHandle(run.runId).signal("permissionsChanged", { eventId: `e2e-${tag}` });
      await delay(5_000);
      expect(await statusOf(run.runId)).toBe("RUNNING");
      step("12.3 запуск продолжается по действующему токену полномочий (пересчёт прав при недоступном cortex не прервал его)");
      const c = await openClient(gw.url, dev.access_token);
      step("12.3 шлюз принял сессионный токен без обращения к cortex");
      await c.close();
    } finally {
      proxy.set(true);
      await rt.client.workflow.getHandle(run.runId).cancel().catch(() => undefined);
    }
  }, 240_000);

  it("12.4, 12.5 устройство: политика → отзыв при открытом соединении → восстановление → новый вход", async () => {
    const u = await newUser([await roleId("employee")]);
    const session = await login(u.email, u.password);
    const dev = await registerDevice(session);
    step(`12.4 устройство ${dev.deviceId}: политика ${JSON.stringify(dev.policy)}`);
    const c = await openClient(gw.url, dev.access_token);
    const closed = new Promise<number>((r) => c.ws.once("close", (code) => r(code)));
    const sent = Date.now();
    await ok("POST", `/api/v1/devices/${dev.deviceId}/revoke`, admin, { reason: "e2e 12.4" });
    const code = await Promise.race([closed, delay(15_000).then(() => -1)]);
    expect(code).toBe(4403);
    step(`12.4 отзыв в cortex → device.revoked → шлюз закрыл соединение (код ${code}) за ${Date.now() - sent} мс`);
    const r = await refresh(dev.refresh_token, dev.deviceId);
    expect(r.status).toBeGreaterThanOrEqual(400);
    step(`12.4 обновление токена отозванного устройства отклонено (${r.status})`);
    await expect(openClient(gw.url, dev.access_token)).rejects.toThrow(/403|401/);

    await ok("POST", `/api/v1/devices/${dev.deviceId}/restore`, admin, {});
    await delay(1_100); // new token — strictly later than the revocation time (iat in seconds)
    const again = await registerDevice(await login(u.email, u.password), dev.deviceId);
    const c2 = await openClient(gw.url, again.access_token);
    step("12.5 устройство восстановлено, новый вход: шлюз принял новую сессию");
    await c2.close();
    await expect(openClient(gw.url, dev.access_token)).rejects.toThrow(/403|401/);
    step("12.5 прежний токен устройства по-прежнему отклонён");
  }, 120_000);

  it("12.6 закрытие подключения: инструменты mcp недоступны идущему запуску", async () => {
    const u = await newUser([await roleId("employee"), runRole]);
    const agentId = `e2e-conn-${tag}`;
    await grant(agentId);
    const up = await uploadAndPublish(agentSpec(agentId));
    const run = await startRun(u.ref, agentId, up.version, "создай заказ");
    await delay(2_000);
    const signals = async () =>
      (await rt.client.workflow.getHandle(run.runId).fetchHistory()).events?.flatMap((e) => (e.workflowExecutionSignaledEventAttributes?.signalName ? [e.workflowExecutionSignaledEventAttributes.signalName] : [])) ?? [];
    await ok("POST", `/api/v1/connections/${conn}/close`, admin, { reason: "e2e 12.6" });
    await until(async () => (await signals()).includes("permissionsChanged"));
    step(`12.6 подключение закрыто → connection.closed → запуск ${run.runId} получил сигнал пересчёта прав`);
    const renewed = await ok<{ token: string }>("POST", `/internal/v1/runs/${encodeURIComponent(run.runId)}/renew`, env("MB_E2E_RUNTIME_TOKEN"), { token: run.issued.body.token });
    const claims = (await new TokenVerifier({ cortexUrl: CORTEX as string }).verifyCapability(renewed.token)) as { tools?: { ref?: string; name?: string }[] };
    expect(JSON.stringify(claims.tools ?? [])).not.toContain(`mcp:${conn}`);
    step(`12.6 продлённый токен запуска без инструментов mcp:${conn}`);
    await ok("POST", `/api/v1/connections/${conn}/open`, admin, {});
    await rt.client.workflow.getHandle(run.runId).cancel().catch(() => undefined);
  }, 120_000);

  // 12.7: same actions via the admin console (browser); runtime reacts the same as to API calls.
  const ADMIN_URL = process.env.MB_E2E_ADMIN_URL;
  it.skipIf(!ADMIN_URL || !process.env.MB_E2E_CORTEX_DIR)("12.7 консоль администратора: отключение, отзыв и восстановление, остановка, закрытие", async () => {
    // Playwright is imported from cortex (not present in core): only browser launch and page are needed.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { chromium } = createRequire(`${process.env.MB_E2E_CORTEX_DIR}/package.json`)("playwright") as { chromium: { launch(): Promise<any> } };
    const u = await newUser([await roleId("employee"), runRole]);
    const dev = await registerDevice(await login(u.email, u.password));
    const agentId = `e2e-ui-${tag}`;
    await grant(agentId);
    const up = await uploadAndPublish(agentSpec(agentId));
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.goto(`${ADMIN_URL}/`);
      await page.getByTestId("login-button").click();
      await page.locator("#email").fill(env("MB_E2E_OPERATOR_EMAIL"));
      await page.locator("#password").fill(env("MB_E2E_OPERATOR_PASSWORD"));
      await page.locator("button[type=submit]").click();
      await page.getByTestId("nav").waitFor();
      step("12.7 вход в консоль через OAuth cortex");
      const confirm = async (reason: string) => {
        await page.getByTestId("confirm-reason").fill(reason);
        await page.getByTestId("confirm-ok").click();
      };

      // Stopping the agent during an active run.
      const run = await startRun(u.ref, agentId, up.version, "создай заказ");
      await delay(2_000);
      await page.getByTestId("nav-agents").click();
      await page.getByTestId("agents-search").fill(agentId);
      await page.getByTestId("agent-row").filter({ hasText: agentId }).click();
      await page.getByTestId("agent-stop").click();
      await confirm("e2e 12.7");
      await page.getByTestId("agent-status").filter({ hasText: "остановлен" }).waitFor();
      await until(async () => (await statusOf(run.runId)) !== "RUNNING");
      expect(((await rt.client.workflow.getHandle(run.runId).result()) as { status: string }).status).toBe("cancelled");
      step(`12.7 агент остановлен из консоли → запуск ${run.runId} отменён`);
      await page.getByTestId("agent-resume").click();
      await page.getByTestId("agent-status").filter({ hasText: "работает" }).waitFor();

      // Closing the connection during an active run.
      const run2 = await startRun(u.ref, agentId, up.version, "создай заказ");
      await delay(2_000);
      await page.getByTestId("nav-connections").click();
      await page.getByTestId("connection-row").filter({ hasText: `mcp:${conn}` }).click();
      await page.getByTestId("connection-close").click();
      await confirm("e2e 12.7");
      await page.getByTestId("connection-status").filter({ hasText: "закрыто" }).waitFor();
      const signals = async () =>
        (await rt.client.workflow.getHandle(run2.runId).fetchHistory()).events?.flatMap((e) => (e.workflowExecutionSignaledEventAttributes?.signalName ? [e.workflowExecutionSignaledEventAttributes.signalName] : [])) ?? [];
      await until(async () => (await signals()).includes("permissionsChanged"));
      step(`12.7 подключение закрыто из консоли → запуск ${run2.runId} получил сигнал пересчёта прав`);
      await page.getByTestId("connection-open").click();
      await page.getByTestId("connection-status").filter({ hasText: "открыто" }).waitFor();

      // Revoking and restoring a device while a connection is open.
      const c = await openClient(gw.url, dev.access_token);
      const closed = new Promise<number>((r) => c.ws.once("close", (code) => r(code)));
      await page.getByTestId("nav-devices").click();
      await page.getByTestId("devices-search").fill(u.email);
      const row = page.getByTestId("device-row").filter({ hasText: u.email });
      await row.getByTestId("device-revoke").click();
      await confirm("e2e 12.7");
      expect(await Promise.race([closed, delay(15_000).then(() => -1)])).toBe(4403);
      step("12.7 устройство отозвано из консоли → шлюз закрыл соединение (4403)");
      await row.getByTestId("device-restore").click();
      await row.getByTestId("device-status").filter({ hasText: "ожидает входа" }).waitFor();
      step("12.7 устройство восстановлено из консоли — ожидает нового входа");

      // Disabling a user during an active run.
      const run3 = await startRun(u.ref, agentId, up.version, "создай заказ");
      await delay(2_000);
      await page.getByTestId("nav-users").click();
      await page.getByTestId("users-search").fill(u.email);
      await page.getByTestId("user-row").filter({ hasText: u.email }).click();
      await page.getByTestId("user-disable").click();
      await confirm("e2e 12.7");
      await page.getByTestId("user-status").filter({ hasText: "отключён" }).waitFor();
      await until(async () => (await statusOf(run3.runId)) !== "RUNNING");
      step(`12.7 пользователь отключён из консоли → запуск ${run3.runId}: ${await statusOf(run3.runId)}`);
    } finally {
      await browser.close();
    }
  }, 240_000);
});

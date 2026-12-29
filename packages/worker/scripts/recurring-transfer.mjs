// Opt-in local stand acceptance. No real SAP route, external notifications or business records.
// Only a plan matching the random test order can reach the isolated worker.
import { createAgentTestEnv, runInput, reply } from "../../workflows/dist/testing/agent-env.js";
import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, URL } from "node:url";
import process from "node:process";
import console from "node:console";
import { Client as Pg } from "pg";
import { z } from "zod";
import { Client, Connection } from "@temporalio/client";
import { Worker, NativeConnection, Runtime, DefaultLogger } from "@temporalio/worker";
import {
  Bindings,
  createToolActivities,
  mcpTool,
  startTestMcpServer,
  compileTask,
  recurringActivities,
  recurringTools,
  SYSTEM_DESCRIPTORS,
  taskGuidance,
  prepareTaskPlanning,
  resolveTaskTimes,
} from "@megabrain/activities";

const env = process.env;
const namespace = "acme";
const address = "127.0.0.1:7233";
const queue = "transfer-demo-" + randomUUID();
const order = String(randomInt(10000000, 99999999));
const source = "demo_shipments";
const model = { provider: env.EVAL_PROVIDER, id: env.EVAL_MODEL };
if (env.MB_TEST_TASK_TRANSFER !== "1" || !model.provider || !model.id || !env.MB_E2E_RUNTIME_TOKEN || !env.DEMO_DB_PASSWORD)
  throw Error("Set the local stand test variables as described in docs/runbook/recurring-tasks.md");

async function api(path, token, body, expected) {
  const resp = await globalThis.fetch("http://127.0.0.1:3100/" + path, {
    method: body ? "POST" : "GET",
    signal: globalThis.AbortSignal.timeout(10000),
    redirect: "error",
    headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (expected) return assert.equal(resp.status, expected, path);
  if (!resp.ok) throw Error(path + " HTTP " + resp.status);
  return resp.json();
}
const { user, token } = await api("api/v1/auth/email/login", undefined, {
  email: env.CORTEX_OPERATOR_EMAIL,
  password: env.CORTEX_OPERATOR_PASSWORD,
});
const owner = "user:" + user.id;
const registry = (path, data) => api("internal/v1/tasks/" + path, env.MB_E2E_RUNTIME_TOKEN, data);
const ownerApi = (body, status) => api("api/v1/me/tasks" + (body ? "/control" : ""), token, body, status);
await registry("list", { owner });
const db = new Pg({
  host: "127.0.0.1",
  port: Number(env.DEMO_DB_PORT ?? 15433),
  database: "erp",
  user: "erp_owner",
  password: env.DEMO_DB_PASSWORD,
});
const cleanup = [];
Runtime.install({ logger: new DefaultLogger("ERROR") });
const bindings = Bindings.parse({
  [source]: {
    description: "Тестовый трек-номер отправления по номеру заказа ERP",
    read: "mcp:demo-erp/lookup",
    field: "tracking",
    target: { name: "sap", read: "mcp:demo-sap/get", write: "mcp:demo-sap/fill", field: "tracking" },
  },
});
const grant = {
  claims: { agent: { version: 1 } },
  allows(key) {
    return Boolean(this.tool(key));
  },
  tool(key) {
    if (key === "mcp:demo-sap/fill") return { risk: "write", approval: "always" };
    if (["mcp:demo-sap/get", "mcp:demo-erp/lookup"].includes(key)) return { risk: "read", approval: "never" };
  },
};
const permissions = { authorize: async () => grant, get: async () => grant, refresh: async () => grant };
const ctx = { tenant: namespace, agentId: "harness", userId: owner, runId: queue, idempotencyKey: queue };
async function createFromChat(client, get) {
  const text =
    "Следи по событиям за заказом " +
    order +
    ". Как появится трек-номер в ERP, перенеси его в SAP один раз. Резервный опрос каждые 15 минут.";
  const tools = ["list_task_sources", "create_task"].map((key) => ({
    key,
    ...SYSTEM_DESCRIPTORS[key],
    source: "system",
    risk: key === "create_task" ? "write" : "read",
    approval: key === "create_task" ? "always" : "never",
  }));
  let tokens = 0,
    approved,
    created,
    failure;
  const chat = await createAgentTestEnv({
    setup: { model, system: taskGuidance(false) },
    tools,
    async model(input, step) {
      // Only planning consumes live tokens. After tool completion the test needs no prose.
      if (created || failure) return reply("Конец проверки", 0);
      try {
        assert.ok(step < 2);
        const now = Date.now();
        const request = prepareTaskPlanning({ ...input, maxOutputTokens: 600 }, now);
        const result = await client.workflow.execute("evaluateTaskRequest", {
          taskQueue: queue,
          workflowId: queue + "-model-" + step,
          args: [request],
          workflowExecutionTimeout: "110s",
        });
        tokens += result.usage.totalTokens;
        const output = resolveTaskTimes(result, now, request);
        assert.equal(output.toolCalls.length, 1);
        const [call] = output.toolCalls;
        assert.equal(call.tool, step === 0 ? "list_task_sources" : "create_task");
        if (step === 1) {
          // Label and timebox the synthetic task before the approval is displayed.
          call.input = {
            ...call.input,
            title: "[ДЕМО] Перенос трек-номера " + order,
            expiresAt: new Date(Date.now() + 600000).toISOString(),
          };
        }
        return output;
      } catch (error) {
        failure = error;
        return reply("Ошибка проверки", 0);
      }
    },
    async executeTool({ tool, input }) {
      try {
        if (tool === "list_task_sources") return { ok: true, output: await get(tool).execute(tool, input, ctx) };
        assert.equal(tool, "create_task");
        assert.ok(approved);
        assert.deepEqual(input, approved);
        created = await get(tool).execute(tool, input, ctx);
        return { ok: true, output: created };
      } catch (error) {
        failure = error;
        return { ok: false, error: { code: "invalid_input", message: "Test rejected the plan" } };
      }
    },
  });
  cleanup.push(() => chat.teardown());
  const handle = await chat.env.client.workflow.start("agentWorkflow", {
    taskQueue: chat.taskQueue,
    workflowId: queue + "-chat",
    args: [runInput({ kind: "harness", agentId: "harness", agentVersion: 1, userId: owner, task: undefined })],
  });
  cleanup.push(() => handle.terminate("End of isolated chat test"));
  await handle.signal("userMessage", { clientMessageId: randomUUID(), text });
  for (let i = 0; i < 650; i++) {
    if (failure) throw failure;
    if (created) return created;
    const req = chat.published.find((e) => e.type === "approval.request");
    if (req && !approved) {
      assert.equal(req.tool, "create_task");
      assert.deepEqual(
        chat.toolCalls.map((t) => t.tool),
        ["list_task_sources"],
      );
      const plan = compileTask(req.args, ctx, grant, bindings, Date.now());
      assert.deepEqual(plan.source, { name: source, object: order });
      assert.deepEqual(plan.action, { kind: "transfer", destination: "sap" });
      assert.deepEqual(plan.trigger, { kind: "event", fallbackMinutes: 15 });
      assert.equal(plan.context, "none");
      assert.equal(plan.finish, "first");
      assert.equal(plan.mode, "code");
      assert.ok(!plan.filter || plan.filter.op === "present");
      approved = req.args;
      const ack = await handle.executeUpdate("decideApproval", {
        args: [{ requestId: req.requestId, decisionId: randomUUID(), decision: "approve", userId: owner }],
      });
      assert.equal(ack.outcome, "approved");
      console.log("Chat approval verified", { order, tokens, mode: plan.mode, model: model.id });
    }
    await delay(100);
  }
  throw Error("Chat task approval timeout");
}
async function setupTables() {
  await db.query(`
    CREATE TEMP TABLE shipments (id text PRIMARY KEY, tracking text);
    CREATE TEMP TABLE sap_demo (id text PRIMARY KEY, tracking text, operation text UNIQUE, writes int NOT NULL DEFAULT 0);
    CREATE FUNCTION pg_temp.enqueue_shipment() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO mb_tasks.outbox(tenant,source,object_key) VALUES (TG_ARGV[0],TG_ARGV[1],NEW.id);
      RETURN NULL;
    END $$;
    CREATE TRIGGER shipment_changed AFTER UPDATE OF tracking ON shipments
      FOR EACH ROW WHEN (OLD.tracking IS DISTINCT FROM NEW.tracking)
      EXECUTE FUNCTION pg_temp.enqueue_shipment('acme','demo_shipments');
  `);
  await db.query("INSERT INTO pg_temp.shipments(id) VALUES ($1)", [order]);
  await db.query("INSERT INTO pg_temp.sap_demo(id) VALUES ($1)", [order]);
}
const target = async () => (await db.query("SELECT tracking, writes FROM pg_temp.sap_demo WHERE id=$1", [order])).rows[0];
async function mcp() {
  const secret = randomUUID();
  const result = (tracking) => ({ content: [], structuredContent: { tracking } });
  const id = z.literal(order);
  const server = await startTestMcpServer(secret, (s) => {
    s.registerTool("lookup", { inputSchema: { id } }, async () =>
      result((await db.query("SELECT tracking FROM pg_temp.shipments WHERE id=$1", [order])).rows[0].tracking),
    );
    s.registerTool("get", { inputSchema: { id } }, async () => result((await target()).tracking));
    s.registerTool(
      "fill",
      { inputSchema: { id, value: z.string(), ifEmpty: z.literal(true), idempotencyKey: z.string().regex(/^[a-f0-9]{64}$/) } },
      async ({ value, idempotencyKey }) => {
        await db.query(
          `UPDATE pg_temp.sap_demo SET tracking=$2, operation=$3, writes=writes+1
        WHERE id=$1 AND tracking IS NULL AND operation IS NULL`,
          [order, value, idempotencyKey],
        );
        return result((await target()).tracking);
      },
    );
  });
  cleanup.push(() => server.close());
  const handlers = ["mcp:demo-erp", "mcp:demo-sap"].map((connectionId) =>
    mcpTool({
      connectionId,
      connections: async (id) => ({
        id,
        status: "open",
        url: server.url,
        transport: "streamable-http",
        auth: { mode: "service_account", secretRef: "demo" },
      }),
      secrets: { read: async () => secret },
    }),
  );
  cleanup.push(() => Promise.all(handlers.map((h) => h.close())));
  return createToolActivities({ permissions, handlers, blobs: {} }).executeTool;
}

async function run() {
  await db.connect();
  cleanup.push(() => db.end());
  await setupTables();
  const connection = await Connection.connect({ address });
  cleanup.push(() => connection.close());
  const client = new Client({ namespace, connection });
  const native = await NativeConnection.connect({ address });
  cleanup.push(() => native.close());
  const notices = [];
  const deps = {
    client,
    queue,
    bindings,
    registry,
    permissions,
    execute: await mcp(),
    specs: { getForStart: async () => ({ capabilities: { canCreateWatch: true } }) },
    notify: async (n) => {
      notices.push(n.notificationId);
    },
  };
  async function start(taskQueue, options) {
    const worker = await Worker.create({ namespace, taskQueue, connection: native, ...options });
    const running = worker.run();
    cleanup.push(async () => {
      worker.shutdown();
      await running;
    });
  }
  const workflow = (file) => fileURLToPath(new URL("../../workflows/src/" + file, import.meta.url));
  await start(queue + "-recurring", { activities: recurringActivities(deps) });
  await start(queue, { workflowsPath: workflow("testing/transfer-stand.ts") });
  const get = (name) => recurringTools(deps).find((t) => t.name === name);
  const { taskId: id } = await createFromChat(client, get);
  const handle = client.workflow.getHandle(id);
  let finished = false;
  cleanup.push(async () => {
    if (!finished) {
      const r = await handle.query("taskReport");
      await handle.signal("taskControl", "cancel", r.revision);
      await handle.result();
    }
  });
  const wait = async (fn) => {
    for (let n = 0; n < 140; n++) {
      const r = (await ownerApi()).find((t) => t.id === id);
      if (r?.status === "failed") throw Error("Task failed: " + r.fault);
      if (r && fn(r)) return r;
      await delay(500);
    }
    throw Error("Timeout waiting for registry " + id);
  };
  const change = async (value) => db.query("UPDATE pg_temp.shipments SET tracking=$2 WHERE id=$1", [order, value]);
  await wait((r) => r.status === "waiting" && r.skipped === 1);
  console.log("waiting for ERP event", id);
  const started = Date.now();
  await change("DEMO-01");
  const first = await wait((r) => r.status === "waiting_approval");
  assert.deepEqual(first.approval, { value: "DEMO-01", destination: "sap" });
  assert.deepEqual(await target(), { tracking: null, writes: 0 });
  const admin = (await api("api/v1/admin/tasks?owner=" + user.id, token)).find((t) => t.id === id);
  assert.equal(admin.status, "waiting_approval");
  for (const field of ["source", "title", "approval"]) assert.equal(admin[field], undefined);
  console.log("owner sees value, admin sees metadata", { eventMs: Date.now() - started });
  const approve = (revision) => ({ id, command: "approve", revision });
  await api("api/v1/admin/tasks/control", token, approve(first.revision), 403);
  await change("DEMO-02");
  await ownerApi(approve(first.revision));
  const second = await wait((r) => r.status === "waiting_approval" && r.revision > first.revision);
  assert.deepEqual(second.approval, { value: "DEMO-02", destination: "sap" });
  assert.deepEqual(await target(), { tracking: null, writes: 0 });
  await ownerApi(approve(first.revision), 409);
  await ownerApi(approve(second.revision));
  const final = await wait((r) => r.status === "completed");
  await handle.result();
  finished = true;
  assert.deepEqual(await target(), { tracking: "DEMO-02", writes: 1 });
  assert.equal(final.calls, 0);
  assert.equal(final.tokens, 0);
  assert.equal(final.matches, 1);
  assert.equal(final.checks, 4);
  assert.equal(new Set(notices).size, 3);
  console.log("confirmed isolated write", {
    status: final.status,
    checks: final.checks,
    calls: final.calls,
    tokens: final.tokens,
    writes: 1,
  });
}
try {
  await run();
} finally {
  for (const dispose of cleanup.reverse()) {
    try {
      await dispose();
    } catch {
      console.error("Stand test cleanup failed");
      process.exitCode = 1;
    }
  }
}

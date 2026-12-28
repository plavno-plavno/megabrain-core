// Live, opt-in evaluation on a stand. The isolated worker only calls the model.
// Model-selected actions are inspected locally. Even a malformed response cannot dispatch a tool.
import { randomUUID } from "node:crypto";
import { fileURLToPath, URL } from "node:url";
import process from "node:process";
import console from "node:console";
import { Client, Connection } from "@temporalio/client";
import { Worker, NativeConnection, Runtime, DefaultLogger } from "@temporalio/worker";
import {
  Bindings,
  compileTask,
  recurringActivities,
  recurringTools,
  SYSTEM_DESCRIPTORS,
  taskGuidance,
  prepareTaskPlanning,
  resolveTaskTimes,
} from "@megabrain/activities";
import { cases, decisions, fixtures, now, records } from "./recurring-cases.mjs";
const { MB_TENANT: namespace, EVAL_PROVIDER: provider, EVAL_MODEL: id, TEMPORAL_ADDRESS: address = "127.0.0.1:7233" } = process.env;
if (!namespace || !provider || !id) throw Error("Set MB_TENANT, EVAL_PROVIDER and EVAL_MODEL for the stand");
const selected = process.argv.slice(2);
const suite = [...cases, ...decisions];
const queue = suite.filter((x) => !selected.length || selected.includes(x.id));
if (!queue.length || selected.some((id) => !suite.find((t) => t.id === id))) throw Error("Unknown case");
const bindings = Bindings.parse(fixtures);
Runtime.install({ logger: new DefaultLogger("ERROR") });
const connection = await NativeConnection.connect({ address });
const client = new Client({ namespace, connection: await Connection.connect({ address }) });
const taskQueue = "recurring-eval-" + randomUUID();
const worker = await Worker.create({
  namespace,
  connection,
  taskQueue,
  workflowsPath: fileURLToPath(new URL("../../workflows/src/testing/recurring-eval.ts", import.meta.url)),
});
const running = worker.run();
async function call(request) {
  return client.workflow.execute("evaluateTaskRequest", {
    taskQueue,
    workflowId: taskQueue + "-" + randomUUID(),
    args: [request],
    workflowExecutionTimeout: "110s",
  });
}
function compare(target, expected) {
  return Object.entries(expected)
    .filter(([key, want]) => {
      const got = key.split(".").reduce((p, k) => p?.[k], target);
      return (key === "trigger.at" ? Date.parse(got) : got) !== want;
    })
    .map(([key]) => key);
}
async function decide({ id: caseId, value, notify }) {
  const grant = { claims: { agent: { version: 1 }, limits: { maxTokens: 5000 } }, tool: () => ({ risk: "read", approval: "never" }) };
  const ctx = { agentId: "harness", userId: "user:1", tenant: "demo", idempotencyKey: caseId };
  const plan = compileTask(
    {
      title: "Статус доставки",
      context: "none",
      source: { name: "notes", object: "442" },
      trigger: { kind: "interval", everyMinutes: 30 },
      finish: "repeat",
      action: {
        kind: "analyze",
        instruction: "Уведомляй только если сейчас есть риск опоздания поставки. Если товар уже доставлен вовремя, молчи.",
        maxCalls: 2,
      },
      expiresAt: new Date(Date.now() + 86400000).toISOString(),
    },
    ctx,
    grant,
    bindings,
    Date.now(),
  );
  const meta = { id: caseId, calls: 0, input: 0, output: 0, cached: 0 };
  const { checkTask } = recurringActivities({
    specs: { getForStart: async () => ({ capabilities: { canCreateWatch: true }, model: { provider, id } }) },
    bindings,
    permissions: { authorize: async () => grant },
    execute: async () => ({ ok: true, output: { comment: value } }),
    cortex: { reportUsage: async () => ({ exhausted: false }) },
    model: {
      call: async (req) => {
        meta.calls++;
        const reply = await call(req);
        meta.input += reply.usage.inputTokens;
        meta.output += reply.usage.outputTokens;
        meta.cached += reply.usage.cachedInputTokens ?? 0;
        return reply;
      },
    },
  });
  const first = await checkTask({ plan, check: 1, calls: 0 });
  const errors = [];
  if (first.fault) errors.push(first.fault);
  else {
    if (Boolean(first.message) !== notify) errors.push("decision");
    const repeat = await checkTask({ plan, check: 2, calls: 1, previous: first.hash });
    if (!repeat.skipped || meta.calls !== 1) errors.push("repeat");
  }
  return { ...meta, ok: errors.length === 0, errors, detail: first.message };
}
async function run({ text, id: caseId, shared, expect }) {
  const ctx = {
    agentId: "harness",
    userId: "user:1",
    tenant: "demo",
    runId: "eval",
    idempotencyKey: caseId,
    ...(shared ? { spaceId: "demo", threadId: "delivery" } : { conversationId: "personal" }),
  };
  const grant = {
    claims: { agent: { version: 1 }, space_id: shared ? "shared:demo" : undefined },
    allows: () => true,
    tool: (key) => (key.endsWith("fill") ? { risk: "write", approval: "always" } : { risk: "read", approval: "never" }),
  };
  const list = recurringTools({ bindings, permissions: { get: async () => grant } }).find((t) => t.name === "list_task_sources");
  const info = await list.execute(list.name, {}, ctx);
  info.now = new Date(now).toISOString();
  const messages = [{ role: "user", content: text }];
  const tools = ["create_task", "list_task_sources", ...(shared ? [] : ["control_task", "list_tasks", "create_watch"])].map((key) => ({
    key,
    ...SYSTEM_DESCRIPTORS[key],
  }));
  const meta = { id: caseId, calls: 0, input: 0, output: 0, cached: 0, steps: [] };
  const done = (errors, detail) => ({ ...meta, ok: errors.length === 0, errors, detail });
  try {
    for (let i = 0; i < 3; i++) {
      const req = {
        model: { provider, id },
        messages,
        tools,
        system: "Ты помощник сотрудника. Отвечай на языке пользователя." + taskGuidance(shared),
        maxOutputTokens: 700,
      };
      const answer = resolveTaskTimes(await call(prepareTaskPlanning(req, now)), now, req);
      const { toolCalls, text, usage } = answer;
      meta.calls++;
      meta.input += usage.inputTokens;
      meta.output += usage.outputTokens;
      meta.cached += usage.cachedInputTokens ?? 0;
      meta.steps.push(...toolCalls.map((t) => t.tool));
      if (!toolCalls.length) return done(expect.ask?.test(text) ? [] : ["reply"], text.slice(0, 300));
      if (toolCalls.length !== 1) return done(["parallel"], toolCalls);
      const [c] = toolCalls;
      if (!tools.some((t) => t.key === c.tool)) return done(["unknown-tool"], c.tool);
      if (c.tool === "create_task") {
        let plan;
        try {
          plan = compileTask(c.input, ctx, grant, bindings, now);
        } catch (e) {
          return done(["invalid", e.message], c.input);
        }
        const errors = compare(plan, expect);
        if (plan.trigger.kind === "daily") {
          const days = caseId === "daily" ? 14 : 7;
          if (Date.parse(plan.expiresAt) !== now + days * 86400000) errors.push("duration");
          if (plan.action.kind === "analyze" && plan.action.maxCalls !== days) errors.push("daily budget");
        }
        if ((expect["source.name"] || expect["action.destination"]) && !meta.steps.includes("list_task_sources"))
          errors.push("missing discovery");
        if (caseId === "tracking" && !plan.action.message?.includes("{value}")) errors.push("missing value");
        return done(errors, c.input);
      }
      if (c.tool === expect.tool) return done(compare({ ...c.input, tool: c.tool }, expect), c.input);
      if (!["list_tasks", "list_task_sources"].includes(c.tool)) return done(["unexpected-tool"], c.tool);
      messages.push(
        { role: "assistant", content: text, toolCalls },
        { role: "tool", tool: c.tool, toolCallId: c.id, output: c.tool === "list_tasks" ? records : info },
      );
    }
    return done(["loop"]);
  } catch (e) {
    return done(["provider"], e.cause?.cause?.message?.slice(0, 180) ?? e.message);
  }
}
const results = [];
try {
  async function next() {
    while (queue.length) {
      const entry = queue.shift();
      const result = await ("notify" in entry ? decide(entry) : run(entry));
      results.push(result);
      console.log(JSON.stringify(result));
      if (results.filter((r) => r.errors.includes("provider")).length >= 2) queue.length = 0;
    }
  }
  await Promise.all([next(), next()]);
  const sum = (k) => results.reduce((n, r) => n + r[k], 0);
  const stats = {
    model: id,
    total: results.length,
    passed: results.filter((r) => r.ok).length,
    calls: sum("calls"),
    input: sum("input"),
    output: sum("output"),
    cached: sum("cached"),
  };
  console.log(JSON.stringify(stats));
  if (stats.passed !== stats.total) process.exitCode = 1;
} finally {
  worker.shutdown();
  await running;
  await connection.close();
  await client.connection.close();
}

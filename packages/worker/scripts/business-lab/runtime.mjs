// Isolated stand actor. It never receives an employee token, personal context,
// normal agent tool queues, production destinations or user notification channels.
import { randomUUID } from "node:crypto";
import { fileURLToPath, URL } from "node:url";
import { Client, Connection } from "@temporalio/client";
import { Worker, NativeConnection, Runtime, DefaultLogger } from "@temporalio/worker";
import { z } from "zod";
import {
  Bindings,
  compileTask,
  recurringActivities,
  recurringTools,
  createToolActivities,
  mcpTool,
  prepareTaskPlanning,
  resolveTaskTimes,
  taskGuidance,
  SYSTEM_DESCRIPTORS,
} from "@megabrain/activities";
import { startTaskEvents } from "../../dist/task-events.js";
import { sources, scenarios } from "./cases.mjs";

class LabError extends Error {}
const terminal = ["completed", "cancelled", "expired"];
const id = z.enum(scenarios.map((s) => s.id));
const command = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("plan"), id, text: z.string().trim().min(12).max(600) }),
  z.strictObject({ action: z.literal("start"), id, token: z.string().uuid() }),
  z.strictObject({
    action: z.literal("control"),
    id,
    task: z.string().regex(/^task\/lab\/[a-f0-9]{32}$/),
    revision: z.number().int().positive(),
    command: z.enum(["cancel", "restart", "approve", "pause", "resume"]),
  }),
]);
const safeState =
  "SELECT DISTINCT ON (order_id) id,order_id,args,report,result,planning_tokens,active FROM mb_lab.runs ORDER BY order_id,created_at DESC";
export async function startLab(db, host, model) {
  const queue = "mb-business-lab-v1";
  const namespace = "acme";
  Runtime.install({ logger: new DefaultLogger("ERROR"), shutdownSignals: [] });
  const address = "127.0.0.1:7233";
  const native = await NativeConnection.connect({ address });
  const connection = await Connection.connect({ address });
  const client = new Client({ namespace, connection });
  const bindings = Bindings.parse(sources);
  const grant = {
    claims: { agent: { version: 1 }, limits: { maxTokens: 1200 } },
    allows(key) {
      return Boolean(this.tool(key));
    },
    tool(key) {
      if (key === "mcp:task-lab/fill_ledger") return { risk: "write", approval: "always" };
      if (Object.values(bindings).some((b) => b.read === key || b.target?.read === key)) return { risk: "read", approval: "never" };
    },
  };
  const permissions = { get: async () => grant, authorize: async () => grant, refresh: async () => grant };
  const handler = mcpTool({
    connectionId: "mcp:task-lab",
    connections: async () => ({
      id: "mcp:task-lab",
      status: "open",
      url: "http://" + host + "/mcp",
      transport: "streamable-http",
      auth: { mode: "none" },
    }),
    secrets: {
      read: async () => {
        throw Error("No service secrets in the simulator");
      },
    },
  });
  const { executeTool } = createToolActivities({ handlers: [handler], permissions, blobs: {} });
  const call = (request) =>
    client.workflow.execute("evaluateTaskRequest", {
      taskQueue: queue,
      workflowId: "lab-plan-" + randomUUID(),
      args: [request],
      workflowExecutionTimeout: "110s",
    });
  const deps = {
    client,
    queue,
    bindings,
    permissions,
    execute: executeTool,
    specs: { getForStart: async () => ({ capabilities: { canCreateWatch: true }, model }) },
    model: { call },
    cortex: { reportUsage: async () => ({ exhausted: false }) },
    registry: async (path, r) => {
      if (path === "list")
        return (await db.query("SELECT report FROM mb_lab.runs WHERE active AND report IS NOT NULL")).rows.map((r) => r.report);
      if (path !== "report") throw Error("Unknown operation");
      await db.query("UPDATE mb_lab.runs SET report=$2,active=$3 WHERE id=$1 AND COALESCE((report->>'revision')::int,0)<$4", [
        r.id,
        r,
        !terminal.includes(r.status),
        r.revision,
      ]);
    },
    notify: async (n) => {
      if (!n.notificationId.includes("#attention-"))
        await db.query("UPDATE mb_lab.runs SET result=$2 WHERE id=$1", [n.notificationId.split("#")[0], n.body]);
    },
  };
  const get = (key) => recurringTools(deps).find((t) => t.name === key);
  const activities = recurringActivities(deps);
  const check = activities.checkTask;
  activities.checkTask = async (input) => {
    const p = input.plan;
    if (p.tenant !== "lab" || p.context !== "none" || !p.source || !id.safeParse(p.source.object).success) return { fault: "access" };
    const {
      rows: [row],
    } = await db.query("SELECT args FROM mb_lab.runs WHERE id=$1 AND active AND order_id=$2", [p.id, p.source.object]);
    if (!row) return { fault: "access" };
    return check(input);
  };
  const workers = await Promise.all([
    Worker.create({
      connection: native,
      namespace,
      taskQueue: queue,
      workflowsPath: fileURLToPath(new URL("../../../workflows/src/testing/transfer-stand.ts", import.meta.url)),
    }),
    Worker.create({ connection: native, namespace, taskQueue: queue + "-recurring", activities }),
  ]);
  const running = Promise.all(workers.map((w) => w.run()));
  const events = await startTaskEvents(
    ["127.0.0.1:19092"],
    namespace,
    async (event) => {
      if (!Object.hasOwn(sources, event.name) || !id.safeParse(event.object).success) return;
      const result = await db.query(
        "SELECT id FROM mb_lab.runs WHERE active AND order_id=$1 AND args#>>'{source,name}'=$2 AND args#>>'{trigger,kind}'='event'",
        [event.object, event.name],
      );
      for (const { id } of result.rows) {
        try {
          await client.workflow.getHandle(id).signal("taskEvent", event.eventId);
        } catch (e) {
          if (e.name !== "WorkflowNotFoundError") throw e;
        }
      }
    },
    "mb-business-lab",
  );
  const drafts = new Map();
  let busy = false;
  async function prepare({ text, id }) {
    if (!text.includes(id)) throw new LabError("Укажите в тексте выбранный заказ " + id + ".");
    const token = randomUUID();
    const ctx = { userId: "lab", tenant: "lab", agentId: "task-lab", idempotencyKey: token, runId: queue };
    const tools = ["list_task_sources", "create_task"].map((key) => ({ key, ...SYSTEM_DESCRIPTORS[key] }));
    const messages = [{ role: "user", content: text }];
    let tokens = 0;
    for (let i = 0; i < 2; i++) {
      const now = Date.now();
      const request = prepareTaskPlanning({ messages, tools, model, system: taskGuidance(false), maxOutputTokens: 600 }, now);
      const result = resolveTaskTimes(await call(request), now, request);
      tokens += result.usage.totalTokens;
      const [c] = result.toolCalls;
      if (result.toolCalls.length !== 1) throw new LabError("Нет однозначного плана. Уточните заказ, условие и частоту.");
      if (!i && c.tool === "list_task_sources") {
        messages.push(
          { role: "assistant", content: result.text, toolCalls: [c] },
          { role: "tool", tool: c.tool, toolCallId: c.id, output: await get(c.tool).execute(c.tool, {}, ctx) },
        );
        continue;
      }
      if (i === 1 && c.tool === "create_task") {
        const args = c.input;
        const plan = compileTask(args, ctx, grant, bindings, now);
        if (plan.source?.object !== id || plan.context !== "none" || !["interval", "event"].includes(plan.trigger.kind))
          throw new LabError("Стенд поддерживает события и опрос только выбранного заказа без чтения переписки.");
        if (plan.action.kind === "analyze" && plan.action.maxCalls > 5) throw new LabError("Для демо укажите лимит до 5 вызовов модели.");
        const draft = { token, args, ctx, tokens, plan, until: Date.now() + 300000 };
        drafts.set(id, draft);
        return { args, mode: plan.mode, tokens, token };
      }
      throw new LabError("Модель не проверила источник. Уточните данные и пересоберите план.");
    }
  }
  async function act(cmd) {
    if (cmd.action === "plan") {
      if (busy) throw new LabError("Уже составляется план. Попробуйте позднее.");
      busy = true;
      try {
        return await prepare(cmd);
      } finally {
        busy = false;
      }
    }
    if (cmd.action === "start") {
      const draft = drafts.get(cmd.id);
      if (!draft || draft.token !== cmd.token || draft.until < Date.now()) throw new LabError("Срок плана истёк. Составьте его заново.");
      drafts.delete(cmd.id);
      const { plan, args, ctx, tokens } = draft;
      const inserted = await db.query(
        "INSERT INTO mb_lab.runs (id,order_id,args,planning_tokens) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING",
        [plan.id, cmd.id, args, tokens],
      );
      if (!inserted.rowCount) throw new LabError("На заказ уже запущено поручение.");
      try {
        return await get("create_task").execute("create_task", args, ctx);
      } catch (e) {
        const found = await client.workflow
          .getHandle(plan.id)
          .describe()
          .catch((err) => {
            if (err.name !== "WorkflowNotFoundError") throw err;
          });
        if (!found) await db.query("UPDATE mb_lab.runs SET active=false WHERE id=$1 AND report IS NULL", [plan.id]);
        throw e;
      }
    }
    const {
      rows: [r],
    } = await db.query("SELECT report FROM mb_lab.runs WHERE active AND order_id=$1 AND id=$2", [cmd.id, cmd.task]);
    const allowed = { approve: "waiting_approval", restart: "failed", pause: "waiting", resume: "paused" };
    if (!r?.report || r.report.revision !== cmd.revision || (cmd.command !== "cancel" && allowed[cmd.command] !== r.report.status))
      throw new LabError("Поручение изменилось. Проверьте состояние.");
    await client.workflow.getHandle(cmd.task).signal("taskControl", cmd.command, cmd.revision);
    return { ok: true };
  }
  return {
    state: async () => (await db.query(safeState)).rows,
    async run(body) {
      try {
        return await act(command.parse(body));
      } catch (e) {
        return {
          error: e instanceof LabError ? e.message : "Не удалось выполнить запрос. Проверьте параметры, модель и доступность Temporal.",
        };
      }
    },
    async close() {
      await events.close();
      for (const w of workers) if (w.getState() === "RUNNING") w.shutdown();
      await running;
      await handler.close();
      await connection.close();
      await native.close();
    },
  };
}

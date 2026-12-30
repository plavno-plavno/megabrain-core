import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { callTools, createAgentTestEnv, lastUserText, reply, runInput, tool, type AgentTestEnv } from "../testing/agent-env.js";
import { cancelSignal, decideApprovalUpdate, taskResultSignal, userMessageSignal } from "./messages.js";
import { ONCE_SESSION_IDLE_MS, onceSessionExpired, planApproval } from "./policy.js";
import { summarizeToolCall } from "./agent-workflow.js";

// Task 14.9: agent loop, cancellation, time limits, and farm outcome scenarios.
async function until(fn: () => boolean, ms = 20_000): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (fn()) return;
    if (Date.now() > deadline) throw new Error("until timeout");
    await new Promise((r) => setTimeout(r, 50));
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("agent-workflow: Очередь сообщений", () => {
  let t: AgentTestEnv;
  let release = false;
  beforeAll(async () => {
    t = await createAgentTestEnv({
      tools: [tool("mcp:erp/stock.get")],
      model: (req) => {
        const last = req.messages.at(-1);
        if (last?.role === "user" && lastUserText(req.messages) === "первое") return callTools([{ id: "c1", tool: "mcp:erp/stock.get" }]);
        if (last?.role === "user") return reply(`ответ на «${lastUserText(req.messages)}»`);
        return reply("остаток 5");
      },
      executeTool: async () => {
        while (!release) await sleep(50);
        return { ok: true, output: { qty: 5 } };
      },
    });
  }, 120_000);
  afterAll(async () => t?.teardown());

  it("agent-workflow: Сообщение во время хода и client-gateway: Индикация инструмента — второе сообщение ждёт в очереди и обрабатывается следующим ходом", async () => {
    const h = await t.env.client.workflow.start("agentWorkflow", { taskQueue: t.taskQueue, workflowId: `queue-${Date.now()}`, args: [runInput({ kind: "harness", task: undefined })] });
    try {
      await h.signal(userMessageSignal, { clientMessageId: "m1", text: "первое" });
      await until(() => t.toolCalls.length === 1);
      await h.signal(userMessageSignal, { clientMessageId: "m2", text: "второе" });
      await sleep(500);
      // While a turn is in progress, the second message has not been passed to the model.
      expect(t.modelCalls.every((c) => lastUserText(c.request.messages) === "первое")).toBe(true);
      release = true;
      await until(() => t.published.filter((e) => e.type === "assistant.message").length >= 2);
      const texts = t.published.filter((e) => e.type === "assistant.message").map((e) => (e as { text: string }).text);
      expect(texts).toEqual(["остаток 5", "ответ на «второе»"]);
      // Progress events: tool.started before execution, tool.finished after, both before the response.
      const types = t.published.map((e) => e.type);
      expect(types.indexOf("tool.started")).toBeGreaterThanOrEqual(0);
      expect(types.indexOf("tool.started")).toBeLessThan(types.indexOf("tool.finished"));
      expect(types.indexOf("tool.finished")).toBeLessThan(types.indexOf("assistant.message"));
    } finally {
      await h.terminate().catch(() => undefined);
    }
  }, 120_000);
});

describe("agent-workflow: Отмена запуска", () => {
  let t: AgentTestEnv;
  let release = false;
  beforeAll(async () => {
    t = await createAgentTestEnv({
      tools: [tool("mcp:erp/stock.get"), tool("mcp:erp/po.create", { approval: "always", risk: "irreversible" })],
      model: (req) => {
        if (req.messages.at(-1)?.role !== "user") return reply("готово");
        return lastUserText(req.messages).includes("заказ")
          ? callTools([{ id: "p1", tool: "mcp:erp/po.create" }])
          : callTools([{ id: "s1", tool: "mcp:erp/stock.get" }]);
      },
      executeTool: async () => {
        while (!release) await sleep(50);
        return { ok: true, output: { ok: true } };
      },
    });
  }, 120_000);
  afterAll(async () => t?.teardown());

  it("agent-workflow: Отмена во время вызова инструмента — новые шаги не начинаются, запуск отменён", async () => {
    const h = await t.env.client.workflow.start("agentWorkflow", { taskQueue: t.taskQueue, workflowId: `cancel-tool-${Date.now()}`, args: [runInput({ kind: "farm", task: "проверь остаток" })] });
    await until(() => t.toolCalls.length === 1);
    const modelCallsBefore = t.modelCalls.length;
    await h.signal(cancelSignal, { reason: "отменено пользователем" });
    const result = await h.result();
    release = true;
    expect(result.status).toBe("cancelled");
    await sleep(300);
    expect(t.modelCalls.length).toBe(modelCallsBefore);
  }, 120_000);

  it("agent-workflow: Отмена во время ожидания согласования и client-gateway: Запуск отменён — запрос снимается с исходом withdrawn", async () => {
    const h = await t.env.client.workflow.start("agentWorkflow", { taskQueue: t.taskQueue, workflowId: `cancel-approval-${Date.now()}`, args: [runInput({ kind: "farm", task: "создай заказ" })] });
    await until(() => t.published.some((e) => e.type === "approval.request" && (e as { tool: string }).tool === "mcp:erp/po.create"));
    const req = t.published.find((e) => e.type === "approval.request" && (e as { tool: string }).tool === "mcp:erp/po.create") as { requestId: string };
    await h.signal(cancelSignal, { reason: "отменено пользователем" });
    const result = await h.result();
    expect(result.status).toBe("cancelled");
    expect(t.published.some((e) => e.type === "approval.resolved" && (e as { requestId: string; outcome: string }).requestId === req.requestId && (e as { outcome: string }).outcome === "withdrawn")).toBe(true);
    expect(t.toolCalls.some((c) => c.tool === "mcp:erp/po.create")).toBe(false);
  }, 120_000);
});

describe("agent-workflow: Лимит времени", () => {
  let t: AgentTestEnv;
  beforeAll(async () => {
    t = await createAgentTestEnv({
      setup: { limits: { maxSteps: 10, maxTokens: 100_000, timeoutMs: 300 } },
      tools: [tool("mcp:erp/stock.get")],
      model: (req) => (req.messages.at(-1)?.role === "user" && lastUserText(req.messages) === "ещё" ? reply("ок") : callTools([{ id: `s${req.messages.length}`, tool: "mcp:erp/stock.get" }])),
      executeTool: async () => {
        await sleep(500);
        return { ok: true, output: { qty: 5 } };
      },
    });
  }, 120_000);
  afterAll(async () => t?.teardown());

  it("agent-workflow: Истёк timeout — запуск фермы завершается со статусом timed_out", async () => {
    const result = await t.env.client.workflow.execute("agentWorkflow", { taskQueue: t.taskQueue, workflowId: `timeout-farm-${Date.now()}`, args: [runInput({ kind: "farm" })] });
    expect(result.status).toBe("timed_out");
  }, 120_000);

  it("harness: Ход превысил timeout — ход завершается сообщением об истечении времени, harness остаётся доступен", async () => {
    const h = await t.env.client.workflow.start("agentWorkflow", { taskQueue: t.taskQueue, workflowId: `timeout-harness-${Date.now()}`, args: [runInput({ kind: "harness", task: undefined })] });
    try {
      await h.signal(userMessageSignal, { clientMessageId: "m1", text: "долго" });
      await until(() => t.published.some((e) => e.type === "assistant.message" && (e as { text: string }).text.includes("слишком много времени")));
      await h.signal(userMessageSignal, { clientMessageId: "m2", text: "ещё" });
      await until(() => t.published.some((e) => e.type === "assistant.message" && (e as { text: string }).text === "ок"));
      expect((await h.describe()).status.name).toBe("RUNNING");
    } finally {
      await h.terminate().catch(() => undefined);
    }
  }, 120_000);
});

describe("harness: Результат фермы возвращается в harness", () => {
  let t: AgentTestEnv;
  beforeAll(async () => {
    t = await createAgentTestEnv({ model: () => reply("ок") });
  }, 120_000);
  afterAll(async () => t?.teardown());

  it("harness: Успешное завершение и Запуск завершился ошибкой — итог в диалоге и уведомление владельцу", async () => {
    const h = await t.env.client.workflow.start("agentWorkflow", { taskQueue: t.taskQueue, workflowId: `results-${Date.now()}`, args: [runInput({ kind: "harness", task: undefined })] });
    try {
      await h.signal(taskResultSignal, { taskId: "run/acme/ok", agentId: "supplier-monitor", title: "Обзор поставщиков", status: "completed", text: "Сводка: artifacts/supplier-monitor/run/summary.md" });
      await h.signal(taskResultSignal, { taskId: "run/acme/bad", agentId: "supplier-monitor", title: "Сверка", status: "failed", text: "ERP недоступна" });
      await until(() => t.published.filter((e) => e.type === "assistant.message").length >= 2 && t.notifications.length >= 2);
      const texts = t.published.filter((e) => e.type === "assistant.message").map((e) => (e as { text: string }).text);
      expect(texts.some((x) => x.includes("Обзор поставщиков") && x.includes("завершена") && x.includes("artifacts/supplier-monitor/run/summary.md"))).toBe(true);
      expect(texts.some((x) => x.includes("Сверка") && x.includes("с ошибкой") && x.includes("ERP недоступна"))).toBe(true);
      expect(t.notifications.map((n) => n.notificationId).sort()).toEqual(["run/acme/bad#done", "run/acme/ok#done"]);
    } finally {
      await h.terminate().catch(() => undefined);
    }
  }, 120_000);
});

describe("agent-workflow: Сессия once", () => {
  it("agent-workflow: Сессия harness'а истекла — после простоя дольше срока сессии одобрение once снова требует запроса", () => {
    const now = 100 * ONCE_SESSION_IDLE_MS;
    expect(onceSessionExpired("harness", now - ONCE_SESSION_IDLE_MS - 1, now)).toBe(true);
    expect(onceSessionExpired("harness", now - 1_000, now)).toBe(false);
    expect(onceSessionExpired("farm", 0, now)).toBe(false);
    // Workflow clears remembered approvals — the same tool prompts again.
    const t = tool("mcp:erp/po.create", { approval: "once", risk: "write" });
    const ctx = { onceApproved: new Set<string>(), localReadInTurn: false, othersJoinedTurn: false };
    expect(planApproval(t, { ...ctx, onceApproved: new Set(["mcp:erp/po.create"]) })).toEqual({ kind: "run" });
    expect(planApproval(t, ctx)).toEqual({ kind: "ask", scope: "session", reason: "policy" });
  });
});

describe("agent-events: Расход для квот", () => {
  let t: AgentTestEnv;
  beforeAll(async () => {
    t = await createAgentTestEnv({
      tools: [tool("mcp:erp/stock.get")],
      model: (req) => (req.messages.at(-1)?.role === "user" ? callTools([{ id: "s1", tool: "mcp:erp/stock.get" }], 30) : reply("готово", 12)),
    });
  }, 120_000);
  afterAll(async () => t?.teardown());

  it("agent-events: Завершение запуска и Запуск агента — события старта и завершения, суммарный расход токенов запуска", async () => {
    const input = runInput({ kind: "farm" });
    const result = await t.env.client.workflow.execute("agentWorkflow", { taskQueue: t.taskQueue, workflowId: `events-${Date.now()}`, args: [input] });
    expect(result.status).toBe("completed");
    const mine = t.agentEvents.filter((e) => "runId" in e && e.runId === input.runId);
    expect(mine.map((e) => e.type)).toEqual(expect.arrayContaining(["run.started", "tool.called", "turn.completed", "run.completed"]));
    const done = mine.find((e) => e.type === "run.completed");
    expect(done).toMatchObject({ status: "completed", usage: { totalTokens: 42 } });
    // Identifiers are unique.
    expect(new Set(mine.map((e) => e.id)).size).toBe(mine.length);
  }, 120_000);
});

describe("watches: Создание с подтверждением", () => {
  let t: AgentTestEnv;
  beforeAll(async () => {
    t = await createAgentTestEnv({
      // create_watch in the harness uses the always policy (createRunActivities): watch parameters are confirmed by the user.
      tools: [tool("create_watch", { approval: "always", risk: "write", source: "system" })],
      model: (req) =>
        req.messages.at(-1)?.role === "user"
          ? callTools([{ id: "w1", tool: "create_watch", input: { url: "https://shop.example.com", condition: "скидка", interval: "1h", until: "2026-12-31" } }])
          : reply("Хорошо, не создаю."),
    });
  }, 120_000);
  afterAll(async () => t?.teardown());

  it("watches: Не подтверждено — пользователь отклонил параметры, наблюдение не стартует", async () => {
    const h = await t.env.client.workflow.start("agentWorkflow", { taskQueue: t.taskQueue, workflowId: `watch-reject-${Date.now()}`, args: [runInput({ kind: "harness", task: undefined })] });
    try {
      await h.signal(userMessageSignal, { clientMessageId: "m1", text: "следи за скидкой" });
      await until(() => t.published.some((e) => e.type === "approval.request"));
      const req = t.published.find((e) => e.type === "approval.request") as { requestId: string; args: Record<string, unknown> };
      expect(req.args).toMatchObject({ interval: "1h", until: "2026-12-31" });
      await h.executeUpdate(decideApprovalUpdate, { args: [{ requestId: req.requestId, decisionId: "d1", decision: "reject", userId: "user:42" }] });
      await until(() => t.published.some((e) => e.type === "assistant.message"));
      expect(t.toolCalls.some((c) => c.tool === "create_watch")).toBe(false);
    } finally {
      await h.terminate().catch(() => undefined);
    }
  }, 120_000);
});

describe("agent-workflow: Вложения пользователя и карточка артефакта", () => {
  let t: AgentTestEnv;
  beforeAll(async () => {
    t = await createAgentTestEnv({
      tools: [tool("space.save_artifact@1")],
      model: (req) => {
        const last = req.messages.at(-1);
        if (last?.role === "user") return callTools([{ id: "a1", tool: "space.save_artifact@1", input: { name: "report.md", title: "Сводка", content: "# Итог" } }]);
        return reply("Сохранил сводку");
      },
      executeTool: async () => ({ ok: true, output: { id: "art-1", type: "text/markdown", title: "Сводка", path: "artifacts/harness/run-1/report.md", content: "не уходит клиенту" } }),
    });
  }, 120_000);
  afterAll(async () => t?.teardown());

  it("agent-workflow: Реплика с вложениями — модель видит пути; client-gateway: Карточка артефакта — путь, название и тип без содержимого", async () => {
    const h = await t.env.client.workflow.start("agentWorkflow", { taskQueue: t.taskQueue, workflowId: `attach-${Date.now()}`, args: [runInput({ kind: "harness", task: undefined })] });
    try {
      await h.signal(userMessageSignal, { clientMessageId: "m1", text: "Сделай сводку по файлу", attachments: ["inbox/Продажи.xlsx"] });
      await until(() => t.published.some((e) => e.type === "assistant.message"));
      const userMsg = t.modelCalls[0]?.request.messages.find((m) => m.role === "user");
      expect(userMsg?.content).toContain("Сделай сводку по файлу");
      expect(userMsg?.content).toContain("- inbox/Продажи.xlsx");
      const finished = t.published.find((e) => e.type === "tool.finished") as { artifact?: unknown } | undefined;
      expect(finished?.artifact).toEqual({ path: "artifacts/harness/run-1/report.md", title: "Сводка", mediaType: "text/markdown" });
      expect(JSON.stringify(finished)).not.toContain("не уходит клиенту");
    } finally {
      await h.terminate().catch(() => undefined);
    }
  }, 120_000);
});

describe("summarizeToolCall", () => {
  it("formats concise summaries for built-in and MCP tools", () => {
    expect(summarizeToolCall("space.read@1", { path: "inbox/megabrain2-concept.md" })).toBe("Читает файл megabrain2-concept.md");
    expect(summarizeToolCall("image.analyze@1", { path: "uploads/shot.png" })).toBe("Анализирует изображение shot.png");
    expect(summarizeToolCall("doc.parse@1", { path: "inbox/spec.pdf" })).toBe("Разбирает документ spec.pdf");
    expect(summarizeToolCall("web.fetch@1", { url: "https://example.com/pricing?q=1" })).toBe("Загружает страницу example.com");
    expect(summarizeToolCall("mcp:erp.query", { sql: "SELECT 1" })).toBe("Запрос к erp");
  });
});

it("workspace changes only execute after the current user accepts the checked plan",async()=>{
 const name="workspace_apply";
 const command={op:"create_space",title:"Planning",members:[]};
 const stamp="a".repeat(64);
 const t=await createAgentTestEnv({
  tools:[tool(name,{source:"system",risk:"write",approval:"always"})],
  model:req=>req.messages.at(-1)?.role==="user"?callTools([{tool:name,id:"plan",input:command}]):reply("done"),
  executeTool:async({input})=>({ok:true,output:(input as {phase:string}).phase==="preview"?{command,stamp,actor:{name:"Owner"}}:{status:"completed"}}),
 });
 try{
  for(const decision of ["reject","approve"] as const){
   const wf="workspace-"+decision;
   const handle=await t.env.client.workflow.start("agentWorkflow",{workflowId:wf,taskQueue:t.taskQueue,args:[runInput({kind:"harness",task:undefined,agentId:"harness",runId:wf})]});
   await handle.signal(userMessageSignal,{clientMessageId:"req",text:"Create Planning"});
   const requestId=wf+"|plan";
   await until(()=>t.published.some(e=>e.type==="approval.request" && (e as {requestId:string}).requestId===requestId));
   const events=t.published.filter(e=>e.type==="approval.request");
   expect(events.at(-1)).toMatchObject({scope:"call",args:{command,stamp}});
   expect(t.toolCalls.every(c=>(c.input as {phase:string}).phase==="preview")).toBe(true);
   await handle.executeUpdate(decideApprovalUpdate,{args:[{requestId,decisionId:wf,decision,userId:"user:42"}]});
   await until(()=>t.published.some(e=>e.type==="approval.resolved" && (e as {requestId:string}).requestId===requestId));
   if(decision==="approve")await until(()=>t.toolCalls.length===3);
   await handle.signal(cancelSignal,{reason:"test complete"});
   await handle.result();
  }
  expect(t.toolCalls.at(-1)?.input).toMatchObject({phase:"apply",approved:{stamp},command});
 }finally{await t.teardown()}
},60000);

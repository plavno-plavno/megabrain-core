import { ApplicationFailure } from "@temporalio/common";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { callTools, createAgentTestEnv, reply, runInput, tool, type AgentTestEnv } from "../testing/agent-env.js";
import { decideApprovalUpdate } from "./messages.js";

// Задача 7.8 и сценарии «Долговечность цикла», «Долгое ожидание»: перезапуск воркеров посреди хода.
async function until(fn: () => boolean, ms = 30_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > deadline) throw new Error("until timeout");
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe("agent-workflow: Долговечность цикла", () => {
  let t: AgentTestEnv;
  let allowSecondStep = false;
  beforeAll(async () => {
    t = await createAgentTestEnv({
      tools: [tool("mcp:erp/stock.get"), tool("mcp:erp/po.create", { approval: "always", risk: "irreversible" })],
      model: async (req, n) => {
        if (req.messages.at(-1)?.role === "user") return callTools([{ id: `c${n}`, tool: "mcp:erp/stock.get" }]);
        // Второй шаг модели временно недоступен, пока тест перезапускает воркеры: activity повторяется.
        if (!allowSecondStep) throw ApplicationFailure.retryable("model busy");
        return reply("Остаток 5");
      },
      executeTool: () => ({ ok: true, output: { qty: 5 } }),
    });
  }, 120_000);
  afterAll(async () => t?.teardown());

  it("agent-workflow: Сбой воркера посреди хода и Временная ошибка инференса — завершённый инструмент не вызывается повторно, повторённый вызов модели продолжает ход", async () => {
    const handle = await t.env.client.workflow.start("agentWorkflow", { taskQueue: t.taskQueue, workflowId: `durable-${Date.now()}`, args: [runInput({ kind: "farm" })] });
    await until(() => t.toolCalls.length === 1 && t.modelCalls.length >= 2);
    await t.restartWorkers(500);
    allowSecondStep = true;
    const result = await handle.result();
    expect(result.status).toBe("completed");
    expect(result.text).toBe("Остаток 5");
    expect(t.toolCalls.filter((c) => c.tool === "mcp:erp/stock.get")).toHaveLength(1);
  }, 120_000);
});

describe("agent-workflow: Долгое ожидание", () => {
  let t: AgentTestEnv;
  beforeAll(async () => {
    t = await createAgentTestEnv({
      tools: [tool("mcp:erp/po.create", { approval: "always", risk: "irreversible" })],
      model: (req, n) => (req.messages.at(-1)?.role === "user" ? callTools([{ id: `p${n}`, tool: "mcp:erp/po.create" }]) : reply("заказ создан")),
    });
  }, 120_000);
  afterAll(async () => t?.teardown());

  it("agent-workflow: Долгое ожидание — решение после перезапуска воркеров продолжает ход с этого вызова", async () => {
    const handle = await t.env.client.workflow.start("agentWorkflow", { taskQueue: t.taskQueue, workflowId: `wait-${Date.now()}`, args: [runInput({ kind: "farm" })] });
    await until(() => t.published.some((e) => e.type === "approval.request"));
    const req = t.published.find((e) => e.type === "approval.request") as { requestId: string };
    await t.restartWorkers(1_000);
    await handle.executeUpdate(decideApprovalUpdate, { args: [{ requestId: req.requestId, decisionId: "d1", decision: "approve", userId: "user:42" }] });
    const result = await handle.result();
    expect(result.status).toBe("completed");
    expect(t.toolCalls.map((c) => c.tool)).toEqual(["mcp:erp/po.create"]);
    expect(t.modelCalls).toHaveLength(2);
  }, 120_000);
});

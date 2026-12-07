import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { callTools, createAgentTestEnv, reply, runInput, tool, type AgentTestEnv } from "../testing/agent-env.js";

describe("agent-workflow: Ход диалога (дымовой)", () => {
  let t: AgentTestEnv;
  beforeAll(async () => {
    t = await createAgentTestEnv({
      tools: [tool("mcp:erp/stock.get")],
      model: (_req, n) => (n === 0 ? callTools([{ id: "c1", tool: "mcp:erp/stock.get", input: { sku: "A-1" } }]) : reply("Остаток 5")),
      executeTool: () => ({ ok: true, output: { qty: 5 } }),
    });
  }, 120_000);
  afterAll(async () => t?.teardown());

  it("agent-workflow: Ход с инструментами — агент фермы вызывает инструмент и завершает запуск ответом", async () => {
    const result = await t.run(() => t.env.client.workflow.execute("agentWorkflow", { taskQueue: t.taskQueue, workflowId: `run-${Date.now()}`, args: [runInput()] }));
    expect(result.status).toBe("completed");
    expect(result.text).toBe("Остаток 5");
    expect(t.toolCalls.map((c) => c.tool)).toEqual(["mcp:erp/stock.get"]);
    const toolMsg = t.modelCalls[1]?.request.messages.find((m) => m.role === "tool");
    expect(toolMsg).toMatchObject({ role: "tool", output: { untrusted: true, content: { qty: 5 } } });
  }, 120_000);
});

// Records golden histories of the agent loop into test-histories/agentWorkflow/ (docs/workflow-versioning.md).
// Run after `pnpm build`: pnpm --filter @megabrain/workflows histories:record-agent
import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { historyToJSON } from "@temporalio/common/proto-utils";
import { callTools, createAgentTestEnv, reply, runInput, tool } from "../dist/testing/agent-env.js";
import { decideApprovalUpdate, userMessageSignal } from "../dist/agent/messages.js";

const outDir = fileURLToPath(new URL("../test-histories/agentWorkflow/", import.meta.url));
await mkdir(outDir, { recursive: true });

// Record a new branch independently so the pre-change histories remain regression fixtures.
if (process.argv.includes("--space-turn")) {
  const workflowId = "record-space-turn-v1";
  const env = await createAgentTestEnv({
    tools: [tool("context.search@1")],
    onRetrieveContext: async () => ({ hits: [], degraded: false, containsSharedContext: false }),
    model: (_, n) => n === 0
      ? callTools([{ id: "lookup", tool: "context.search@1", input: { query: "stock" } }])
      : reply("Done"),
    executeTool: () => ({ ok: true, output: { hits: [] } }),
  });
  try {
    const handle = await env.env.client.workflow.start("agentWorkflow", {
      taskQueue: env.taskQueue, workflowId, args: [runInput({
        runId: workflowId, agentId: "harness", kind: "farm", task: "Check stock",
        spaceId: "spc_demo", threadId: "demo", streamKey: "thread/acme/spc_demo/demo",
      })],
    });
    const result = await handle.result();
    if (result.status !== "completed" || result.text !== "Done" || env.toolCalls.length !== 1) {
      throw new Error("Unexpected space turn result");
    }
    await writeFile(`${outDir}${workflowId}.json`, historyToJSON(await handle.fetchHistory()) + "\n");
  } finally {
    await env.teardown();
  }
} else if (process.argv.includes("--turn-control")) {
  const workflowId = "record-turn-control-v1";
  const env = await createAgentTestEnv({
    tools: [tool("mcp:erp/create_order", { risk: "irreversible" })],
    model: (_, n) => {
      if (n < 2) return callTools([{ id: "order-" + n, tool: "mcp:erp/create_order", input: { qty: 1, sku: "A" } }]);
      return n === 2 ? { ...reply("Order "), finishReason: "length" } : reply("42 confirmed.");
    },
    executeTool: () => ({ ok: true, output: { order_id: 42, qty: 1, sku: "A" } }),
  });
  try {
    const handle = await env.env.client.workflow.start("agentWorkflow", {
      taskQueue: env.taskQueue, workflowId, args: [runInput({ runId: workflowId, task: "Order A" })],
    });
    const result = await handle.result();
    if (result.status !== "completed" || result.text !== "Order 42 confirmed." || env.toolCalls.length !== 1) {
      throw new Error("Unexpected recovery or duplicate tool execution");
    }
    await writeFile(`${outDir}${workflowId}.json`, historyToJSON(await handle.fetchHistory()) + "\n");
  } finally {
    await env.teardown();
  }
} else {
  await recordOriginalScenarios();
}

async function recordOriginalScenarios() {
  const t = await createAgentTestEnv({
    tools: [tool("mcp:erp/stock.get"), tool("mcp:erp/po.create", { approval: "always", risk: "irreversible" })],
    model: (req, n) => {
      const last = req.messages.at(-1);
      if (last?.role === "user" && last.content.includes("заказ")) return callTools([{ id: `p${n}`, tool: "mcp:erp/po.create", input: { qty: 1 } }]);
      if (last?.role === "user" && last.content.includes("остаток")) return callTools([{ id: `s${n}`, tool: "mcp:erp/stock.get", input: { sku: "A-1" } }]);
      return reply("готово");
    },
    executeTool: () => ({ ok: true, output: { qty: 5 } }),
  });

  async function until(fn: () => boolean): Promise<void> {
    for (let i = 0; i < 300 && !fn(); i += 1) await new Promise((r) => setTimeout(r, 100));
  }

  try {
    // 1. Farm run: tool, approval, response.
    const farmId = "record-farm-approval";
    const farm = await t.env.client.workflow.start("agentWorkflow", { taskQueue: t.taskQueue, workflowId: farmId, args: [runInput({ runId: "run-rec-1", kind: "farm", task: "создай заказ" })] });
    await until(() => t.published.some((e) => e.type === "approval.request"));
    const req = t.published.find((e) => e.type === "approval.request") as { requestId: string };
    await farm.executeUpdate(decideApprovalUpdate, { args: [{ requestId: req.requestId, decisionId: "d1", decision: "approve", userId: "user:42" }] });
    await farm.result();
    await writeFile(`${outDir}${encodeURIComponent(farmId)}.json`, historyToJSON(await farm.fetchHistory()) + "\n");

    // 2. Harness: two user turns, one with a tool.
    const hId = "harness/acme/user:record";
    const h = await t.env.client.workflow.start("agentWorkflow", { taskQueue: t.taskQueue, workflowId: hId, args: [runInput({ runId: "run-rec-2", kind: "harness", task: undefined })] });
    await h.signal(userMessageSignal, { clientMessageId: "m1", text: "какой остаток A-1?" });
    await until(() => t.published.filter((e) => e.type === "assistant.message" && e.responseId.startsWith(hId)).length >= 1);
    await h.signal(userMessageSignal, { clientMessageId: "m2", text: "спасибо" });
    await until(() => t.published.filter((e) => e.type === "assistant.message" && e.responseId.startsWith(hId)).length >= 2);
    await h.terminate("recorded");
    await writeFile(`${outDir}${encodeURIComponent(hId)}.json`, historyToJSON(await h.fetchHistory()) + "\n");
    console.log("recorded agentWorkflow/farm-approval, agentWorkflow/harness-dialog");
  } finally {
    await t.teardown();
  }
}

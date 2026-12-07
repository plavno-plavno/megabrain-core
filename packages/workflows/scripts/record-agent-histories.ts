// Записывает эталонные истории цикла агента в test-histories/agentWorkflow/ (docs/workflow-versioning.md).
// Запуск после `pnpm build`: pnpm --filter @megabrain/workflows histories:record-agent
import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { historyToJSON } from "@temporalio/common/proto-utils";
import { callTools, createAgentTestEnv, reply, runInput, tool } from "../dist/testing/agent-env.js";
import { decideApprovalUpdate, userMessageSignal } from "../dist/agent/messages.js";

const outDir = fileURLToPath(new URL("../test-histories/agentWorkflow/", import.meta.url));
await mkdir(outDir, { recursive: true });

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
  // 1. Запуск фермы: инструмент, согласование, ответ.
  const farmId = "record-farm-approval";
  const farm = await t.env.client.workflow.start("agentWorkflow", { taskQueue: t.taskQueue, workflowId: farmId, args: [runInput({ runId: "run-rec-1", kind: "farm", task: "создай заказ" })] });
  await until(() => t.published.some((e) => e.type === "approval.request"));
  const req = t.published.find((e) => e.type === "approval.request") as { requestId: string };
  await farm.executeUpdate(decideApprovalUpdate, { args: [{ requestId: req.requestId, decisionId: "d1", decision: "approve", userId: "user:42" }] });
  await farm.result();
  await writeFile(`${outDir}${encodeURIComponent(farmId)}.json`, historyToJSON(await farm.fetchHistory()) + "\n");

  // 2. Harness: две реплики, одна с инструментом.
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

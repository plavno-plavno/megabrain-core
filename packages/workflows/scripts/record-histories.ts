// Records golden run histories into test-histories/ for replay verification.
// Run: pnpm --filter @megabrain/workflows histories:record (requires network access for the Temporal dev server).
import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { historyToJSON } from "@temporalio/common/proto-utils";
import { TestWorkflowEnvironment } from "@temporalio/testing";
import { Worker } from "@temporalio/worker";

const workflowsPath = fileURLToPath(new URL("../src/workflows/index.ts", import.meta.url));
const outDir = fileURLToPath(new URL("../test-histories/", import.meta.url));

interface Recording {
  readonly type: string;
  readonly name: string;
  readonly args: unknown[];
}

const recordings: Recording[] = [{ type: "pingWorkflow", name: "basic", args: ["ping"] }];

const env = await TestWorkflowEnvironment.createLocal();
try {
  const taskQueue = "record-histories";
  const worker = await Worker.create({ connection: env.nativeConnection, taskQueue, workflowsPath });
  await worker.runUntil(async () => {
    for (const r of recordings) {
      const workflowId = `record-${r.type}-${r.name}`;
      await env.client.workflow.execute(r.type, { taskQueue, workflowId, args: r.args });
      const history = await env.client.workflow.getHandle(workflowId).fetchHistory();
      await mkdir(`${outDir}${r.type}`, { recursive: true });
      await writeFile(`${outDir}${r.type}/${encodeURIComponent(workflowId)}.json`, historyToJSON(history) + "\n");
      console.log(`recorded ${r.type}/${r.name}`);
    }
  });
} finally {
  await env.teardown();
}

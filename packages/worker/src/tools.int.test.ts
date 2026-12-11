import { randomUUID } from "node:crypto";
import { Client, Connection, WorkflowFailedError } from "@temporalio/client";
import { NativeConnection, Worker } from "@temporalio/worker";
import { createToolActivities, MemoryBlobStore, type ToolHandler } from "@megabrain/activities";
import { toolTaskQueue, workflowsPath } from "@megabrain/workflows";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Task 6.1 on the stand: calls route to their class queue; overloading one queue does not block others;
// a stalled call is aborted on heartbeat timeout.
const address = process.env.TEMPORAL_ADDRESS ?? "127.0.0.1:7233";
const namespace = process.env.MB_TENANT ?? "acme";
const permissions = { get: async () => ({ allows: () => true }) };

function toolWorker(native: NativeConnection, queue: string, handlers: ToolHandler[], prefix: string): Promise<Worker> {
  return Worker.create({
    connection: native,
    namespace,
    taskQueue: `${prefix}${toolTaskQueue(queue as never)}`,
    activities: createToolActivities({ handlers, permissions, blobs: new MemoryBlobStore() }),
  });
}

describe("tool-execution: очереди классов на стенде", () => {
  let native: NativeConnection;
  let client: Client;
  beforeAll(async () => {
    native = await NativeConnection.connect({ address });
    client = new Client({ connection: await Connection.connect({ address }), namespace });
  });
  afterAll(async () => {
    await client.connection.close();
    await native.close();
  });

  it("tool-execution: Вызов MCP-инструмента — исполняет воркер очереди mcp", async () => {
    const seen: string[] = [];
    const mcp: ToolHandler = { name: "mcp:erp", execute: async (key) => (seen.push(key), { qty: 5 }) };
    const mcpWorker = await toolWorker(native, "mcp", [mcp], "");
    const wfQueue = `probe-${randomUUID().slice(0, 8)}`;
    const wfWorker = await Worker.create({ connection: native, namespace, taskQueue: wfQueue, workflowsPath });
    const result = await mcpWorker.runUntil(() =>
      wfWorker.runUntil(() =>
        client.workflow.execute("toolProbeWorkflow", { taskQueue: wfQueue, workflowId: `probe-${randomUUID()}`, args: ["mcp:erp/stock.get", { sku: "A" }] }),
      ),
    );
    expect(result).toEqual({ ok: true, output: { qty: 5 } });
    expect(seen).toEqual(["mcp:erp/stock.get"]);
  }, 60_000);

  it("tool-execution: Отставание очереди web-fetch — вызовы mcp идут без задержки", async () => {
    // No web-fetch worker is running: its call waits while the mcp call goes through.
    const mcpWorker = await toolWorker(native, "mcp", [{ name: "mcp:erp", execute: async () => ({ qty: 1 }) }], "");
    const wfQueue = `probe-${randomUUID().slice(0, 8)}`;
    const wfWorker = await Worker.create({ connection: native, namespace, taskQueue: wfQueue, workflowsPath });
    await mcpWorker.runUntil(() =>
      wfWorker.runUntil(async () => {
        const stuck = await client.workflow.start("toolProbeWorkflow", { taskQueue: wfQueue, workflowId: `probe-${randomUUID()}`, args: ["web.fetch@1", { url: "https://example.com" }] });
        const t0 = Date.now();
        const ok = await client.workflow.execute("toolProbeWorkflow", { taskQueue: wfQueue, workflowId: `probe-${randomUUID()}`, args: ["mcp:erp/stock.get", {}] });
        expect(ok).toEqual({ ok: true, output: { qty: 1 } });
        expect(Date.now() - t0).toBeLessThan(10_000);
        await stuck.terminate("test done");
      }),
    );
  }, 60_000);

  it("tool-execution: Зависший вызов — прерывается по heartbeat-таймауту и повторяется", async () => {
    let calls = 0;
    const hung: ToolHandler = {
      name: "web.fetch",
      execute: (_key, _input, ctx) =>
        new Promise((_resolve, reject) => {
          calls += 1;
          ctx.signal.addEventListener("abort", () => reject(new Error("cancelled")));
        }),
    };
    const worker = await toolWorker(native, "web-fetch", [hung], "");
    const wfQueue = `probe-${randomUUID().slice(0, 8)}`;
    const wfWorker = await Worker.create({ connection: native, namespace, taskQueue: wfQueue, workflowsPath });
    const err = await worker.runUntil(() =>
      wfWorker.runUntil(() =>
        client.workflow
          .execute("toolProbeWorkflow", {
            taskQueue: wfQueue,
            workflowId: `probe-${randomUUID()}`,
            args: ["web.fetch@1", { url: "https://example.com" }, { heartbeatTimeout: "2 seconds", maximumAttempts: 2 }],
          })
          .catch((e: unknown) => e),
      ),
    );
    expect(err).toBeInstanceOf(WorkflowFailedError);
    expect(String((err as WorkflowFailedError).cause?.cause?.message ?? (err as WorkflowFailedError).cause?.message)).toMatch(/heartbeat|timeout/i);
    expect(calls).toBe(2);
  }, 60_000);
});

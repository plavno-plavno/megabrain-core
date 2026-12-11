import { randomUUID } from "node:crypto";
import { Client, Connection } from "@temporalio/client";
import { NativeConnection, Worker } from "@temporalio/worker";
import {
  createToolActivities,
  MemoryBlobStore,
  mcpTool,
  startTestMcpServer,
  VaultSecretReader,
  type TestMcpServer,
} from "@megabrain/activities";
import { toolTaskQueue, workflowsPath } from "@megabrain/workflows";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Task 6.6 on staging: calling an MCP connection with a secret from the secret store (OpenBao) and
// stripping the secret from errors; the secret appears in neither the result nor the workflow history.
const address = process.env.TEMPORAL_ADDRESS ?? "127.0.0.1:7233";
const namespace = process.env.MB_TENANT ?? "acme";
const vaultAddress = process.env.MB_VAULT_ADDR ?? "http://127.0.0.1:18200";
const vaultToken = process.env.MB_VAULT_TOKEN ?? "dev-root";

describe("tool-execution: MCP-подключение с секретом", () => {
  const secret = `TopSecret-${randomUUID()}`;
  const secretPath = `mcp/erp-test-${randomUUID().slice(0, 8)}`;
  let erp: TestMcpServer;
  let native: NativeConnection;
  let client: Client;
  let handler: ReturnType<typeof mcpTool>;
  const wfQueue = `probe-${randomUUID().slice(0, 8)}`;

  beforeAll(async () => {
    const put = await fetch(`${vaultAddress}/v1/secret/data/${secretPath}`, {
      method: "POST",
      headers: { "x-vault-token": vaultToken, "content-type": "application/json" },
      body: JSON.stringify({ data: { token: secret } }),
    });
    expect(put.ok).toBe(true);
    erp = await startTestMcpServer(secret);
    handler = mcpTool({
      connectionId: "mcp:erp",
      connections: async () => ({
        id: "mcp:erp",
        url: erp.url,
        transport: "streamable-http",
        auth: { mode: "service_account", secretRef: `${secretPath}#token` },
        status: "open",
      }),
      secrets: new VaultSecretReader({ address: vaultAddress, token: vaultToken }),
    });
    native = await NativeConnection.connect({ address });
    client = new Client({ connection: await Connection.connect({ address }), namespace });
  });

  afterAll(async () => {
    await handler.close();
    await erp.close();
    await client.connection.close();
    await native.close();
  });

  // A worker cannot be restarted after runUntil, so fresh workers are created for each call.
  const probe = async (tool: string, input: unknown) => {
    const worker = await Worker.create({
      connection: native,
      namespace,
      taskQueue: toolTaskQueue("mcp"),
      activities: createToolActivities({
        handlers: [handler],
        permissions: { get: async () => ({ allows: () => true }) },
        blobs: new MemoryBlobStore(),
      }),
    });
    const wfWorker = await Worker.create({ connection: native, namespace, taskQueue: wfQueue, workflowsPath });
    return worker.runUntil(() =>
      wfWorker.runUntil(async () => {
        const workflowId = `probe-${randomUUID()}`;
        const result = await client.workflow.execute("toolProbeWorkflow", { taskQueue: wfQueue, workflowId, args: [tool, input] });
        const history = JSON.stringify(await client.workflow.getHandle(workflowId).fetchHistory());
        return { result, history };
      }),
    );
  };

  it("tool-execution: Успешный вызов — запрос уходит в систему клиента с секретом сервисной учётки", async () => {
    const { result, history } = await probe("mcp:erp/stock.get", { sku: "A-1" });
    expect(result).toEqual({ ok: true, output: { sku: "A-1", qty: 5 } });
    expect(history).not.toContain(secret);
  }, 60_000);

  it("tool-execution: Ошибка внешней системы содержит секрет — он вырезан до истории и модели", async () => {
    const { result, history } = await probe("mcp:erp/po.create", { qty: 1 });
    expect(result.ok).toBe(false);
    const message = (result as { ok: false; error: { message: string } }).error.message;
    expect(message).toContain("[secret]");
    expect(message).not.toContain(secret);
    expect(history).not.toContain(secret);
  }, 60_000);

  it("tool-execution: Подключение недоступно — ошибка после повторов, без секрета", async () => {
    const down = mcpTool({
      connectionId: "mcp:erp",
      connections: async () => ({
        id: "mcp:erp",
        url: "http://127.0.0.1:9/mcp",
        transport: "streamable-http",
        auth: { mode: "service_account", secretRef: `${secretPath}#token` },
        status: "open",
      }),
      secrets: new VaultSecretReader({ address: vaultAddress, token: vaultToken }),
    });
    const ctx = {
      runId: "r", workflowId: "w", toolCallId: "c", idempotencyKey: "w/c", tenant: "acme", userId: "u", agentId: "a",
      signal: new AbortController().signal, heartbeat: () => undefined,
    };
    const err = await down.execute("mcp:erp/stock.get", { sku: "A" }, ctx).catch((e: unknown) => e);
    await down.close();
    expect(err).toBeInstanceOf(Error);
    expect(String((err as Error).message)).not.toContain(secret);
  }, 30_000);
});

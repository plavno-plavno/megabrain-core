import { it, expect } from "vitest";
import { startTestMcpServer } from "../../testing/mcp-server.js";
import { mcpTool } from "./handler.js";

it("sends a stable, opaque operation key in MCP metadata without changing business arguments", async () => {
  const erp = await startTestMcpServer("local-only");
  const handler = mcpTool({
    connectionId: "mcp:erp",
    connections: async () => ({
      id: "mcp:erp", url: erp.url, transport: "streamable-http",
      auth: { mode: "service_account", secretRef: "fixture" }, status: "open",
    }),
    secrets: { read: async () => "local-only" },
  });
  try {
    for (const id of ["first", "first", "second"]) {
      const result = await handler.execute("mcp:erp/stock.get", { sku: "A" }, {
        runId: "r", workflowId: "w", toolCallId: id, idempotencyKey: "w/" + id,
        tenant: "demo", userId: "u", agentId: "a", signal: new AbortController().signal, heartbeat: () => undefined,
      });
      expect(result).toEqual({ sku: "A", qty: 5 });
    }
    expect(erp.operationKeys[0]).toMatch(/^[a-f0-9]{64}$/);
    expect(erp.operationKeys[0]).toBe(erp.operationKeys[1]);
    expect(erp.operationKeys[0]).not.toBe(erp.operationKeys[2]);
  } finally {
    await handler.close();
    await erp.close();
  }
});

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

export interface TestMcpServer {
  readonly url: string;
  /** Number of times `po.create` was called — for idempotency checks. */
  readonly calls: Map<string, number>;
  readonly operationKeys: unknown[];
  close(): Promise<void>;
}

/**
 * Test "ERP" MCP server (streamable HTTP, stateless): `stock.get` returns stock balance, `po.create` responds
 * with an error echoing the authorization header — mimicking a poorly written external system.
 */
export async function startTestMcpServer(expectedSecret: string, configure?: (server: McpServer) => void): Promise<TestMcpServer> {
  const calls = new Map<string, number>();
  const operationKeys: unknown[] = [];
  const http: Server = createServer(async (req, res) => {
    const auth = req.headers.authorization ?? "";
    if (auth !== `Bearer ${expectedSecret}`) {
      res.writeHead(401).end("unauthorized");
      return;
    }
    const mcp = new McpServer({ name: "test-erp", version: "1.0.0" });
    mcp.registerTool(
      "stock.get",
      { description: "Остаток позиции", inputSchema: { sku: z.string() } },
      async ({ sku }, extra) => {
        operationKeys.push(extra._meta?.["meridian0.dev/idempotency-key"]);
        calls.set("stock.get", (calls.get("stock.get") ?? 0) + 1);
        return { content: [{ type: "text", text: JSON.stringify({ sku, qty: 5 }) }], structuredContent: { sku, qty: 5 } };
      },
    );
    mcp.registerTool("po.create", { description: "Создать заказ", inputSchema: { qty: z.number() } }, async () => {
      calls.set("po.create", (calls.get("po.create") ?? 0) + 1);
      return { isError: true, content: [{ type: "text", text: `upstream rejected request with header ${auth}` }] };
    });
    configure?.(mcp);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close();
      void mcp.close();
    });
    await mcp.connect(transport);
    await transport.handleRequest(req, res);
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const { port } = http.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    calls,
    operationKeys,
    close: () => new Promise((resolve) => http.close(() => resolve())),
  };
}

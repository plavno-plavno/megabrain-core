import { describe, expect, it, vi } from "vitest";
import ExcelJS from "exceljs";
import type { SpaceClient } from "./space.js";
import { contextQueryTool } from "./context-query.js";
import { ToolError, type ToolCallContext } from "./types.js";

function makeCtx(overrides: Partial<ToolCallContext> = {}): ToolCallContext {
  return {
    runId: "run-1",
    workflowId: "wf-1",
    toolCallId: "tc-1",
    idempotencyKey: "wf-1/tc-1",
    tenant: "acme",
    userId: "user:1",
    agentId: "default",
    signal: new AbortController().signal,
    heartbeat: () => undefined,
    ...overrides,
  };
}

async function makeXlsxBuffer(): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Продажи");
  ws.addRow(["Region", "Amount"]);
  ws.addRow(["Север", 100]);
  ws.addRow(["Юг", 250]);
  ws.addRow(["Север", 50]);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

describe("context.query@1 tool (stage 4)", () => {
  it("queries an XLSX file with structured filters/aggregates and preserves untrusted + containsSharedContext + table anchor", async () => {
    const xlsxBytes = await makeXlsxBuffer();
    const spaceCall = vi.fn().mockResolvedValue({
      url: "https://s3.local/sales.xlsx",
      path: "docs/sales.xlsx",
      scope: "shared:spc_sales",
      containsSharedContext: true,
    });
    const fakeSpace = { call: spaceCall } as unknown as SpaceClient;
    const fetchFn = vi.fn().mockResolvedValue(new Response(new Uint8Array(xlsxBytes), { status: 200 }));

    const tool = contextQueryTool({ space: fakeSpace, fetchFn, duckdbBin: "/nonexistent/duckdb" });
    const out = (await tool.execute(
      "context.query@1",
      {
        sourceType: "file",
        path: "docs/sales.xlsx",
        sheet: "Продажи",
        groupBy: ["Region"],
        aggregates: [{ fn: "sum", column: "Amount", as: "total" }],
        orderBy: [{ column: "total", direction: "desc" }],
      },
      makeCtx({ threadId: "thr_1" }),
    )) as Record<string, unknown>;

    expect(spaceCall).toHaveBeenCalledWith("run-1", "POST", "/v1/context/file-download-url", {
      path: "docs/sales.xlsx",
      threadId: "thr_1",
    });
    expect(out.sourceType).toBe("file");
    expect(out.engine).toBe("in_process");
    expect(out.untrusted).toBe(true);
    expect(out.containsSharedContext).toBe(true);
    expect(out.rows).toEqual([
      { Region: "Юг", total: 250 },
      { Region: "Север", total: 150 },
    ]);
    expect(out.anchor).toEqual({ kind: "table", sheet: "Продажи", col: "Amount", rowStart: 1, rowEnd: 3 });
  });

  it("rejects non-SELECT SQL injection on tabular files and refuses live SQL on sourceType='db'", async () => {
    const csv = Buffer.from("a,b\n1,2\n", "utf8");
    const fakeSpace = {
      call: vi.fn().mockResolvedValue({
        url: "https://s3.local/data.csv",
        path: "inbox/data.csv",
        scope: "personal:user:1",
        containsSharedContext: false,
      }),
    } as unknown as SpaceClient;
    const fetchFn = vi.fn().mockResolvedValue(new Response(new Uint8Array(csv), { status: 200 }));
    const tool = contextQueryTool({ space: fakeSpace, fetchFn, duckdbBin: "/nonexistent/duckdb" });

    await expect(
      tool.execute(
        "context.query@1",
        { sourceType: "file", path: "inbox/data.csv", sql: "COPY (SELECT * FROM sheet) TO '/tmp/leak.csv'" },
        makeCtx(),
      ),
    ).rejects.toThrow(ToolError);

    await expect(
      tool.execute("context.query@1", { sourceType: "db", sql: "SELECT * FROM pg_shadow" }, makeCtx({ allowedConnections: ["mcp:pg_sales"] })),
    ).rejects.toMatchObject({ code: "forbidden" });
  });

  it("queries PG datasets and enforces allowedConnections Intersection Law for sourceType='db'", async () => {
    const spaceCall = vi.fn().mockImplementation(async (_runId: string, _method: string, path: string, body: unknown) => {
      if (path === "/v1/context/datasets/ds_1/query") {
        return {
          sourceType: "dataset",
          engine: "pg_dataset",
          columns: ["dept", "amount"],
          rows: [{ dept: "R&D", amount: 120 }],
          totalMatched: 1,
          truncated: false,
          containsSharedContext: true,
          untrusted: true,
        };
      }
      if (path === "/v1/context/db-catalog/query") {
        return {
          sourceType: "db",
          engine: "db_catalog",
          columns: [],
          rows: [],
          totalMatched: 1,
          truncated: false,
          dbMatches: [
            {
              connectionId: "mcp:pg_sales",
              engine: "postgres",
              title: "Sales",
              schemaName: "public",
              tableName: "orders",
              columns: [{ name: "total", type: "numeric" }],
              foreignKeys: [],
              description: "",
              sampleQueries: [],
              sqlTool: "pg_sales_sql",
              anchor: { kind: "db", connectionId: "mcp:pg_sales", table: "orders" },
            },
          ],
          containsSharedContext: true,
          untrusted: true,
          _echoBody: body,
        };
      }
      throw new Error(`unexpected ${path}`);
    });
    const fakeSpace = { call: spaceCall } as unknown as SpaceClient;
    const tool = contextQueryTool({ space: fakeSpace });

    const dsOut = (await tool.execute(
      "context.query@1",
      { sourceType: "dataset", datasetId: "ds_1", filters: [{ column: "dept", op: "eq", value: "R&D" }] },
      makeCtx(),
    )) as Record<string, unknown>;
    expect(dsOut.engine).toBe("pg_dataset");
    expect(dsOut.untrusted).toBe(true);

    // Run without any MCP connections -> returns empty without hitting Space
    const noDbOut = (await tool.execute(
      "context.query@1",
      { sourceType: "db", query: "orders" },
      makeCtx({ allowedConnections: [] }),
    )) as { dbMatches: unknown[] };
    expect(noDbOut.dbMatches).toEqual([]);

    // Run with mcp:pg_sales -> intersects any body allowedConnections and forwards only allowed ones
    const dbOut = (await tool.execute(
      "context.query@1",
      { sourceType: "db", query: "orders", allowedConnections: ["mcp:pg_sales", "mcp:hr_secret"] },
      makeCtx({ allowedConnections: ["mcp:pg_sales"] }),
    )) as { dbMatches: Array<{ connectionId: string }>; untrusted: boolean };
    expect(dbOut.untrusted).toBe(true);
    expect(dbOut.dbMatches).toHaveLength(1);
    expect(spaceCall).toHaveBeenLastCalledWith(
      "run-1",
      "POST",
      "/v1/context/db-catalog/query",
      expect.objectContaining({ allowedConnections: ["mcp:pg_sales"] }),
    );
  });
});

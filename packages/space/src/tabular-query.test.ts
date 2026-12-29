import { writeFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import type { ParsedTabularSheet } from "./tabular.js";
import {
  executeTabularQuery,
  exportSheetToParquet,
  runDuckDbParquetQuery,
  runDuckDbTabularQuery,
  runInProcessTabularQuery,
  tabularSheetParquetKey,
  TabularQueryError,
  validateReadOnlySql,
} from "./tabular-query.js";

const SHEETS: ParsedTabularSheet[] = [
  {
    name: "Q4",
    columns: ["sku", "category", "supplier", "revenue", "margin"],
    rows: [
      { sku: "RM-14", category: "Напитки", supplier: "Ромашка", revenue: 1200, margin: 18 },
      { sku: "RM-15", category: "Напитки", supplier: "Ромашка", revenue: 800, margin: 22 },
      { sku: "RM-16", category: "Напитки", supplier: "Весна", revenue: 500, margin: 15 },
      { sku: "RM-20", category: "Снеки", supplier: "Ромашка", revenue: 300, margin: 12 },
    ],
    totalRows: 4,
    truncated: false,
  },
];

describe("space-context-stage-4: read-only tabular query engine", () => {
  it("filters, groups, aggregates, orders, and tracks 1-based table anchors in-process", () => {
    const grouped = runInProcessTabularQuery(SHEETS, {
      sheet: "Q4",
      filters: [{ column: "category", op: "eq", value: "Напитки" }],
      groupBy: ["supplier"],
      aggregates: [
        { fn: "sum", column: "revenue", as: "total_rev" },
        { fn: "avg", column: "margin", as: "avg_margin" },
        { fn: "count", as: "items" },
      ],
      orderBy: [{ column: "total_rev", direction: "desc" }],
    });

    expect(grouped.engine).toBe("in_process");
    expect(grouped.rows).toEqual([
      { supplier: "Ромашка", total_rev: 2000, avg_margin: 20, items: 2 },
      { supplier: "Весна", total_rev: 500, avg_margin: 15, items: 1 },
    ]);
    expect(grouped.anchor).toEqual({ kind: "table", sheet: "Q4", rowStart: 1, rowEnd: 3, col: "revenue" });

    const single = runInProcessTabularQuery(SHEETS, {
      sheet: "Q4",
      filters: [{ column: "sku", op: "eq", value: "RM-20" }],
      select: ["sku", "margin"],
    });
    expect(single.rows).toEqual([{ sku: "RM-20", margin: 12 }]);
    expect(single.anchor).toEqual({ kind: "table", sheet: "Q4", rowStart: 4, rowEnd: 4, col: "sku" });
  });

  it("compiles and executes safe read-only SQL in fallback engine and rejects DDL/DML/IO operations", () => {
    const res = runInProcessTabularQuery(SHEETS, {
      sheet: "Q4",
      sql: "SELECT supplier, SUM(revenue) AS rev FROM Q4 WHERE category = 'Напитки' GROUP BY supplier ORDER BY rev DESC LIMIT 1",
    });
    expect(res.rows).toEqual([{ supplier: "Ромашка", rev: 2000 }]);

    for (const bad of [
      "INSERT INTO Q4 VALUES ('a','b','c',1,2)",
      "DELETE FROM Q4",
      "DROP TABLE Q4",
      "COPY Q4 TO '/tmp/leak.csv'",
      "SELECT * FROM read_csv('/etc/passwd')",
      "ATTACH '/tmp/x.db' AS x",
      "SELECT * FROM Q4; DROP TABLE Q4",
      "SELECT * FROM Q4 -- hidden",
      "PRAGMA version",
    ]) {
      expect(() => validateReadOnlySql(bad)).toThrow(TabularQueryError);
    }
  });

  it("runs isolated DuckDB with enable_external_access=false when available and falls back on ENOENT", async () => {
    const execRunner = vi.fn().mockResolvedValue({
      stdout: JSON.stringify([{ supplier: "Ромашка", total: 2000 }]),
      stderr: "",
    });
    const duckRes = await runDuckDbTabularQuery(
      SHEETS,
      { sheet: "Q4", sql: "SELECT supplier, SUM(revenue) AS total FROM Q4 GROUP BY supplier" },
      { execRunner },
    );
    expect(duckRes.engine).toBe("duckdb");
    expect(duckRes.rows).toEqual([{ supplier: "Ромашка", total: 2000 }]);
    const stdin = execRunner.mock.calls[0]![2].stdin as string;
    expect(stdin).toContain("SET enable_external_access = false;");
    expect(stdin).toContain("SET memory_limit = '256MB';");

    const missingRunner = vi.fn().mockRejectedValue(Object.assign(new Error("spawn duckdb ENOENT"), { code: "ENOENT" }));
    const fallback = await executeTabularQuery(
      SHEETS,
      { sheet: "Q4", sql: "SELECT sku, margin FROM Q4 WHERE margin >= 20" },
      { preferDuckDb: true, execRunner: missingRunner },
    );
    expect(fallback.engine).toBe("in_process");
    expect(fallback.rows).toEqual([{ sku: "RM-15", margin: 22 }]);
  });

  it("sorts and filters deterministically via cached SCALAR_COLLATOR (numeric natural order, case-insensitive, nulls last, all comparison ops)", () => {
    const sheets: ParsedTabularSheet[] = [
      {
        name: "Items",
        columns: ["code", "name", "qty"],
        rows: [
          { code: "RM-10", name: "бета", qty: 10 },
          { code: "RM-2", name: "Альфа", qty: 2 },
          { code: "rm-1", name: "альфа", qty: 1 },
          { code: "RM-20", name: "Гамма", qty: 20 },
          { code: null, name: "пусто", qty: null },
        ],
        totalRows: 5,
        truncated: false,
      },
    ];

    const sorted = runInProcessTabularQuery(sheets, {
      sheet: "Items",
      orderBy: [{ column: "code", direction: "asc" }],
    });
    expect(sorted.rows.map((r) => r.code)).toEqual(["rm-1", "RM-2", "RM-10", "RM-20", null]);

    const eqCaseInsensitive = runInProcessTabularQuery(sheets, {
      sheet: "Items",
      filters: [{ column: "name", op: "eq", value: "АЛЬФА" }],
    });
    expect(eqCaseInsensitive.rows).toHaveLength(2);

    const neFilter = runInProcessTabularQuery(sheets, {
      sheet: "Items",
      filters: [{ column: "name", op: "ne", value: "альфа" }],
    });
    expect(neFilter.rows.map((r) => r.name)).toEqual(["бета", "Гамма", "пусто"]);

    const gtFilter = runInProcessTabularQuery(sheets, {
      sheet: "Items",
      filters: [{ column: "code", op: "gt", value: "RM-2" }],
    });
    expect(gtFilter.rows.map((r) => r.code)).toEqual(["RM-10", "RM-20"]);

    const gteFilter = runInProcessTabularQuery(sheets, {
      sheet: "Items",
      filters: [{ column: "code", op: "gte", value: "RM-10" }],
    });
    expect(gteFilter.rows.map((r) => r.code)).toEqual(["RM-10", "RM-20"]);

    const ltFilter = runInProcessTabularQuery(sheets, {
      sheet: "Items",
      filters: [{ column: "code", op: "lt", value: "RM-10" }],
    });
    expect(ltFilter.rows.map((r) => r.code)).toEqual(["RM-2", "rm-1"]);

    const lteFilter = runInProcessTabularQuery(sheets, {
      sheet: "Items",
      filters: [{ column: "code", op: "lte", value: "RM-2" }],
    });
    expect(lteFilter.rows.map((r) => r.code)).toEqual(["RM-2", "rm-1"]);

    const inFilter = runInProcessTabularQuery(sheets, {
      sheet: "Items",
      filters: [{ column: "code", op: "in", value: ["RM-1", "rm-20"] }],
    });
    expect(inFilter.rows.map((r) => r.code)).toEqual(["rm-1", "RM-20"]);
  });

  it("reads cached .derived/*.parquet directly via read_parquet without stdin INSERTs and locks enable_external_access=false before user SQL", async () => {
    const pKey = tabularSheetParquetKey("docs/sales.xlsx", "Q4");
    expect(pKey).toMatch(/^\.derived\/docs\/sales\.xlsx\.[0-9a-f]{12}\.parquet$/);

    const execRunner = vi.fn().mockImplementation(async (_bin: string, _args: readonly string[], opts: { stdin?: string }) => {
      const sql = opts.stdin ?? "";
      // Handle COPY TO parquet export test
      const copyMatch = /COPY .+ TO '([^']+)' \(FORMAT PARQUET/i.exec(sql);
      if (copyMatch) {
        await writeFile(copyMatch[1]!, Buffer.from("PAR1-mock-parquet-bytes"));
        return { stdout: "", stderr: "" };
      }
      return {
        stdout: JSON.stringify([{ supplier: "Ромашка", total: 2000 }]),
        stderr: "",
      };
    });

    // 1. Export sheet to parquet
    const exported = await exportSheetToParquet(SHEETS[0]!, { execRunner });
    expect(exported?.toString("utf8")).toBe("PAR1-mock-parquet-bytes");

    // 2. Direct runDuckDbParquetQuery uses read_parquet, locks external access BEFORE user SQL, and sends 0 INSERT INTO rows
    execRunner.mockClear();
    const pqRes = await runDuckDbParquetQuery(
      exported!,
      "Q4",
      4,
      { sheet: "Q4", sql: "SELECT supplier, SUM(revenue) AS total FROM Q4 GROUP BY supplier" },
      { execRunner },
    );
    expect(pqRes.engine).toBe("duckdb");
    expect(pqRes.rows).toEqual([{ supplier: "Ромашка", total: 2000 }]);
    const pqStdin = execRunner.mock.calls[0]![2].stdin as string;
    expect(pqStdin).toContain("read_parquet(");
    expect(pqStdin).not.toContain("INSERT INTO");
    const lockIdx = pqStdin.indexOf("SET enable_external_access = false;");
    const userSqlIdx = pqStdin.indexOf("SELECT * FROM (SELECT supplier");
    expect(lockIdx).toBeGreaterThan(0);
    expect(userSqlIdx).toBeGreaterThan(lockIdx);

    // 3. executeTabularQuery prefers parquetCache when present and populates on miss
    const cacheMap = new Map<string, Uint8Array>();
    const parquetCache = {
      get: vi.fn(async (name: string) => cacheMap.get(name)),
      put: vi.fn(async (name: string, bytes: Uint8Array) => {
        cacheMap.set(name, bytes);
      }),
    };
    execRunner.mockClear();
    await executeTabularQuery(
      SHEETS,
      { sheet: "Q4", sql: "SELECT supplier, SUM(revenue) AS total FROM Q4 GROUP BY supplier" },
      { preferDuckDb: true, execRunner, parquetCache },
    );
    expect(parquetCache.put).toHaveBeenCalledTimes(1);
    expect(cacheMap.has("Q4")).toBe(true);

    // Second query hits cache -> read_parquet, 0 INSERT INTO
    execRunner.mockClear();
    await executeTabularQuery(
      SHEETS,
      { sheet: "Q4", sql: "SELECT supplier, SUM(revenue) AS total FROM Q4 GROUP BY supplier" },
      { preferDuckDb: true, execRunner, parquetCache },
    );
    expect(execRunner).toHaveBeenCalledTimes(1);
    expect((execRunner.mock.calls[0]![2].stdin as string)).toContain("read_parquet(");
    expect((execRunner.mock.calls[0]![2].stdin as string)).not.toContain("INSERT INTO");
  });
});

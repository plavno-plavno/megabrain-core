import { describe, expect, it, vi } from "vitest";
import type { ParsedTabularSheet } from "./tabular.js";
import {
  executeTabularQuery,
  runDuckDbTabularQuery,
  runInProcessTabularQuery,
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
});

/**
 * Read-only tabular query engine (`space-context-stage-4`, concept §§8, 9.2, 13.6).
 *
 * Supports two backends behind one contract:
 * 1. `DuckDbTabularEngine`: isolated `:memory:` DuckDB with `enable_external_access = false`,
 *    memory limit and 5s timeout when `duckdb` CLI is available (`MB_DUCKDB_BIN` or PATH).
 * 2. `InProcessTabularEngine`: deterministic zero-binary JS engine supporting structured AST
 *    (`select`, `filters`, `groupBy`, `aggregates`, `orderBy`, `limit`, `offset`) plus a safe
 *    read-only SQL `SELECT` subset — guaranteed fallback in every container and test suite.
 */
import { execFile as nodeExecFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ContextAnchor,
  TabularAggregate,
  TabularCellValue,
  TabularFilter,
  TabularOrderBy,
  TabularRow,
} from "@megabrain/contracts";
import type { ParsedTabularSheet } from "./tabular.js";

export class TabularQueryError extends Error {
  constructor(
    readonly code: "invalid_args" | "forbidden" | "not_found" | "timeout" | "failed",
    message: string,
  ) {
    super(message);
    this.name = "TabularQueryError";
  }
}

export interface TabularQuerySpec {
  readonly sheet?: string;
  readonly sql?: string;
  readonly select?: readonly string[];
  readonly filters?: readonly TabularFilter[];
  readonly groupBy?: readonly string[];
  readonly aggregates?: readonly TabularAggregate[];
  readonly orderBy?: readonly TabularOrderBy[];
  readonly limit?: number;
  readonly offset?: number;
}

export interface TabularQueryResult {
  readonly engine: "duckdb" | "in_process";
  readonly sheet: string;
  readonly columns: string[];
  readonly rows: TabularRow[];
  readonly totalMatched: number;
  readonly truncated: boolean;
  readonly anchor?: ContextAnchor;
}

export type ExecCommandRunner = (
  bin: string,
  args: readonly string[],
  opts: { readonly timeoutMs: number; readonly stdin: string },
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

const FORBIDDEN_SQL_KEYWORDS = new RegExp(
  "\\b(" +
    [
      "INSERT",
      "UPDATE",
      "DELETE",
      "DROP",
      "ALTER",
      "CREATE",
      "REPLACE",
      "MERGE",
      "TRUNCATE",
      "COPY",
      "ATTACH",
      "DETACH",
      "PRAGMA",
      "SET",
      "LOAD",
      "INSTALL",
      "EXPORT",
      "IMPORT",
      "CALL",
      "EXECUTE",
      "PREPARE",
      "GRANT",
      "REVOKE",
      "VACUUM",
      "CHECKPOINT",
      "READ_CSV",
      "READ_CSV_AUTO",
      "READ_PARQUET",
      "READ_JSON",
      "READ_JSON_AUTO",
      "READ_NDJSON",
      "READ_TEXT",
      "READ_BLOB",
      "PARQUET_SCAN",
      "CSV_SCAN",
      "GLOB",
      "HTTPFS",
      "SHELL",
      "SYSTEM",
      "PG_READ_FILE",
    ].join("|") +
    ")\\b",
  "i",
);

/**
 * Strictly validates that user/agent SQL is a single read-only `SELECT` (or `WITH ... SELECT`)
 * statement with zero DDL/DML/external-IO/filesystem access.
 */
export function validateReadOnlySql(rawSql: string): string {
  const trimmed = rawSql.trim().replace(/;+\s*$/, "");
  if (!trimmed) {
    throw new TabularQueryError("invalid_args", "SQL query must not be empty");
  }
  if (/--|\/\*/.test(trimmed)) {
    throw new TabularQueryError("forbidden", "SQL comments are not allowed in read-only tabular queries");
  }
  // Reject multiple statements (any semicolon outside single-quoted string literals)
  let inSingle = false;
  let strippedLiterals = "";
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (ch === "'") {
      if (inSingle && trimmed[i + 1] === "'") {
        i += 1;
        continue;
      }
      inSingle = !inSingle;
      strippedLiterals += " ";
      continue;
    }
    if (inSingle) continue;
    if (ch === ";") {
      throw new TabularQueryError("forbidden", "Multiple SQL statements are not allowed");
    }
    strippedLiterals += ch;
  }
  if (inSingle) {
    throw new TabularQueryError("invalid_args", "Unterminated string literal in SQL query");
  }
  if (!/^(?:SELECT|WITH)\b/i.test(strippedLiterals.trim())) {
    throw new TabularQueryError("forbidden", "Only read-only SELECT queries are permitted");
  }
  const forbidden = FORBIDDEN_SQL_KEYWORDS.exec(strippedLiterals);
  if (forbidden) {
    throw new TabularQueryError("forbidden", `Forbidden SQL operation: ${forbidden[1]!.toUpperCase()}`);
  }
  return trimmed;
}

const SCALAR_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function compareScalar(a: TabularCellValue | undefined, b: TabularCellValue | undefined): number {
  const aNull = a === null || a === undefined;
  const bNull = b === null || b === undefined;
  if (aNull && bNull) return 0;
  if (aNull) return 1;
  if (bNull) return -1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  const an = typeof a === "number" ? a : typeof a === "string" && a !== "" && Number.isFinite(Number(a)) ? Number(a) : NaN;
  const bn = typeof b === "number" ? b : typeof b === "string" && b !== "" && Number.isFinite(Number(b)) ? Number(b) : NaN;
  if (!Number.isNaN(an) && !Number.isNaN(bn)) return an - bn;
  return SCALAR_COLLATOR.compare(String(a), String(b));
}

function matchesFilter(row: TabularRow, f: TabularFilter): boolean {
  const actual = row[f.column] ?? null;
  switch (f.op) {
    case "is_null":
      return actual === null || actual === "";
    case "not_null":
      return actual !== null && actual !== "";
    case "in": {
      const list = Array.isArray(f.value) ? f.value : f.value !== undefined ? [f.value] : [];
      return list.some((v) => compareScalar(actual, v) === 0);
    }
    case "contains": {
      if (actual === null || f.value === undefined || Array.isArray(f.value)) return false;
      return String(actual).toLowerCase().includes(String(f.value).toLowerCase());
    }
    case "starts_with": {
      if (actual === null || f.value === undefined || Array.isArray(f.value)) return false;
      return String(actual).toLowerCase().startsWith(String(f.value).toLowerCase());
    }
    case "eq":
      if (Array.isArray(f.value)) return false;
      return compareScalar(actual, f.value ?? null) === 0;
    case "ne":
      if (Array.isArray(f.value)) return false;
      return compareScalar(actual, f.value ?? null) !== 0;
    case "gt":
      if (actual === null || f.value === undefined || Array.isArray(f.value) || f.value === null) return false;
      return compareScalar(actual, f.value) > 0;
    case "gte":
      if (actual === null || f.value === undefined || Array.isArray(f.value) || f.value === null) return false;
      return compareScalar(actual, f.value) >= 0;
    case "lt":
      if (actual === null || f.value === undefined || Array.isArray(f.value) || f.value === null) return false;
      return compareScalar(actual, f.value) < 0;
    case "lte":
      if (actual === null || f.value === undefined || Array.isArray(f.value) || f.value === null) return false;
      return compareScalar(actual, f.value) <= 0;
  }
}

function roundClean(n: number): number {
  return Math.round(n * 1_000_000) / 1_000_000;
}

function computeAggregate(rows: readonly TabularRow[], agg: TabularAggregate): TabularCellValue {
  if (agg.fn === "count") {
    if (!agg.column || agg.column === "*") return rows.length;
    return rows.filter((r) => r[agg.column!] !== null && r[agg.column!] !== undefined && r[agg.column!] !== "").length;
  }
  const col = agg.column;
  if (!col) return null;
  const nums: number[] = [];
  const rawVals: TabularCellValue[] = [];
  for (const r of rows) {
    const v = r[col];
    if (v === null || v === undefined || v === "") continue;
    rawVals.push(v);
    const n = typeof v === "number" ? v : Number(v);
    if (Number.isFinite(n)) nums.push(n);
  }
  if (agg.fn === "sum") {
    if (nums.length === 0) return null;
    return roundClean(nums.reduce((a, b) => a + b, 0));
  }
  if (agg.fn === "avg") {
    if (nums.length === 0) return null;
    return roundClean(nums.reduce((a, b) => a + b, 0) / nums.length);
  }
  if (agg.fn === "min") {
    if (rawVals.length === 0) return null;
    return rawVals.reduce((best, cur) => (compareScalar(cur, best) < 0 ? cur : best));
  }
  if (agg.fn === "max") {
    if (rawVals.length === 0) return null;
    return rawVals.reduce((best, cur) => (compareScalar(cur, best) > 0 ? cur : best));
  }
  return null;
}

function stripIdentQuotes(ident: string): string {
  const t = ident.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("`") && t.endsWith("`"))) {
    return t.slice(1, -1).replace(/""/g, '"');
  }
  return t;
}

function parseSqlLiteral(raw: string): TabularCellValue {
  const t = raw.trim();
  if (/^null$/i.test(t)) return null;
  if (/^true$/i.test(t)) return true;
  if (/^false$/i.test(t)) return false;
  if (t.startsWith("'") && t.endsWith("'")) return t.slice(1, -1).replace(/''/g, "'");
  const n = Number(t);
  if (t !== "" && Number.isFinite(n)) return n;
  return t;
}

/**
 * Compiles a safe read-only single-table `SELECT` statement into a structured `TabularQuerySpec`
 * for `InProcessTabularEngine` when DuckDB CLI is unavailable.
 */
function compileSimpleSqlToSpec(sql: string, fallbackSheet?: string): TabularQuerySpec {
  const m =
    /^SELECT\s+([\s\S]+?)\s+FROM\s+("[^"]+"|`[^`]+`|[^\s,]+)(?:\s+WHERE\s+([\s\S]+?))?(?:\s+GROUP\s+BY\s+([\s\S]+?))?(?:\s+ORDER\s+BY\s+([\s\S]+?))?(?:\s+LIMIT\s+(\d+))?(?:\s+OFFSET\s+(\d+))?$/i.exec(
      sql,
    );
  if (!m) {
    throw new TabularQueryError(
      "invalid_args",
      "SQL query requires DuckDB or standard single-table SELECT ... FROM <sheet> [WHERE ...] [GROUP BY ...] [ORDER BY ...] [LIMIT n]",
    );
  }
  const selectClause = m[1]!.trim();
  const fromTable = stripIdentQuotes(m[2]!);
  const whereClause = m[3]?.trim();
  const groupByClause = m[4]?.trim();
  const orderByClause = m[5]?.trim();
  const limit = m[6] ? Number.parseInt(m[6], 10) : undefined;
  const offset = m[7] ? Number.parseInt(m[7], 10) : undefined;

  const select: string[] = [];
  const aggregates: TabularAggregate[] = [];
  if (selectClause !== "*") {
    for (const part of selectClause.split(",").map((s) => s.trim()).filter(Boolean)) {
      const aggMatch = /^(COUNT|SUM|AVG|MIN|MAX)\s*\(\s*(\*|[^)]+)\s*\)(?:\s+AS\s+("[^"]+"|[a-zA-Z0-9_]+))?$/i.exec(part);
      if (aggMatch) {
        const fn = aggMatch[1]!.toLowerCase() as TabularAggregate["fn"];
        const colRaw = aggMatch[2]!.trim();
        const col = colRaw === "*" ? undefined : stripIdentQuotes(colRaw);
        const alias = aggMatch[3] ? stripIdentQuotes(aggMatch[3]) : `${fn}_${col ?? "all"}`;
        aggregates.push({ fn, ...(col ? { column: col } : {}), as: alias });
      } else {
        const aliasMatch = /^("[^"]+"|`[^`]+`|[^\s]+)(?:\s+AS\s+("[^"]+"|[a-zA-Z0-9_]+))?$/i.exec(part);
        if (aliasMatch) select.push(stripIdentQuotes(aliasMatch[1]!));
      }
    }
  }

  const filters: TabularFilter[] = [];
  if (whereClause) {
    for (const cond of whereClause.split(/\s+AND\s+/i)) {
      const c = cond.trim();
      if (!c) continue;
      const isNullMatch = /^("[^"]+"|[a-zA-Z0-9_.\u0400-\u04FF-]+)\s+IS\s+(NOT\s+)?NULL$/i.exec(c);
      if (isNullMatch) {
        filters.push({ column: stripIdentQuotes(isNullMatch[1]!), op: isNullMatch[2] ? "not_null" : "is_null" });
        continue;
      }
      const likeMatch = /^("[^"]+"|[a-zA-Z0-9_.\u0400-\u04FF-]+)\s+I?LIKE\s+'([^']*)'$/i.exec(c);
      if (likeMatch) {
        const pattern = likeMatch[2]!;
        const cleaned = pattern.replace(/^%+/, "").replace(/%+$/, "");
        filters.push({
          column: stripIdentQuotes(likeMatch[1]!),
          op: !pattern.startsWith("%") && pattern.endsWith("%") ? "starts_with" : "contains",
          value: cleaned,
        });
        continue;
      }
      const cmpMatch = /^("[^"]+"|[a-zA-Z0-9_.\u0400-\u04FF-]+)\s*(=|!=|<>|>=|<=|>|<)\s*([\s\S]+)$/.exec(c);
      if (!cmpMatch) {
        throw new TabularQueryError("invalid_args", `Unsupported WHERE predicate in fallback engine: ${c}`);
      }
      const opMap: Record<string, TabularFilter["op"]> = {
        "=": "eq",
        "!=": "ne",
        "<>": "ne",
        ">": "gt",
        ">=": "gte",
        "<": "lt",
        "<=": "lte",
      };
      filters.push({
        column: stripIdentQuotes(cmpMatch[1]!),
        op: opMap[cmpMatch[2]!]!,
        value: parseSqlLiteral(cmpMatch[3]!),
      });
    }
  }

  const groupBy = groupByClause
    ? groupByClause.split(",").map((g) => stripIdentQuotes(g)).filter(Boolean)
    : undefined;

  const orderBy: TabularOrderBy[] | undefined = orderByClause
    ? orderByClause.split(",").map((part) => {
        const p = part.trim().split(/\s+/);
        const col = stripIdentQuotes(p[0]!);
        const dir = p[1]?.toLowerCase() === "desc" ? "desc" : "asc";
        return { column: col, direction: dir };
      })
    : undefined;

  return {
    sheet: fallbackSheet ?? (fromTable === "data" || fromTable === "sheet" ? undefined : fromTable),
    ...(select.length > 0 ? { select } : {}),
    ...(filters.length > 0 ? { filters } : {}),
    ...(groupBy?.length ? { groupBy } : {}),
    ...(aggregates.length > 0 ? { aggregates } : {}),
    ...(orderBy?.length ? { orderBy } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(offset !== undefined ? { offset } : {}),
  };
}

function selectSheet(sheets: readonly ParsedTabularSheet[], requested?: string): ParsedTabularSheet {
  if (sheets.length === 0) {
    throw new TabularQueryError("not_found", "Tabular file contains no sheets");
  }
  if (!requested) return sheets[0]!;
  const exact = sheets.find((s) => s.name === requested);
  if (exact) return exact;
  const ci = sheets.find((s) => s.name.toLowerCase() === requested.toLowerCase());
  if (ci) return ci;
  throw new TabularQueryError("not_found", `Sheet "${requested}" not found`);
}

/** Deterministic in-process query engine (zero external binaries; tracks exact 1-based row numbers). */
export function runInProcessTabularQuery(
  sheets: readonly ParsedTabularSheet[],
  rawSpec: TabularQuerySpec,
): TabularQueryResult {
  const spec = rawSpec.sql
    ? compileSimpleSqlToSpec(validateReadOnlySql(rawSpec.sql), rawSpec.sheet)
    : rawSpec;

  const targetSheet = selectSheet(sheets, spec.sheet);
  const filters = spec.filters ?? [];
  const limit = Math.min(Math.max(spec.limit ?? 50, 1), 200);
  const offset = Math.max(spec.offset ?? 0, 0);

  // Preserve 1-based row numbers (row 1 = first data row under header)
  const matched: Array<{ readonly rowNum: number; readonly row: TabularRow }> = [];
  for (let i = 0; i < targetSheet.rows.length; i += 1) {
    const row = targetSheet.rows[i]!;
    if (filters.every((f) => matchesFilter(row, f))) {
      matched.push({ rowNum: i + 1, row });
    }
  }

  const groupBy = spec.groupBy ?? [];
  const aggregates = spec.aggregates ?? [];
  const isGrouped = groupBy.length > 0 || aggregates.length > 0;

  let resultColumns: string[];
  let resultRows: Array<{ readonly rowNum?: number; readonly row: TabularRow }>;

  if (isGrouped) {
    const buckets = new Map<string, { readonly keyRow: TabularRow; readonly items: TabularRow[] }>();
    if (groupBy.length === 0) {
      buckets.set("__all__", { keyRow: {}, items: matched.map((m) => m.row) });
    } else {
      for (const m of matched) {
        const keyParts = groupBy.map((g) => JSON.stringify(m.row[g] ?? null));
        const key = keyParts.join("\0");
        let b = buckets.get(key);
        if (!b) {
          const keyRow: TabularRow = {};
          for (const g of groupBy) keyRow[g] = m.row[g] ?? null;
          b = { keyRow, items: [] };
          buckets.set(key, b);
        }
        b.items.push(m.row);
      }
    }

    resultColumns = [...groupBy, ...aggregates.map((a) => a.as)];
    resultRows = [];
    for (const b of buckets.values()) {
      const rec: TabularRow = { ...b.keyRow };
      for (const agg of aggregates) {
        rec[agg.as] = computeAggregate(b.items, agg);
      }
      resultRows.push({ row: rec });
    }
  } else {
    resultColumns = spec.select?.length
      ? spec.select.filter((c) => targetSheet.columns.includes(c))
      : [...targetSheet.columns];
    if (resultColumns.length === 0) resultColumns = [...targetSheet.columns];
    resultRows = matched.map((m) => {
      const rec: TabularRow = {};
      for (const col of resultColumns) rec[col] = m.row[col] ?? null;
      return { rowNum: m.rowNum, row: rec };
    });
  }

  const orderBy = spec.orderBy ?? [];
  if (orderBy.length > 0) {
    resultRows.sort((a, b) => {
      for (const o of orderBy) {
        const cmp = compareScalar(a.row[o.column], b.row[o.column]);
        if (cmp !== 0) return o.direction === "desc" ? -cmp : cmp;
      }
      return 0;
    });
  }

  const totalMatched = resultRows.length;
  const page = resultRows.slice(offset, offset + limit);
  const truncated = offset + page.length < totalMatched;

  let rowStart: number | undefined;
  let rowEnd: number | undefined;
  if (!isGrouped && page.length > 0) {
    const nums = page.map((p) => p.rowNum).filter((n): n is number => n !== undefined);
    if (nums.length > 0) {
      rowStart = Math.min(...nums);
      rowEnd = Math.max(...nums);
    }
  } else if (matched.length > 0) {
    rowStart = matched[0]!.rowNum;
    rowEnd = matched[matched.length - 1]!.rowNum;
  }

  const highlightCol =
    spec.aggregates?.[0]?.column ??
    spec.filters?.[0]?.column ??
    spec.select?.[0];

  const anchor: ContextAnchor | undefined =
    rowStart !== undefined
      ? {
          kind: "table",
          sheet: targetSheet.name,
          rowStart,
          ...(rowEnd !== undefined ? { rowEnd } : {}),
          ...(highlightCol && targetSheet.columns.includes(highlightCol) ? { col: highlightCol } : {}),
        }
      : { kind: "table", sheet: targetSheet.name };

  return {
    engine: "in_process",
    sheet: targetSheet.name,
    columns: resultColumns,
    rows: page.map((p) => p.row),
    totalMatched,
    truncated,
    anchor,
  };
}

function sqlStringLiteral(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

function sqlIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function defaultExecRunner(
  bin: string,
  args: readonly string[],
  opts: { readonly timeoutMs: number; readonly stdin: string },
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = nodeExecFile(
      bin,
      [...args],
      { timeout: opts.timeoutMs, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          reject(err);
          return;
        }
        resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      },
    );
    child.stdin?.end(opts.stdin);
  });
}

function sqlValueForDuckDb(v: TabularCellValue | undefined): string {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "NULL";
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  return sqlStringLiteral(v);
}

function inferDuckDbType(column: string, rows: readonly TabularRow[]): "BIGINT" | "DOUBLE" | "BOOLEAN" | "VARCHAR" {
  let seen = 0;
  let allInt = true;
  let allNum = true;
  let allBool = true;
  for (const r of rows) {
    const v = r[column];
    if (v === null || v === undefined || v === "") continue;
    seen += 1;
    if (typeof v !== "number") {
      allInt = false;
      allNum = false;
    } else if (!Number.isInteger(v)) {
      allInt = false;
    }
    if (typeof v !== "boolean") allBool = false;
  }
  if (seen === 0) return "VARCHAR";
  if (allBool) return "BOOLEAN";
  if (allInt) return "BIGINT";
  if (allNum) return "DOUBLE";
  return "VARCHAR";
}

/**
 * Isolated read-only DuckDB query runner (`:memory:`, `enable_external_access = false`,
 * memory cap 256MB, 5s timeout). Never exposes host files or network to SQL.
 */
export async function runDuckDbTabularQuery(
  sheets: readonly ParsedTabularSheet[],
  spec: TabularQuerySpec,
  opts?: {
    readonly duckdbBin?: string;
    readonly timeoutMs?: number;
    readonly execRunner?: ExecCommandRunner;
  },
): Promise<TabularQueryResult> {
  if (!spec.sql) {
    throw new TabularQueryError("invalid_args", "DuckDB engine requires validated SQL");
  }
  const cleanSql = validateReadOnlySql(spec.sql);
  const targetSheet = selectSheet(sheets, spec.sheet);
  const limit = Math.min(Math.max(spec.limit ?? 50, 1), 200);
  const bin = opts?.duckdbBin ?? process.env.MB_DUCKDB_BIN ?? "duckdb";
  const timeoutMs = opts?.timeoutMs ?? 5_000;
  const runner = opts?.execRunner ?? defaultExecRunner;

  // Build in-memory table DDL + VALUES inside `:memory:` before locking down external access.
  const colDefs = targetSheet.columns
    .map((c) => `${sqlIdent(c)} ${inferDuckDbType(c, targetSheet.rows)}`)
    .join(", ");
  const tableName = sqlIdent(targetSheet.name);
  const lines: string[] = [
    "SET memory_limit = '256MB';",
    "SET threads = 2;",
    "SET enable_external_access = false;",
    `CREATE TEMP TABLE ${tableName} (${colDefs || '"_empty" VARCHAR'});`,
    `CREATE TEMP VIEW data AS SELECT * FROM ${tableName};`,
    `CREATE TEMP VIEW sheet AS SELECT * FROM ${tableName};`,
  ];

  // Batch inserts (up to 500 rows per INSERT for speed)
  const batchSize = 500;
  for (let i = 0; i < targetSheet.rows.length; i += batchSize) {
    const batch = targetSheet.rows.slice(i, i + batchSize);
    if (targetSheet.columns.length === 0) continue;
    const tuples = batch.map(
      (r) => `(${targetSheet.columns.map((c) => sqlValueForDuckDb(r[c])).join(", ")})`,
    );
    lines.push(`INSERT INTO ${tableName} VALUES ${tuples.join(", ")};`);
  }
  lines.push(`SELECT * FROM (${cleanSql}) AS _mb_q LIMIT ${limit + 1};`);

  let stdout: string;
  try {
    const res = await runner(bin, [":memory:", "-json", "-noheader"], {
      timeoutMs,
      stdin: lines.join("\n"),
    });
    stdout = res.stdout.trim();
  } catch (e) {
    const err = e as NodeJS.ErrnoException & { killed?: boolean };
    if (err.killed) {
      throw new TabularQueryError("timeout", "DuckDB query timed out");
    }
    throw e;
  }

  let parsedRows: TabularRow[] = [];
  if (stdout) {
    const raw = JSON.parse(stdout) as unknown;
    if (Array.isArray(raw)) {
      parsedRows = raw.map((item) => {
        const out: TabularRow = {};
        if (item && typeof item === "object") {
          for (const [k, v] of Object.entries(item as Record<string, unknown>)) {
            if (v === null || v === undefined) out[k] = null;
            else if (typeof v === "number" || typeof v === "boolean" || typeof v === "string") out[k] = v;
            else out[k] = String(v);
          }
        }
        return out;
      });
    }
  }

  const truncated = parsedRows.length > limit;
  const page = truncated ? parsedRows.slice(0, limit) : parsedRows;
  const columns = page[0] ? Object.keys(page[0]) : [...targetSheet.columns];

  return {
    engine: "duckdb",
    sheet: targetSheet.name,
    columns,
    rows: page,
    totalMatched: page.length,
    truncated,
    anchor: {
      kind: "table",
      sheet: targetSheet.name,
      rowStart: 1,
      rowEnd: Math.max(1, targetSheet.totalRows),
    },
  };
}

export interface ParquetCache {
  get(sheetName: string): Promise<Uint8Array | undefined>;
  put?(sheetName: string, parquetBytes: Uint8Array): Promise<void>;
}

/** Deterministic `.derived/{path}.{sheetHash}.parquet` relative key for a tabular sheet. */
export function tabularSheetParquetKey(path: string, sheetName: string): string {
  const sheetHash = createHash("sha256").update(sheetName, "utf8").digest("hex").slice(0, 12);
  return `.derived/${path}.${sheetHash}.parquet`;
}

function parseDuckDbJsonRows(stdout: string): TabularRow[] {
  if (!stdout) return [];
  const raw = JSON.parse(stdout) as unknown;
  if (!Array.isArray(raw)) return [];
  return raw.map((item) => {
    const out: TabularRow = {};
    if (item && typeof item === "object") {
      for (const [k, v] of Object.entries(item as Record<string, unknown>)) {
        if (v === null || v === undefined) out[k] = null;
        else if (typeof v === "number" || typeof v === "boolean" || typeof v === "string") out[k] = v;
        else out[k] = String(v);
      }
    }
    return out;
  });
}

function sqlLiteralPath(p: string): string {
  return `'${p.replace(/'/g, "''")}'`;
}

/**
 * Exports a parsed tabular sheet to a compressed Parquet buffer using DuckDB CLI inside an isolated temp dir.
 * Returns `null` when DuckDB binary is not installed (`ENOENT`).
 */
export async function exportSheetToParquet(
  sheet: ParsedTabularSheet,
  opts?: {
    readonly duckdbBin?: string;
    readonly timeoutMs?: number;
    readonly execRunner?: ExecCommandRunner;
  },
): Promise<Buffer | null> {
  if (sheet.columns.length === 0) return null;
  const bin = opts?.duckdbBin ?? process.env.MB_DUCKDB_BIN ?? "duckdb";
  const timeoutMs = opts?.timeoutMs ?? 10_000;
  const runner = opts?.execRunner ?? defaultExecRunner;
  const dir = await mkdtemp(join(tmpdir(), "mb-parquet-exp-"));
  const outPath = join(dir, "sheet.parquet");
  try {
    const colDefs = sheet.columns
      .map((c) => `${sqlIdent(c)} ${inferDuckDbType(c, sheet.rows)}`)
      .join(", ");
    const tableName = sqlIdent(sheet.name);
    const lines: string[] = [
      "SET memory_limit = '256MB';",
      "SET threads = 2;",
      `CREATE TEMP TABLE ${tableName} (${colDefs});`,
    ];
    const batchSize = 500;
    for (let i = 0; i < sheet.rows.length; i += batchSize) {
      const batch = sheet.rows.slice(i, i + batchSize);
      const tuples = batch.map(
        (r) => `(${sheet.columns.map((c) => sqlValueForDuckDb(r[c])).join(", ")})`,
      );
      lines.push(`INSERT INTO ${tableName} VALUES ${tuples.join(", ")};`);
    }
    lines.push(`COPY ${tableName} TO ${sqlLiteralPath(outPath)} (FORMAT PARQUET, COMPRESSION ZSTD);`);
    await runner(bin, [":memory:"], { timeoutMs, stdin: lines.join("\n") });
    return await readFile(outPath);
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    if (err.code === "ENOENT" || /ENOENT|not found/i.test(err.message ?? "")) {
      return null;
    }
    return null;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Runs a validated read-only SQL query directly against a cached `.derived/*.parquet` buffer inside an isolated temp dir,
 * locking `SET enable_external_access = false` immediately after loading the Parquet file and before executing user SQL.
 */
export async function runDuckDbParquetQuery(
  parquetBytes: Uint8Array,
  sheetName: string,
  totalRows: number,
  spec: TabularQuerySpec,
  opts?: {
    readonly duckdbBin?: string;
    readonly timeoutMs?: number;
    readonly execRunner?: ExecCommandRunner;
    readonly fallbackColumns?: readonly string[];
  },
): Promise<TabularQueryResult> {
  if (!spec.sql) {
    throw new TabularQueryError("invalid_args", "DuckDB engine requires validated SQL");
  }
  const cleanSql = validateReadOnlySql(spec.sql);
  const limit = Math.min(Math.max(spec.limit ?? 50, 1), 200);
  const bin = opts?.duckdbBin ?? process.env.MB_DUCKDB_BIN ?? "duckdb";
  const timeoutMs = opts?.timeoutMs ?? 5_000;
  const runner = opts?.execRunner ?? defaultExecRunner;
  const dir = await mkdtemp(join(tmpdir(), "mb-parquet-q-"));
  const filePath = join(dir, "data.parquet");
  try {
    await writeFile(filePath, parquetBytes);
    const tableName = sqlIdent(sheetName);
    const lines = [
      "SET memory_limit = '256MB';",
      "SET threads = 2;",
      `CREATE TEMP TABLE ${tableName} AS SELECT * FROM read_parquet(${sqlLiteralPath(filePath)});`,
      `CREATE TEMP VIEW data AS SELECT * FROM ${tableName};`,
      `CREATE TEMP VIEW sheet AS SELECT * FROM ${tableName};`,
      "SET enable_external_access = false;",
      `SELECT * FROM (${cleanSql}) AS _mb_q LIMIT ${limit + 1};`,
    ];
    let stdout: string;
    try {
      const res = await runner(bin, [":memory:", "-json", "-noheader"], {
        timeoutMs,
        stdin: lines.join("\n"),
      });
      stdout = res.stdout.trim();
    } catch (e) {
      const err = e as NodeJS.ErrnoException & { killed?: boolean };
      if (err.killed) {
        throw new TabularQueryError("timeout", "DuckDB query timed out");
      }
      throw e;
    }
    const parsedRows = parseDuckDbJsonRows(stdout);
    const truncated = parsedRows.length > limit;
    const page = truncated ? parsedRows.slice(0, limit) : parsedRows;
    const columns = page[0] ? Object.keys(page[0]) : [...(opts?.fallbackColumns ?? [])];
    return {
      engine: "duckdb",
      sheet: sheetName,
      columns,
      rows: page,
      totalMatched: page.length,
      truncated,
      anchor: {
        kind: "table",
        sheet: sheetName,
        rowStart: 1,
        rowEnd: Math.max(1, totalRows),
      },
    };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Unified hybrid query entrypoint: tries isolated DuckDB (preferring cached `.derived/*.parquet` when available)
 * when `sql` is supplied and DuckDB is configured/present, otherwise executes deterministically via `InProcessTabularEngine`.
 */
export async function executeTabularQuery(
  sheets: readonly ParsedTabularSheet[],
  spec: TabularQuerySpec,
  opts?: {
    readonly duckdbBin?: string;
    readonly preferDuckDb?: boolean;
    readonly timeoutMs?: number;
    readonly execRunner?: ExecCommandRunner;
    readonly parquetCache?: ParquetCache;
  },
): Promise<TabularQueryResult> {
  if (spec.sql) {
    validateReadOnlySql(spec.sql);
  }
  const tryDuckDb = Boolean(spec.sql && (opts?.preferDuckDb || opts?.execRunner || process.env.MB_DUCKDB_BIN));
  if (tryDuckDb) {
    try {
      if (opts?.parquetCache) {
        const targetSheet = selectSheet(sheets, spec.sheet);
        const cached = await opts.parquetCache.get(targetSheet.name).catch(() => undefined);
        if (cached && cached.byteLength > 0) {
          return await runDuckDbParquetQuery(cached, targetSheet.name, targetSheet.totalRows, spec, {
            ...opts,
            fallbackColumns: targetSheet.columns,
          });
        }
        const res = await runDuckDbTabularQuery(sheets, spec, opts);
        if (opts.parquetCache.put) {
          const exported = await exportSheetToParquet(targetSheet, opts).catch(() => null);
          if (exported) {
            await opts.parquetCache.put(targetSheet.name, exported).catch(() => undefined);
          }
        }
        return res;
      }
      return await runDuckDbTabularQuery(sheets, spec, opts);
    } catch (e) {
      if (e instanceof TabularQueryError) throw e;
      const err = e as NodeJS.ErrnoException;
      if (err.code !== "ENOENT") {
        // Only fall back when DuckDB binary is not installed; surface real SQL syntax/runtime errors.
        if (!/ENOENT|not found/i.test(err.message ?? "")) {
          throw new TabularQueryError("failed", `DuckDB query failed: ${err.message}`);
        }
      }
    }
  }
  return runInProcessTabularQuery(sheets, spec);
}

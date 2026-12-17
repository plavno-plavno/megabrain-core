/**
 * Shared tabular parser, schema profiler, and preview builder for `.xlsx`, `.csv`, and `.tsv`
 * (`space-context-stage-4`, concept §§8, 12).
 *
 * Reused across `@megabrain/space`, `@megabrain/activities` (`page.load_data@1`, `context.query@1`),
 * and `@megabrain/worker` (`IngestWorkflow`).
 */
import ExcelJS from "exceljs";
import {
  isTabularPath,
  type ContextBlock,
  type ContextBlocksDocument,
  type ContextTableColumnProfile,
  type ContextTablePreviewResponse,
  type ContextTableSchemaDocument,
  type ContextTableSheetProfile,
  type TabularCellValue,
  type TabularColumnType,
  type TabularFormat,
  type TabularRow,
} from "@megabrain/contracts";
import { MAX_INDEX_TEXT_BYTES, truncateUtf8Bytes } from "./text-extract.js";

export { isTabularPath };

/** Maximum binary size accepted for tabular parsing (25 MiB). */
export const MAX_TABULAR_BYTES = 25 * 1024 * 1024;
/** Maximum worksheets parsed from a single workbook. */
export const MAX_TABULAR_SHEETS = 50;
/** Maximum data rows parsed per sheet to bound worker memory. */
export const MAX_TABULAR_ROWS_PER_SHEET = 100_000;
/** Maximum preview rows returned to desktop clients per sheet. */
export const MAX_TABULAR_PREVIEW_ROWS = 500;
/** Maximum columns parsed per sheet. */
export const MAX_TABULAR_COLUMNS = 500;

const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04] as const; // PK..
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const NUMERIC_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

export class TabularParseError extends Error {
  constructor(
    readonly code: "too_large" | "invalid_tabular" | "unsupported",
    message: string,
  ) {
    super(message);
    this.name = "TabularParseError";
  }
}

export interface ParsedTabularSheet {
  readonly name: string;
  readonly columns: string[];
  readonly rows: TabularRow[];
  readonly totalRows: number;
  readonly truncated: boolean;
}

export interface ParsedTabularWorkbook {
  readonly format: TabularFormat;
  readonly sheets: ParsedTabularSheet[];
  readonly truncated: boolean;
}

export interface ParsedCsvResult {
  readonly delimiter: "," | ";" | "\t";
  readonly columns: string[];
  /** String-valued rows for backwards-compatible consumers (`page.load_data@1`). */
  readonly rows: Record<string, string>[];
  /** Type-coerced rows for profiling and structured queries. */
  readonly typedRows: TabularRow[];
  readonly totalRows: number;
  readonly truncated: boolean;
}

function startsWithMagic(bytes: Uint8Array, magic: readonly number[]): boolean {
  if (bytes.byteLength < magic.length) return false;
  for (let i = 0; i < magic.length; i += 1) {
    if (bytes[i] !== magic[i]) return false;
  }
  return true;
}

function fileExtension(path: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot) : "";
}

function fileNameFromPath(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash >= 0 ? path.slice(slash + 1) : path;
}

export function detectTabularFormat(path: string, mediaType?: string): TabularFormat | undefined {
  const ext = fileExtension(path);
  if (ext === ".xlsx") return "xlsx";
  if (ext === ".tsv") return "tsv";
  if (ext === ".csv") return "csv";
  const m = (mediaType ?? "").toLowerCase();
  if (m.includes("spreadsheetml.sheet")) return "xlsx";
  if (m.includes("tab-separated-values")) return "tsv";
  if (m.includes("text/csv")) return "csv";
  return undefined;
}

/** Auto-detects delimiter (`,` / `;` / `\t`) across up to 5 non-empty lines while respecting quoted cells. */
export function detectCsvDelimiter(text: string): "," | ";" | "\t" {
  const clean = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const candidates: readonly ("," | ";" | "\t")[] = [",", ";", "\t"];
  const sampleLines: string[] = [];
  let inQuotes = false;
  let lineBuf = "";
  for (let i = 0; i < clean.length && sampleLines.length < 5; i += 1) {
    const ch = clean[i]!;
    if (ch === '"') {
      if (inQuotes && clean[i + 1] === '"') {
        lineBuf += '""';
        i += 1;
      } else {
        inQuotes = !inQuotes;
        lineBuf += ch;
      }
      continue;
    }
    if (!inQuotes && (ch === "\n" || ch === "\r")) {
      if (ch === "\r" && clean[i + 1] === "\n") i += 1;
      if (lineBuf.trim().length > 0) sampleLines.push(lineBuf);
      lineBuf = "";
      continue;
    }
    lineBuf += ch;
  }
  if (sampleLines.length < 5 && lineBuf.trim().length > 0) sampleLines.push(lineBuf);
  if (sampleLines.length === 0) return ",";

  const countOutsideQuotes = (line: string, delim: string): number => {
    let q = false;
    let count = 0;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i]!;
      if (ch === '"') {
        if (q && line[i + 1] === '"') i += 1;
        else q = !q;
      } else if (!q && ch === delim) {
        count += 1;
      }
    }
    return count;
  };

  let bestDelim: "," | ";" | "\t" = ",";
  let bestScore = -1;
  for (const d of candidates) {
    const counts = sampleLines.map((l) => countOutsideQuotes(l, d));
    const first = counts[0] ?? 0;
    if (first === 0) continue;
    const consistent = counts.every((c) => c === first);
    const total = counts.reduce((a, b) => a + b, 0);
    const score = total + (consistent ? 1000 : 0);
    if (score > bestScore) {
      bestScore = score;
      bestDelim = d;
    }
  }
  return bestDelim;
}

/** Normalizes any ExcelJS or raw CSV cell value into a JSON-safe scalar `TabularCellValue`. */
export function coerceTabularCell(raw: unknown, parseStrings = false): TabularCellValue {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  if (typeof raw === "boolean") return raw;
  if (raw instanceof Date) {
    if (Number.isNaN(raw.getTime())) return null;
    const iso = raw.toISOString();
    return iso.endsWith("T00:00:00.000Z") ? iso.slice(0, 10) : iso;
  }
  if (typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if ("result" in obj) return coerceTabularCell(obj.result, parseStrings);
    if ("error" in obj) return null;
    if (Array.isArray(obj.richText)) {
      const joined = obj.richText
        .map((part) => (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : ""))
        .join("")
        .trim();
      return joined || null;
    }
    if (typeof obj.text === "string") return obj.text.trim() || null;
    if (typeof obj.hyperlink === "string") return obj.hyperlink.trim() || null;
    return String(raw).trim() || null;
  }
  const s = String(raw).trim();
  if (!s) return null;
  if (!parseStrings) return s;
  const low = s.toLowerCase();
  if (low === "true") return true;
  if (low === "false") return false;
  // Normalize Russian decimal comma when unambiguous (e.g. "18,4" -> 18.4, not "1,234,567")
  const normalizedNum = /^-?\d+,\d+$/.test(s) ? s.replace(",", ".") : s;
  if (NUMERIC_RE.test(normalizedNum)) {
    const n = Number(normalizedNum);
    if (Number.isFinite(n)) return n;
  }
  return s;
}

function deduplicateColumns(rawHeaders: readonly string[]): string[] {
  const seen = new Map<string, number>();
  return rawHeaders.slice(0, MAX_TABULAR_COLUMNS).map((raw, i) => {
    const base = (raw.trim() || `col_${i + 1}`).slice(0, 280);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return count === 0 ? base : `${base}_${count + 1}`;
  });
}

/** RFC-4180 CSV/TSV parser supporting quotes, escaped `""`, multiline cells, UTF-8 BOM, and `,`/`;`/`\t` auto-detection. */
export function parseCsvRows(
  text: string,
  opts?: { readonly delimiter?: "," | ";" | "\t"; readonly maxRows?: number },
): ParsedCsvResult {
  const clean = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const delimiter = opts?.delimiter ?? detectCsvDelimiter(clean);
  const maxRows = Math.min(opts?.maxRows ?? MAX_TABULAR_ROWS_PER_SHEET, MAX_TABULAR_ROWS_PER_SHEET);

  const lines: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i]!;
    if (inQuotes) {
      if (ch === '"' && clean[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && clean[i + 1] === "\n") i += 1;
      row.push(cell);
      if (row.some((c) => c.trim().length > 0)) lines.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  row.push(cell);
  if (row.some((c) => c.trim().length > 0)) lines.push(row);

  if (lines.length === 0) {
    return { delimiter, columns: [], rows: [], typedRows: [], totalRows: 0, truncated: false };
  }

  const columns = deduplicateColumns(lines[0]!);
  const totalRows = Math.max(0, lines.length - 1);
  const truncated = totalRows > maxRows;
  const slice = lines.slice(1, 1 + maxRows);

  const rows: Record<string, string>[] = [];
  const typedRows: TabularRow[] = [];
  for (const vals of slice) {
    const strRec: Record<string, string> = {};
    const typedRec: TabularRow = {};
    for (let idx = 0; idx < columns.length; idx += 1) {
      const col = columns[idx]!;
      const rawVal = (vals[idx] ?? "").trim();
      strRec[col] = rawVal;
      typedRec[col] = coerceTabularCell(rawVal, true);
    }
    rows.push(strRec);
    typedRows.push(typedRec);
  }

  return { delimiter, columns, rows, typedRows, totalRows, truncated };
}

/** Parses an `.xlsx` workbook into bounded, normalized sheets using ExcelJS. */
export async function parseXlsxSheets(
  bytes: Uint8Array,
  opts?: { readonly maxRows?: number; readonly maxSheets?: number },
): Promise<ParsedTabularWorkbook> {
  if (bytes.byteLength > MAX_TABULAR_BYTES) {
    throw new TabularParseError("too_large", `XLSX file exceeds maximum size of ${MAX_TABULAR_BYTES} bytes`);
  }
  if (!startsWithMagic(bytes, ZIP_MAGIC)) {
    throw new TabularParseError("invalid_tabular", "XLSX file does not have a valid ZIP header");
  }
  const maxRows = Math.min(opts?.maxRows ?? MAX_TABULAR_ROWS_PER_SHEET, MAX_TABULAR_ROWS_PER_SHEET);
  const maxSheets = Math.min(opts?.maxSheets ?? MAX_TABULAR_SHEETS, MAX_TABULAR_SHEETS);

  const wb = new ExcelJS.Workbook();
  const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  try {
    await wb.xlsx.load(ab);
  } catch (e) {
    throw new TabularParseError("invalid_tabular", `Failed to parse XLSX workbook: ${e instanceof Error ? e.message : String(e)}`);
  }

  const sheets: ParsedTabularSheet[] = [];
  let workbookTruncated = false;

  wb.eachSheet((ws) => {
    if (sheets.length >= maxSheets) {
      workbookTruncated = true;
      return;
    }
    const rawHeaderRow: string[] = [];
    let columns: string[] = [];
    const rows: TabularRow[] = [];
    let totalRows = 0;
    let sheetTruncated = false;
    let sawHeader = false;

    ws.eachRow({ includeEmpty: false }, (r) => {
      const vals = Array.isArray(r.values) ? r.values.slice(1) : [];
      const hasAnyValue = vals.some((v) => coerceTabularCell(v, false) !== null);
      if (!hasAnyValue) return;

      if (!sawHeader) {
        sawHeader = true;
        for (let i = 0; i < vals.length; i += 1) {
          const coerced = coerceTabularCell(vals[i], false);
          rawHeaderRow.push(coerced === null ? "" : String(coerced));
        }
        columns = deduplicateColumns(rawHeaderRow);
        return;
      }

      totalRows += 1;
      if (rows.length >= maxRows) {
        sheetTruncated = true;
        return;
      }
      const rec: TabularRow = {};
      for (let i = 0; i < columns.length; i += 1) {
        const col = columns[i]!;
        rec[col] = coerceTabularCell(vals[i], false);
      }
      rows.push(rec);
    });

    if (sheetTruncated) workbookTruncated = true;
    sheets.push({
      name: ws.name.trim().slice(0, 200) || `Sheet${sheets.length + 1}`,
      columns,
      rows,
      totalRows,
      truncated: sheetTruncated,
    });
  });

  return { format: "xlsx", sheets, truncated: workbookTruncated };
}

/** Backwards-compatible XLSX map helper shared with `page.load_data@1`. */
export async function parseXlsxBytes(
  bytes: Uint8Array,
): Promise<Record<string, { columns: string[]; rows: Record<string, unknown>[] }>> {
  const wb = await parseXlsxSheets(bytes);
  const out: Record<string, { columns: string[]; rows: Record<string, unknown>[] }> = {};
  for (const s of wb.sheets) {
    out[s.name] = { columns: s.columns, rows: s.rows };
  }
  return out;
}

/** Parses `.xlsx`, `.csv`, or `.tsv` bytes into a uniform `ParsedTabularWorkbook`. */
export async function parseTabularFile(
  path: string,
  bytes: Uint8Array,
  opts?: { readonly mediaType?: string; readonly maxRows?: number; readonly maxSheets?: number },
): Promise<ParsedTabularWorkbook> {
  if (bytes.byteLength > MAX_TABULAR_BYTES) {
    throw new TabularParseError("too_large", `Tabular file exceeds maximum size of ${MAX_TABULAR_BYTES} bytes`);
  }
  const format = detectTabularFormat(path, opts?.mediaType);
  if (!format) {
    throw new TabularParseError("unsupported", `Unsupported tabular file format for ${path}`);
  }
  if (format === "xlsx") {
    return parseXlsxSheets(bytes, opts);
  }
  const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  const parsed = parseCsvRows(text, {
    ...(format === "tsv" ? { delimiter: "\t" as const } : {}),
    ...(opts?.maxRows !== undefined ? { maxRows: opts.maxRows } : {}),
  });
  const baseName = fileNameFromPath(path).replace(/\.(csv|tsv)$/i, "").slice(0, 200) || "Data";
  return {
    format,
    sheets: [
      {
        name: baseName,
        columns: parsed.columns,
        rows: parsed.typedRows,
        totalRows: parsed.totalRows,
        truncated: parsed.truncated,
      },
    ],
    truncated: parsed.truncated,
  };
}

function inferColumnProfile(columnName: string, rows: readonly TabularRow[]): ContextTableColumnProfile {
  let nullCount = 0;
  let intCount = 0;
  let numCount = 0;
  let boolCount = 0;
  let dateCount = 0;
  let strCount = 0;
  let minNum: number | undefined;
  let maxNum: number | undefined;
  let minDate: string | undefined;
  let maxDate: string | undefined;
  const distinct = new Set<string>();

  for (const row of rows) {
    const val = row[columnName];
    if (val === null || val === undefined || val === "") {
      nullCount += 1;
      continue;
    }
    if (distinct.size < 1000) distinct.add(String(val));
    if (typeof val === "number") {
      numCount += 1;
      if (Number.isInteger(val)) intCount += 1;
      if (minNum === undefined || val < minNum) minNum = val;
      if (maxNum === undefined || val > maxNum) maxNum = val;
    } else if (typeof val === "boolean") {
      boolCount += 1;
    } else if (typeof val === "string") {
      if (ISO_DATE_RE.test(val)) {
        dateCount += 1;
        if (minDate === undefined || val < minDate) minDate = val;
        if (maxDate === undefined || val > maxDate) maxDate = val;
      } else {
        strCount += 1;
      }
    }
  }

  const nonNull = rows.length - nullCount;
  let type: TabularColumnType = "null";
  if (nonNull > 0) {
    if (numCount === nonNull) type = intCount === nonNull ? "integer" : "number";
    else if (boolCount === nonNull) type = "boolean";
    else if (dateCount === nonNull) type = "date";
    else if (strCount > 0 || numCount > 0 || dateCount > 0 || boolCount > 0) type = "string";
  }

  const min = type === "integer" || type === "number" ? minNum : type === "date" ? minDate : undefined;
  const max = type === "integer" || type === "number" ? maxNum : type === "date" ? maxDate : undefined;

  return {
    name: columnName,
    type,
    nullCount,
    distinctEstimate: distinct.size,
    ...(min !== undefined ? { min } : {}),
    ...(max !== undefined ? { max } : {}),
  };
}

/** Converts a cached `ContextTableSchemaDocument` into compact `ContextBlock[]` (`modality: "table_schema"`). */
export function tableSchemaDocumentToBlocks(schema: ContextTableSchemaDocument): ContextBlock[] {
  const blocks: ContextBlock[] = [];
  for (let i = 0; i < schema.sheets.length; i += 1) {
    const sheet = schema.sheets[i]!;
    const colLines = sheet.columns.map((c) => {
      const range = c.min !== undefined && c.max !== undefined ? ` [${c.min} .. ${c.max}]` : "";
      return `- ${c.name} (${c.type}${range})`;
    });
    const sampleLines = sheet.sampleRows.map((row, idx) => {
      const pairs = sheet.columns
        .slice(0, 12)
        .map((c) => `${c.name}=${row[c.name] === null || row[c.name] === undefined ? "" : String(row[c.name])}`)
        .join("; ");
      return `Строка ${idx + 1}: ${pairs}`;
    });
    const parts = [
      `Таблица: ${fileNameFromPath(schema.path)} (${schema.format.toUpperCase()})`,
      `Лист: ${sheet.name} (${sheet.rowCount} строк, ${sheet.columns.length} колонок)`,
      colLines.length > 0 ? `Колонки:\n${colLines.join("\n")}` : "Колонки: пусто",
      sampleLines.length > 0 ? `Примеры строк:\n${sampleLines.join("\n")}` : "",
    ].filter(Boolean);
    const text = parts.join("\n");
    blocks.push({
      blockIndex: blocks.length,
      parentId: `sheet:${sheet.name.slice(0, 120)}`,
      sectionPath: `Лист ${sheet.name}`.slice(0, 500),
      text,
      modality: "table_schema",
      anchor: {
        kind: "table",
        sheet: sheet.name,
        rowStart: 1,
        rowEnd: Math.max(1, sheet.rowCount),
      },
    });
  }
  return blocks;
}

/**
 * Profiles a tabular file (`.xlsx`/`.csv`/`.tsv`) into `.derived/{path}.schema.json` + compact
 * schema blocks (`modality: "table_schema"`), ensuring raw spreadsheet cells are NEVER cut into vector chunks.
 */
export async function profileTabularFile(input: {
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly sha256: string;
  readonly mediaType?: string;
}): Promise<{
  readonly title: string;
  readonly schemaDoc: ContextTableSchemaDocument;
  readonly blocksDoc: ContextBlocksDocument;
  readonly derivedText: string;
}> {
  const parsed = await parseTabularFile(input.path, input.bytes, { mediaType: input.mediaType });
  const sheetProfiles: ContextTableSheetProfile[] = parsed.sheets.map((s) => ({
    name: s.name,
    rowCount: s.totalRows,
    columns: s.columns.map((col) => inferColumnProfile(col, s.rows)),
    sampleRows: s.rows.slice(0, 5),
  }));

  const schemaDoc: ContextTableSchemaDocument = {
    version: 1,
    path: input.path,
    format: parsed.format,
    sha256: input.sha256,
    sheets: sheetProfiles,
    truncated: parsed.truncated,
  };
  const blocks = tableSchemaDocumentToBlocks(schemaDoc);
  const mediaType =
    input.mediaType ??
    (parsed.format === "xlsx"
      ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      : parsed.format === "tsv"
        ? "text/tab-separated-values"
        : "text/csv");

  const blocksDoc: ContextBlocksDocument = {
    version: 1,
    path: input.path,
    mediaType,
    sha256: input.sha256,
    blocks,
  };

  const derivedText = truncateUtf8Bytes(
    blocks.map((b) => b.text).join("\n\n"),
    MAX_INDEX_TEXT_BYTES,
  ).text;

  return {
    title: fileNameFromPath(input.path),
    schemaDoc,
    blocksDoc,
    derivedText,
  };
}

/** Builds a bounded client preview payload (`<= 500` rows per sheet) for WS `context.table.result`. */
export async function buildTablePreview(
  path: string,
  bytes: Uint8Array,
  opts?: { readonly mediaType?: string; readonly maxRowsPerSheet?: number },
): Promise<ContextTablePreviewResponse> {
  const limit = Math.min(opts?.maxRowsPerSheet ?? MAX_TABULAR_PREVIEW_ROWS, MAX_TABULAR_PREVIEW_ROWS);
  const parsed = await parseTabularFile(path, bytes, { mediaType: opts?.mediaType, maxRows: limit });
  return {
    path,
    format: parsed.format,
    sheets: parsed.sheets.map((s) => ({
      name: s.name,
      columns: s.columns,
      rows: s.rows,
      totalRows: s.totalRows,
      truncated: s.truncated,
    })),
  };
}

import ExcelJS from "exceljs";
import mammoth from "mammoth";
import { extractText, getDocumentProxy } from "unpdf";

/** Maximum plain-text payload stored in `search_documents.body` (256 KiB UTF-8). */
export const MAX_INDEX_TEXT_BYTES = 256 * 1024;
/** Safety cap for server-side binary parsing fallback (25 MiB). */
export const MAX_BINARY_EXTRACT_BYTES = 25 * 1024 * 1024;

const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46] as const; // %PDF
const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04] as const; // PK..

const TEXT_EXTENSIONS = new Set([
  ".md",
  ".markdown",
  ".txt",
  ".csv",
  ".tsv",
  ".json",
  ".jsonl",
  ".yaml",
  ".yml",
  ".xml",
  ".sql",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".c",
  ".h",
  ".cpp",
  ".hpp",
  ".cs",
  ".rb",
  ".php",
  ".sh",
  ".bash",
  ".zsh",
  ".css",
  ".scss",
  ".less",
  ".env",
  ".toml",
  ".ini",
  ".conf",
  ".cfg",
  ".log",
  ".graphql",
  ".gql",
  ".proto",
]);

function startsWithMagic(bytes: Uint8Array, magic: readonly number[]): boolean {
  if (bytes.byteLength < magic.length) return false;
  return magic.every((b, i) => bytes[i] === b);
}

function fileExtension(path: string): string {
  const slash = path.lastIndexOf("/");
  const base = slash >= 0 ? path.slice(slash + 1) : path;
  const dot = base.lastIndexOf(".");
  return dot >= 0 ? base.slice(dot).toLowerCase() : "";
}

/** Truncates a UTF-8 string cleanly at a valid character boundary so byte length is `<= maxBytes`. */
export function truncateUtf8Bytes(text: string, maxBytes = MAX_INDEX_TEXT_BYTES): { readonly text: string; readonly truncated: boolean } {
  if (!text) return { text: "", truncated: false };
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) return { text, truncated: false };
  // Back off from any UTF-8 continuation bytes (10xxxxxx) and incomplete multi-byte leader.
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  if (end > 0) {
    const lead = buf[end - 1]!;
    let expectedLen = 1;
    if ((lead & 0xe0) === 0xc0) expectedLen = 2;
    else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
    else if ((lead & 0xf8) === 0xf0) expectedLen = 4;
    if (end - 1 + expectedLen > maxBytes) {
      end -= 1;
    }
  }
  // Ensure we didn't leave a dangling lead byte at `end - 1` when backing off earlier.
  const sliced = buf.subarray(0, end).toString("utf8").replace(/\uFFFD$/, "");
  return { text: sliced, truncated: true };
}

function decodeHtmlEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|nbsp|amp|quot|apos|mdash|ndash|laquo|raquo);/gi, (full, ent: string) => {
    const low = ent.toLowerCase();
    switch (low) {
      case "nbsp":
        return " ";
      case "amp":
        return "&";
      case "quot":
        return '"';
      case "apos":
        return "'";
      case "mdash":
        return "—";
      case "ndash":
        return "–";
      case "laquo":
        return "«";
      case "raquo":
        return "»";
      default:
        if (low.startsWith("#x")) {
          const cp = Number.parseInt(low.slice(2), 16);
          if (Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff && cp !== 0x3c && cp !== 0x3e) {
            return String.fromCodePoint(cp);
          }
        } else if (low.startsWith("#")) {
          const cp = Number.parseInt(low.slice(1), 10);
          if (Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff && cp !== 0x3c && cp !== 0x3e) {
            return String.fromCodePoint(cp);
          }
        }
        return full;
    }
  });
}

/**
 * Extracts searchable plain text (and `<title>`, if present) from an HTML document,
 * stripping `<script>`, `<style>`, `<noscript>`, `<template>`, `<svg>`, `<iframe>`, `<head>`, comments and tags.
 */
export function htmlToText(html: string, maxBytes = MAX_INDEX_TEXT_BYTES): { readonly title?: string; readonly text: string; readonly truncated: boolean } {
  if (!html) return { text: "", truncated: false };
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const rawTitle = titleMatch?.[1]
    ? decodeHtmlEntities(titleMatch[1].replace(/<\/?[a-zA-Z][^>]*>/g, " "))
        .replace(/\s+/g, " ")
        .trim()
    : undefined;

  let cleaned = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|template|svg|iframe|head)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ");
  // Second pass handles simple nested/adjacent removable blocks.
  cleaned = cleaned.replace(/<(script|style|noscript|template|svg|iframe|head)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ");
  cleaned = cleaned
    .replace(/<\/?(?:p|div|section|article|header|footer|main|aside|nav|h[1-6]|li|tr|td|th|dt|dd|blockquote|pre|br|hr)\b[^>]*>/gi, "\n")
    .replace(/<\/?[a-zA-Z][a-zA-Z0-9:-]*(?:\s[^<>]*)?\/?>/g, " ");
  cleaned = decodeHtmlEntities(cleaned)
    .replace(/[ \t\f\v\u00a0]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  const { text, truncated } = truncateUtf8Bytes(cleaned, maxBytes);
  return {
    ...(rawTitle ? { title: rawTitle } : {}),
    text,
    truncated,
  };
}

function cellValueToString(val: ExcelJS.CellValue): string {
  if (val === null || val === undefined) return "";
  if (typeof val === "string") return val;
  if (typeof val === "number" || typeof val === "boolean") return String(val);
  if (val instanceof Date) return val.toISOString();
  if (typeof val === "object") {
    if ("richText" in val && Array.isArray(val.richText)) {
      return val.richText.map((r) => r.text ?? "").join("");
    }
    if ("text" in val && typeof val.text === "string") {
      return val.text;
    }
    if ("result" in val && val.result !== undefined && val.result !== null) {
      return cellValueToString(val.result as ExcelJS.CellValue);
    }
  }
  return "";
}

async function extractXlsxText(bytes: Uint8Array, maxBytes: number): Promise<{ readonly text: string; readonly truncated: boolean }> {
  const wb = new ExcelJS.Workbook();
  // ExcelJS typings declare Buffer; cast to handle Node 24 Buffer<ArrayBufferLike> strictness.
  await wb.xlsx.load(Buffer.from(bytes) as unknown as Parameters<ExcelJS.Xlsx["load"]>[0]);
  const lines: string[] = [];
  let approxBytes = 0;
  let truncated = false;

  for (const sheet of wb.worksheets) {
    if (approxBytes >= maxBytes) {
      truncated = true;
      break;
    }
    if (sheet.name) {
      lines.push(sheet.name);
      approxBytes += Buffer.byteLength(sheet.name, "utf8") + 1;
    }
    sheet.eachRow({ includeEmpty: false }, (row) => {
      if (approxBytes >= maxBytes) {
        truncated = true;
        return;
      }
      const cells: string[] = [];
      row.eachCell({ includeEmpty: false }, (cell) => {
        const s = cellValueToString(cell.value).replace(/\s+/g, " ").trim();
        if (s) cells.push(s);
      });
      if (cells.length > 0) {
        const line = cells.join("\t");
        lines.push(line);
        approxBytes += Buffer.byteLength(line, "utf8") + 1;
      }
    });
  }

  const joined = lines.join("\n");
  const res = truncateUtf8Bytes(joined, maxBytes);
  return { text: res.text, truncated: truncated || res.truncated };
}

export interface ExtractSearchTextInput {
  readonly path: string;
  readonly mediaType?: string;
  readonly bytes: Uint8Array | string;
  readonly maxBytes?: number;
}

export interface ExtractSearchTextResult {
  readonly title?: string;
  readonly text: string;
  readonly truncated: boolean;
}

/**
 * Extracts plain text (up to 256 KiB UTF-8) from UTF-8 text/code formats, HTML, PDF, DOCX, and XLSX.
 * Unsupported or corrupt binary formats gracefully yield empty text so files remain searchable by filename/path.
 */
export async function extractSearchText(input: ExtractSearchTextInput): Promise<ExtractSearchTextResult> {
  const maxBytes = input.maxBytes ?? MAX_INDEX_TEXT_BYTES;
  const ext = fileExtension(input.path);
  const media = (input.mediaType ?? "").toLowerCase();
  const isString = typeof input.bytes === "string";
  const rawBytes = isString ? Buffer.from(input.bytes, "utf8") : input.bytes;

  // 1. HTML
  if (ext === ".html" || ext === ".htm" || /^text\/html\b/.test(media)) {
    const html = isString ? input.bytes : new TextDecoder("utf-8", { fatal: false }).decode(rawBytes);
    return htmlToText(html, maxBytes);
  }

  // 2. PDF
  if (startsWithMagic(rawBytes, PDF_MAGIC) || ext === ".pdf" || /^application\/pdf\b/.test(media)) {
    if (rawBytes.byteLength > MAX_BINARY_EXTRACT_BYTES) return { text: "", truncated: false };
    try {
      const pdf = await getDocumentProxy(new Uint8Array(rawBytes));
      const res = await extractText(pdf, { mergePages: true });
      return truncateUtf8Bytes(res.text.trim(), maxBytes);
    } catch {
      return { text: "", truncated: false };
    }
  }

  // 3. DOCX
  if (
    ext === ".docx" ||
    media.includes("wordprocessingml") ||
    (startsWithMagic(rawBytes, ZIP_MAGIC) && ext === ".docx")
  ) {
    if (rawBytes.byteLength > MAX_BINARY_EXTRACT_BYTES) return { text: "", truncated: false };
    try {
      const res = await mammoth.extractRawText({ buffer: Buffer.from(rawBytes) });
      return truncateUtf8Bytes(res.value.trim(), maxBytes);
    } catch {
      return { text: "", truncated: false };
    }
  }

  // 4. XLSX
  if (
    ext === ".xlsx" ||
    media.includes("spreadsheetml") ||
    (startsWithMagic(rawBytes, ZIP_MAGIC) && ext === ".xlsx")
  ) {
    if (rawBytes.byteLength > MAX_BINARY_EXTRACT_BYTES) return { text: "", truncated: false };
    try {
      return await extractXlsxText(rawBytes, maxBytes);
    } catch {
      return { text: "", truncated: false };
    }
  }

  // 5. UTF-8 text & source code formats (explicitly skip raster images / video / audio / archives)
  const isBinaryMedia = /^(image|audio|video)\//i.test(media) || /octet-stream|zip|gzip|tar|rar|7z/i.test(media);
  const isTextMedia =
    /^text\//i.test(media) ||
    /^application\/(?:json|ld\+json|xml|javascript|ecmascript|typescript|x-yaml|yaml|sql|x-sh|x-httpd-php|toml)\b/i.test(media);

  if (TEXT_EXTENSIONS.has(ext) || (isTextMedia && !isBinaryMedia)) {
    const decoded = isString ? input.bytes : new TextDecoder("utf-8", { fatal: false }).decode(rawBytes);
    // Reject obvious NUL-containing binary payloads masquerading as text.
    if (decoded.includes("\u0000")) return { text: "", truncated: false };
    return truncateUtf8Bytes(decoded.trim(), maxBytes);
  }

  return { text: "", truncated: false };
}

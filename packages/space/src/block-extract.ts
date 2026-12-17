/**
 * Structural document extractor producing `.derived/{path}.blocks.json` + `.txt`
 * (`space-context-stage-1`, concept §8).
 *
 * Preserves exact 1-based PDF page numbers (`unpdf` with `mergePages: false`),
 * DOCX/Markdown/HTML heading hierarchy, and 1-based code line ranges.
 */
import mammoth from "mammoth";
import { extractText as extractPdfText } from "unpdf";
import type {
  ContextAnchor,
  ContextBlock,
  ContextBlocksDocument,
  ContextThreadSummaryDocument,
  ContextVisionDocument,
  NormalizedBbox,
} from "@megabrain/contracts";
import { htmlToText, MAX_BINARY_EXTRACT_BYTES, MAX_INDEX_TEXT_BYTES, truncateUtf8Bytes } from "./text-extract.js";
import { detectTabularFormat, profileTabularFile } from "./tabular.js";

/** Minimum non-whitespace native characters on a PDF page before it is treated as scanned (`space-context-stage-2`). */
export const MIN_NATIVE_PDF_PAGE_CHARS = 20;
/** Maximum scanned PDF pages sent to VLM/OCR per document (`space-context-stage-2`). */
export const MAX_SCANNED_PDF_PAGES = 12;

const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d] as const; // %PDF-
const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04] as const;

const TEXT_EXTENSIONS = new Set([
  ".txt", ".md", ".markdown", ".mdx", ".rst", ".csv", ".tsv", ".json", ".jsonl", ".yaml", ".yml", ".toml",
  ".ini", ".cfg", ".conf", ".env", ".xml", ".sql", ".graphql", ".gql", ".proto", ".css", ".scss", ".less",
  ".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts", ".py", ".rb", ".go", ".rs", ".java", ".kt",
  ".c", ".h", ".cpp", ".hpp", ".cs", ".php", ".sh", ".bash", ".zsh", ".ps1", ".dockerfile", ".makefile", ".log",
]);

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

function makeQuote(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > 180 ? clean.slice(0, 180) : clean;
}

function decodeHtmlText(html: string): string {
  return htmlToText(html, MAX_INDEX_TEXT_BYTES).text;
}

function extractMarkdownBlocks(text: string): ContextBlock[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const stack: { level: number; title: string }[] = [];
  const blocks: ContextBlock[] = [];
  let buf: string[] = [];
  let paraIdx = 0;

  const flush = () => {
    const content = buf.join("\n").trim();
    buf = [];
    if (!content) return;
    const sectionPath = stack.map((h) => h.title).join(" > ");
    const heading = stack[stack.length - 1]?.title;
    const parentId = sectionPath ? `sec:${sectionPath.slice(0, 120)}` : "sec:root";
    const anchor: ContextAnchor = {
      kind: "doc",
      ...(heading ? { heading } : {}),
      paragraph: paraIdx,
      quote: makeQuote(content),
    };
    blocks.push({ blockIndex: blocks.length, parentId, sectionPath, text: content, anchor });
    paraIdx += 1;
  };

  let inFence = false;
  for (const line of lines) {
    if (/^```/.test(line.trim())) {
      inFence = !inFence;
      buf.push(line);
      continue;
    }
    const hMatch = !inFence ? /^(#{1,4})\s+(.+?)\s*#*\s*$/.exec(line) : null;
    if (hMatch) {
      flush();
      const level = hMatch[1]!.length;
      const title = hMatch[2]!.trim();
      while (stack.length > 0 && stack[stack.length - 1]!.level >= level) stack.pop();
      stack.push({ level, title });
      continue;
    }
    if (!inFence && line.trim() === "") {
      flush();
      continue;
    }
    buf.push(line);
  }
  flush();
  return blocks;
}

function extractHtmlStructuredBlocks(html: string): { title?: string; blocks: ContextBlock[] } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch?.[1]?.replace(/\s+/g, " ").trim() || undefined;
  const cleaned = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<svg[\s\S]*?<\/svg>/gi, " ");

  const tokenRe = /<(h[1-4]|p|li|tr|pre|blockquote)[^>]*>([\s\S]*?)<\/\1>/gi;
  const stack: { level: number; title: string }[] = [];
  const blocks: ContextBlock[] = [];
  let paraIdx = 0;

  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(cleaned)) !== null) {
    const tag = m[1]!.toLowerCase();
    const inner = decodeHtmlText(m[2]!).trim();
    if (!inner) continue;
    if (tag.startsWith("h")) {
      const level = Number(tag.slice(1));
      while (stack.length > 0 && stack[stack.length - 1]!.level >= level) stack.pop();
      stack.push({ level, title: inner.slice(0, 200) });
      continue;
    }
    const sectionPath = stack.map((h) => h.title).join(" > ");
    const heading = stack[stack.length - 1]?.title;
    blocks.push({
      blockIndex: blocks.length,
      parentId: sectionPath ? `sec:${sectionPath.slice(0, 120)}` : "sec:root",
      sectionPath,
      text: inner,
      anchor: {
        kind: "doc",
        ...(heading ? { heading } : {}),
        paragraph: paraIdx,
        quote: makeQuote(inner),
      },
    });
    paraIdx += 1;
  }

  if (blocks.length === 0) {
    const plain = htmlToText(html, MAX_INDEX_TEXT_BYTES).text;
    if (plain.trim()) {
      blocks.push({
        blockIndex: 0,
        parentId: "sec:root",
        sectionPath: title ?? "",
        text: plain.trim(),
        anchor: { kind: "doc", ...(title ? { heading: title } : {}), paragraph: 0, quote: makeQuote(plain) },
      });
    }
  }
  return { ...(title ? { title } : {}), blocks };
}

function extractCodeBlocks(text: string, linesPerBlock = 50): ContextBlock[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const blocks: ContextBlock[] = [];
  for (let start = 0; start < lines.length; start += linesPerBlock) {
    const end = Math.min(lines.length, start + linesPerBlock);
    const slice = lines.slice(start, end).join("\n");
    if (!slice.trim()) continue;
    const lineStart = start + 1;
    const lineEnd = end;
    blocks.push({
      blockIndex: blocks.length,
      parentId: `lines:${lineStart}-${lineEnd}`,
      sectionPath: `Строки ${lineStart}–${lineEnd}`,
      text: slice,
      anchor: {
        kind: "code",
        lineStart,
        lineEnd,
        quote: makeQuote(slice),
      },
    });
  }
  return blocks;
}

export interface ExtractBlocksInput {
  readonly path: string;
  readonly mediaType?: string;
  readonly sha256: string;
  readonly bytes: Uint8Array;
}

export interface ExtractBlocksResult {
  readonly title: string;
  readonly document: ContextBlocksDocument;
  readonly derivedText: string;
}

/**
 * Extracts structural blocks from PDF (`mergePages: false`), DOCX, Markdown, HTML, and UTF-8 text/code.
 * Returns empty `blocks` for skipped binary media (images/audio/video/archives).
 */
export async function extractDocumentBlocks(input: ExtractBlocksInput): Promise<ExtractBlocksResult> {
  const ext = fileExtension(input.path);
  const media = (input.mediaType ?? "").toLowerCase();
  const fallbackTitle = fileNameFromPath(input.path);

  // 1. PDF — page-by-page (NEVER mergePages: true)
  if (ext === ".pdf" || media.includes("application/pdf") || startsWithMagic(input.bytes, PDF_MAGIC)) {
    if (input.bytes.byteLength <= MAX_BINARY_EXTRACT_BYTES) {
      try {
        const res = await extractPdfText(new Uint8Array(input.bytes), { mergePages: false });
        const pages = Array.isArray(res.text) ? res.text : typeof res.text === "string" ? [res.text] : [];
        const blocks: ContextBlock[] = [];
        const textParts: string[] = [];
        for (let i = 0; i < pages.length; i += 1) {
          const pageNum = i + 1;
          const pageText = String(pages[i] ?? "").replace(/\r\n/g, "\n").trim();
          if (!pageText) continue;
          blocks.push({
            blockIndex: blocks.length,
            parentId: `page:${pageNum}`,
            sectionPath: `Стр. ${pageNum}`,
            text: pageText,
            anchor: { kind: "pdf", page: pageNum, quote: makeQuote(pageText) },
          });
          textParts.push(`--- Page ${pageNum} ---\n${pageText}`);
        }
        const totalPages = Math.max(pages.length, blocks.length) || undefined;
        return {
          title: fallbackTitle,
          document: {
            version: 1,
            path: input.path,
            mediaType: input.mediaType ?? "application/pdf",
            sha256: input.sha256,
            ...(totalPages ? { totalPages } : {}),
            blocks,
          },
          derivedText: truncateUtf8Bytes(textParts.join("\n\n"), MAX_INDEX_TEXT_BYTES).text,
        };
      } catch {
        // Corrupt or unsupported PDF falls through to empty blocks gracefully.
      }
    }
    return {
      title: fallbackTitle,
      document: { version: 1, path: input.path, mediaType: input.mediaType ?? "application/pdf", sha256: input.sha256, blocks: [] },
      derivedText: "",
    };
  }

  // 2. DOCX — preserve headings & paragraphs via mammoth HTML conversion
  if (ext === ".docx" || media.includes("wordprocessingml.document")) {
    if (input.bytes.byteLength <= MAX_BINARY_EXTRACT_BYTES && startsWithMagic(input.bytes, ZIP_MAGIC)) {
      try {
        const htmlRes = await mammoth.convertToHtml({ buffer: Buffer.from(input.bytes) });
        const parsed = extractHtmlStructuredBlocks(htmlRes.value ?? "");
        const derivedText = truncateUtf8Bytes(parsed.blocks.map((b) => b.text).join("\n\n"), MAX_INDEX_TEXT_BYTES).text;
        return {
          title: parsed.title || fallbackTitle,
          document: {
            version: 1,
            path: input.path,
            mediaType: input.mediaType ?? "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            sha256: input.sha256,
            blocks: parsed.blocks,
          },
          derivedText,
        };
      } catch {
        // Fall back to empty blocks
      }
    }
    return {
      title: fallbackTitle,
      document: { version: 1, path: input.path, mediaType: input.mediaType ?? "application/octet-stream", sha256: input.sha256, blocks: [] },
      derivedText: "",
    };
  }

  // 3. Tabular files (.xlsx / .csv / .tsv) — profile schema instead of slicing cells into vector chunks
  if (detectTabularFormat(input.path, input.mediaType)) {
    try {
      const profiled = await profileTabularFile({
        path: input.path,
        bytes: input.bytes,
        sha256: input.sha256,
        ...(input.mediaType ? { mediaType: input.mediaType } : {}),
      });
      return {
        title: profiled.title,
        document: profiled.blocksDoc,
        derivedText: profiled.derivedText,
      };
    } catch {
      return {
        title: fallbackTitle,
        document: { version: 1, path: input.path, mediaType: input.mediaType ?? "application/octet-stream", sha256: input.sha256, blocks: [] },
        derivedText: "",
      };
    }
  }

  // 4. HTML
  if (ext === ".html" || ext === ".htm" || media.startsWith("text/html")) {
    const raw = new TextDecoder("utf-8", { fatal: false }).decode(input.bytes);
    const parsed = extractHtmlStructuredBlocks(raw);
    const derivedText = truncateUtf8Bytes(parsed.blocks.map((b) => b.text).join("\n\n"), MAX_INDEX_TEXT_BYTES).text;
    return {
      title: parsed.title || fallbackTitle,
      document: {
        version: 1,
        path: input.path,
        mediaType: input.mediaType ?? "text/html",
        sha256: input.sha256,
        blocks: parsed.blocks,
      },
      derivedText,
    };
  }

  // 4. Skip binary media (images/audio/video/archives — handled in Stages 2/4/Post-MVP)
  const isBinaryMedia = /^(image|audio|video)\//i.test(media) || /octet-stream|zip|gzip|tar|rar|7z/i.test(media);
  if (isBinaryMedia && !TEXT_EXTENSIONS.has(ext)) {
    return {
      title: fallbackTitle,
      document: { version: 1, path: input.path, mediaType: input.mediaType ?? "application/octet-stream", sha256: input.sha256, blocks: [] },
      derivedText: "",
    };
  }

  // Check for NUL bytes in binary payloads
  const probeLen = Math.min(input.bytes.byteLength, 4096);
  for (let i = 0; i < probeLen; i += 1) {
    if (input.bytes[i] === 0) {
      return {
        title: fallbackTitle,
        document: { version: 1, path: input.path, mediaType: input.mediaType ?? "application/octet-stream", sha256: input.sha256, blocks: [] },
        derivedText: "",
      };
    }
  }

  const rawText = new TextDecoder("utf-8", { fatal: false }).decode(input.bytes);
  const derivedText = truncateUtf8Bytes(rawText.trim(), MAX_INDEX_TEXT_BYTES).text;
  if (!derivedText) {
    return {
      title: fallbackTitle,
      document: { version: 1, path: input.path, mediaType: input.mediaType ?? "text/plain", sha256: input.sha256, blocks: [] },
      derivedText: "",
    };
  }

  // 5. Markdown vs Code / Plain Text
  if (ext === ".md" || ext === ".markdown" || ext === ".mdx" || media.includes("markdown")) {
    const blocks = extractMarkdownBlocks(rawText);
    return {
      title: fallbackTitle,
      document: { version: 1, path: input.path, mediaType: input.mediaType ?? "text/markdown", sha256: input.sha256, blocks },
      derivedText,
    };
  }

  const blocks = extractCodeBlocks(rawText);
  return {
    title: fallbackTitle,
    document: { version: 1, path: input.path, mediaType: input.mediaType ?? "text/plain", sha256: input.sha256, blocks },
    derivedText,
  };
}

/**
 * Validates and normalizes a raw VLM bounding box `[x1, y1, x2, y2]` into `[0, 1]`.
 * Automatically rescales `0..1000` coordinate grids (e.g. Qwen-VL) and rejects degenerate boxes.
 */
export function sanitizeNormalizedBbox(raw: unknown): NormalizedBbox | undefined {
  if (!Array.isArray(raw) || raw.length !== 4) return undefined;
  const nums = raw.map((n) => (typeof n === "number" ? n : Number(n)));
  if (nums.some((n) => !Number.isFinite(n))) return undefined;
  const maxVal = Math.max(...nums);
  const minVal = Math.min(...nums);
  if (minVal < -10) return undefined;
  const scale = maxVal > 1 && maxVal <= 1000 ? 1000 : 1;
  if (maxVal > 1000) return undefined;
  const clamp = (v: number) => Math.max(0, Math.min(1, Math.round((v / scale) * 10000) / 10000));
  const [x1, y1, x2, y2] = [clamp(nums[0]!), clamp(nums[1]!), clamp(nums[2]!), clamp(nums[3]!)];
  if (x2 - x1 < 0.005 || y2 - y1 < 0.005) return undefined;
  return [x1, y1, x2, y2];
}

/**
 * Detects 1-based PDF page numbers whose native extracted text is empty or below `MIN_NATIVE_PDF_PAGE_CHARS`.
 */
export function detectScannedPdfPages(doc: ContextBlocksDocument, maxPages = MAX_SCANNED_PDF_PAGES): number[] {
  const total = doc.totalPages ?? 0;
  if (total <= 0) return [];
  const charsByPage = new Map<number, number>();
  for (const b of doc.blocks) {
    if (b.anchor.kind === "pdf") {
      const len = b.text.replace(/\s+/g, "").length;
      charsByPage.set(b.anchor.page, (charsByPage.get(b.anchor.page) ?? 0) + len);
    }
  }
  const scanned: number[] = [];
  const cap = Math.max(1, maxPages);
  for (let p = 1; p <= total; p += 1) {
    if ((charsByPage.get(p) ?? 0) < MIN_NATIVE_PDF_PAGE_CHARS) {
      scanned.push(p);
      if (scanned.length >= cap) break;
    }
  }
  return scanned;
}

/** Converts a cached `ContextVisionDocument` into structured `ContextBlock[]` with `modality` and `image` anchors. */
export function visionDocumentToBlocks(vision: ContextVisionDocument): ContextBlock[] {
  const blocks: ContextBlock[] = [];
  const summaryText = vision.summary.trim();
  if (summaryText) {
    blocks.push({
      blockIndex: blocks.length,
      parentId: "img:summary",
      sectionPath: "Описание изображения",
      text: summaryText,
      modality: "vision",
      anchor: {
        kind: "image",
        quote: makeQuote(summaryText),
      },
    });
  }
  for (let i = 0; i < vision.regions.length; i += 1) {
    const r = vision.regions[i]!;
    const text = r.text.trim();
    if (!text) continue;
    const bbox = r.bbox ? sanitizeNormalizedBbox(r.bbox) : undefined;
    const pagePrefix = r.page ? `Стр. ${r.page}` : "";
    const label = r.label?.trim() ?? "";
    const sectionPath = pagePrefix && label ? `${pagePrefix} · ${label}` : label || pagePrefix || `Область ${i + 1}`;
    const parentId = r.page ? `page:${r.page}` : `img:r${i}`;
    blocks.push({
      blockIndex: blocks.length,
      parentId,
      sectionPath: sectionPath.slice(0, 500),
      text,
      modality: r.modality ?? "ocr",
      anchor: {
        kind: "image",
        ...(r.page ? { page: r.page } : {}),
        ...(bbox ? { bbox } : {}),
        quote: makeQuote(text),
      },
    });
  }
  return blocks;
}

/** Merges native PDF text blocks with VLM/OCR blocks recognized on scanned pages, ordered by page number. */
export function mergeHybridPdfBlocks(
  nativeDoc: ContextBlocksDocument,
  vision: ContextVisionDocument,
): { readonly document: ContextBlocksDocument; readonly derivedText: string } {
  const visionBlocks = visionDocumentToBlocks(vision);
  const scannedPagesCovered = new Set<number>();
  for (const vb of visionBlocks) {
    if (vb.anchor.kind === "image" && vb.anchor.page) {
      scannedPagesCovered.add(vb.anchor.page);
    }
  }
  const keptNative = nativeDoc.blocks.filter((b) => {
    if (b.anchor.kind !== "pdf") return true;
    const nonWs = b.text.replace(/\s+/g, "").length;
    return !scannedPagesCovered.has(b.anchor.page) || nonWs >= MIN_NATIVE_PDF_PAGE_CHARS;
  });

  const blockPage = (b: ContextBlock): number => {
    if (b.anchor.kind === "pdf") return b.anchor.page;
    if (b.anchor.kind === "image" && b.anchor.page) return b.anchor.page;
    return 0;
  };

  const merged = [...keptNative, ...visionBlocks]
    .sort((a, b) => blockPage(a) - blockPage(b))
    .map((b, idx) => ({ ...b, blockIndex: idx }));

  const totalPages = Math.max(nativeDoc.totalPages ?? 0, vision.pageCount ?? 0, ...merged.map(blockPage)) || undefined;
  const derivedText = truncateUtf8Bytes(
    merged.map((b) => (b.sectionPath ? `--- ${b.sectionPath} ---\n${b.text}` : b.text)).join("\n\n"),
    MAX_INDEX_TEXT_BYTES,
  ).text;

  return {
    document: {
      version: 1,
      path: nativeDoc.path,
      mediaType: nativeDoc.mediaType,
      sha256: nativeDoc.sha256,
      ...(totalPages ? { totalPages } : {}),
      blocks: merged,
    },
    derivedText,
  };
}

const THREAD_ITEM_KIND_LABEL: Record<string, string> = {
  decision: "Решение",
  fact: "Факт",
  action_item: "Задача",
  summary: "Итог",
};

/** Converts a cached `ContextThreadSummaryDocument` into `ContextBlock[]` (`modality: "summary"`, `anchor: message`). */
export function threadSummaryDocumentToBlocks(doc: ContextThreadSummaryDocument): ContextBlock[] {
  const prefix = doc.threadTitle.trim() || doc.threadId;
  const blocks: ContextBlock[] = [];
  for (const item of doc.items) {
    const text = `${item.title.trim()}\n${item.body.trim()}`.trim();
    if (!text) continue;
    const kindLabel = THREAD_ITEM_KIND_LABEL[item.kind] ?? "Итог";
    blocks.push({
      blockIndex: blocks.length,
      parentId: item.windowId,
      sectionPath: `${prefix} · ${kindLabel}`.slice(0, 500),
      text,
      modality: "summary",
      anchor: {
        kind: "message",
        threadId: doc.threadId,
        messageId: item.messageId,
        seq: item.seq,
      },
    });
  }
  return blocks;
}

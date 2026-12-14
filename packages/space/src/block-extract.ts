/**
 * Structural document extractor producing `.derived/{path}.blocks.json` + `.txt`
 * (`space-context-stage-1`, concept §8).
 *
 * Preserves exact 1-based PDF page numbers (`unpdf` with `mergePages: false`),
 * DOCX/Markdown/HTML heading hierarchy, and 1-based code line ranges.
 */
import mammoth from "mammoth";
import { extractText as extractPdfText } from "unpdf";
import type { ContextAnchor, ContextBlock, ContextBlocksDocument } from "@megabrain/contracts";
import { htmlToText, MAX_BINARY_EXTRACT_BYTES, MAX_INDEX_TEXT_BYTES, truncateUtf8Bytes } from "./text-extract.js";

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

  // 3. HTML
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

/**
 * Structural document chunker with Contextual Chunk Headers & `parent_id` grouping
 * (`space-context-stage-1`, concept §8).
 */
import type { ContextAnchor, ContextBlocksDocument, ContextModality } from "@megabrain/contracts";

export interface BuiltChunk {
  readonly chunkIndex: number;
  readonly parentId: string;
  readonly modality: ContextModality;
  readonly title: string;
  readonly sectionPath: string;
  /** Clean text stored for display & FTS. */
  readonly body: string;
  /** Contextualized text sent to the embedding model (`[Контекст | Файл | Раздел | Якорь]\n<body>`). */
  readonly embeddingInput: string;
  readonly anchor: ContextAnchor;
}

export interface ChunkDocumentOptions {
  readonly title: string;
  readonly scopeLabel: string;
  /** Target chunk size in characters (~350-500 tokens for RU/EN mixed text). */
  readonly targetChars?: number;
  /** Overlap in characters (~10% of targetChars). */
  readonly overlapChars?: number;
  readonly modality?: ContextModality;
}

function anchorLabel(anchor: ContextAnchor): string {
  switch (anchor.kind) {
    case "pdf":
      return `Стр. ${anchor.page}`;
    case "doc":
      return anchor.heading ? `Раздел: ${anchor.heading}` : "";
    case "code":
      return anchor.lineEnd && anchor.lineEnd !== anchor.lineStart
        ? `Строки ${anchor.lineStart}–${anchor.lineEnd}`
        : `Строка ${anchor.lineStart}`;
    case "message":
      return anchor.threadId ? `Тред ${anchor.threadId}` : "Сообщение";
    case "table":
      return `Лист ${anchor.sheet}`;
    case "db":
      return `БД ${anchor.connectionId}.${anchor.table}`;
    case "image":
      return anchor.page ? `Скан стр. ${anchor.page}` : "Изображение";
    case "audio":
      return `Аудио ${Math.floor(anchor.startMs / 1000)}с`;
  }
}

function makeQuote(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > 180 ? clean.slice(0, 180) : clean;
}

function splitLongText(text: string, targetChars: number, overlapChars: number): string[] {
  const clean = text.trim();
  if (clean.length <= targetChars) return clean ? [clean] : [];

  const out: string[] = [];
  let start = 0;
  const safeOverlap = Math.min(overlapChars, Math.floor(targetChars / 3));

  while (start < clean.length) {
    let end = Math.min(clean.length, start + targetChars);
    if (end < clean.length) {
      // Try splitting near paragraph, sentence, or whitespace boundary
      const windowStart = Math.max(start + Math.floor(targetChars * 0.6), start + 1);
      const paraBreak = clean.lastIndexOf("\n\n", end);
      const lineBreak = clean.lastIndexOf("\n", end);
      const sentenceBreak = Math.max(clean.lastIndexOf(". ", end), clean.lastIndexOf("! ", end), clean.lastIndexOf("? ", end));
      const spaceBreak = clean.lastIndexOf(" ", end);

      if (paraBreak >= windowStart) end = paraBreak;
      else if (sentenceBreak >= windowStart) end = sentenceBreak + 1;
      else if (lineBreak >= windowStart) end = lineBreak;
      else if (spaceBreak >= windowStart) end = spaceBreak;
    }

    const slice = clean.slice(start, end).trim();
    if (slice) out.push(slice);
    if (end >= clean.length) break;
    start = Math.max(start + 1, end - safeOverlap);
  }
  return out;
}

function withQuote(anchor: ContextAnchor, body: string): ContextAnchor {
  const quote = makeQuote(body);
  if (anchor.kind === "pdf" || anchor.kind === "doc" || anchor.kind === "code" || anchor.kind === "image") {
    return { ...anchor, quote };
  }
  return anchor;
}

/**
 * Formats the Contextual Chunk Header prepended to chunk text before embedding computation.
 */
export function buildContextualEmbeddingInput(params: {
  readonly scopeLabel: string;
  readonly path: string;
  readonly sectionPath: string;
  readonly anchor: ContextAnchor;
  readonly body: string;
}): string {
  const parts = [`Контекст: ${params.scopeLabel}`, `Файл: ${params.path}`];
  if (params.sectionPath) parts.push(`Раздел: ${params.sectionPath}`);
  const aLabel = anchorLabel(params.anchor);
  if (aLabel && aLabel !== params.sectionPath) parts.push(aLabel);
  return `[${parts.join(" | ")}]\n${params.body}`;
}

/**
 * Chunks a `ContextBlocksDocument` preserving `parent_id`, structural boundaries,
 * exact anchors, and Contextual Chunk Headers.
 */
export function chunkBlocksDocument(doc: ContextBlocksDocument, opts: ChunkDocumentOptions): BuiltChunk[] {
  const targetChars = Math.max(200, opts.targetChars ?? 1400);
  const overlapChars = Math.max(0, opts.overlapChars ?? Math.round(targetChars * 0.1));
  const modality = opts.modality ?? "text";

  const chunks: BuiltChunk[] = [];
  for (const block of doc.blocks) {
    const pieces = splitLongText(block.text, targetChars, overlapChars);
    for (const body of pieces) {
      const anchor = withQuote(block.anchor, body);
      const embeddingInput = buildContextualEmbeddingInput({
        scopeLabel: opts.scopeLabel,
        path: doc.path,
        sectionPath: block.sectionPath,
        anchor,
        body,
      });
      chunks.push({
        chunkIndex: chunks.length,
        parentId: block.parentId,
        modality: block.modality ?? modality,
        title: opts.title,
        sectionPath: block.sectionPath,
        body,
        embeddingInput,
        anchor,
      });
    }
  }
  return chunks;
}

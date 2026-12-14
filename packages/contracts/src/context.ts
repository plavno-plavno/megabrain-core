/**
 * Shared schemas for Space Context & hybrid vector retrieval (`space-context-stage-1`, concept v1.0).
 * Pure Zod definitions with zero runtime dependencies so every package (core, cortex, client) shares exact types.
 */
import { z } from "zod";

export const SPACE_EVENTS_TOPIC = "mb.space.events";

export const IndexStatus = z.enum(["queued", "indexing", "ready", "failed"]);
export type IndexStatus = z.infer<typeof IndexStatus>;

export const ContextSourceKind = z.enum(["file", "audio", "image", "table", "thread", "connection"]);
export type ContextSourceKind = z.infer<typeof ContextSourceKind>;

export const ContextModality = z.enum([
  "text",
  "transcript",
  "ocr",
  "vision",
  "table_schema",
  "db_catalog",
  "summary",
]);
export type ContextModality = z.infer<typeof ContextModality>;

export const ContextLevel = z.enum(["personal", "thread", "space", "department", "company"]);
export type ContextLevel = z.infer<typeof ContextLevel>;

/** Structural citation anchor pointing to an exact page, heading, line range, message, or deferred modality location. */
export const ContextAnchor = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("pdf"),
    page: z.number().int().positive(),
    quote: z.string().max(500).optional(),
  }),
  z.object({
    kind: z.literal("doc"),
    heading: z.string().max(300).optional(),
    paragraph: z.number().int().nonnegative().optional(),
    quote: z.string().max(500).optional(),
  }),
  z.object({
    kind: z.literal("code"),
    lineStart: z.number().int().positive(),
    lineEnd: z.number().int().positive().optional(),
    quote: z.string().max(500).optional(),
  }),
  z.object({
    kind: z.literal("message"),
    threadId: z.string().min(1).max(200).optional(),
    conversationId: z.string().min(1).max(200).optional(),
    messageId: z.string().min(1).max(200),
    seq: z.number().int().positive().optional(),
  }),
  // Reserved anchors for Stages 2/4 and deferred Audio (Post-MVP).
  z.object({
    kind: z.literal("image"),
    bbox: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(),
    page: z.number().int().positive().optional(),
    quote: z.string().max(500).optional(),
  }),
  z.object({
    kind: z.literal("table"),
    sheet: z.string().min(1).max(200),
    rowStart: z.number().int().positive().optional(),
    rowEnd: z.number().int().positive().optional(),
    col: z.string().max(100).optional(),
  }),
  z.object({
    kind: z.literal("db"),
    connectionId: z.string().min(1).max(200),
    table: z.string().min(1).max(200),
  }),
  z.object({
    kind: z.literal("audio"),
    startMs: z.number().int().nonnegative(),
    endMs: z.number().int().nonnegative().optional(),
    speaker: z.string().max(200).optional(),
  }),
]);
export type ContextAnchor = z.infer<typeof ContextAnchor>;

/** Structured citation reference attached to assistant messages and context search results. */
export const CitationRef = z.object({
  index: z.number().int().positive(),
  citationId: z.string().min(1).max(64),
  sourceId: z.string().min(1).max(1024),
  scope: z.string().min(1).max(200),
  spaceId: z.string().min(1).max(200).optional(),
  filePath: z.string().min(1).max(1024).optional(),
  title: z.string().min(1).max(500),
  sectionPath: z.string().max(500).optional(),
  snippet: z.string().max(1000),
  anchor: ContextAnchor,
  verified: z.boolean().optional(),
});
export type CitationRef = z.infer<typeof CitationRef>;

/** Structured extracted block persisted in `.derived/{path}.blocks.json` for chunking and anchored preview. */
export const ContextBlock = z.object({
  blockIndex: z.number().int().nonnegative(),
  parentId: z.string().min(1).max(200),
  sectionPath: z.string().max(500),
  text: z.string(),
  anchor: ContextAnchor,
});
export type ContextBlock = z.infer<typeof ContextBlock>;

export const ContextBlocksDocument = z.object({
  version: z.literal(1),
  path: z.string().min(1).max(1024),
  mediaType: z.string().max(200),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  totalPages: z.number().int().positive().optional(),
  blocks: z.array(ContextBlock),
});
export type ContextBlocksDocument = z.infer<typeof ContextBlocksDocument>;

/** Strict metadata-only Redpanda event on `mb.space.events` — MUST NEVER carry text, chunks, vectors, or secrets. */
const spaceEventBase = {
  id: z.string().min(1).max(200),
  tenant: z.string().min(1).max(200),
  scope: z.string().min(1).max(200),
  at: z.iso.datetime(),
};

export const SpaceEvent = z.discriminatedUnion("event", [
  z.strictObject({
    event: z.literal("file.upserted"),
    ...spaceEventBase,
    sourceKind: ContextSourceKind,
    sourceId: z.string().min(1).max(1024),
    versionId: z.string().min(1).max(200),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    mediaType: z.string().max(200).optional(),
    originThreadId: z.string().min(1).max(200).optional(),
  }),
  z.strictObject({
    event: z.literal("file.deleted"),
    ...spaceEventBase,
    sourceKind: ContextSourceKind,
    sourceId: z.string().min(1).max(1024),
    versionId: z.string().min(1).max(200).optional(),
  }),
  z.strictObject({
    event: z.literal("source.indexed"),
    ...spaceEventBase,
    sourceKind: ContextSourceKind,
    sourceId: z.string().min(1).max(1024),
    versionId: z.string().min(1).max(200),
    sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    status: IndexStatus,
    chunkCount: z.number().int().nonnegative(),
    embedGeneration: z.number().int().nonnegative().optional(),
    originThreadId: z.string().min(1).max(200).optional(),
  }),
  z.strictObject({
    event: z.literal("source.failed"),
    ...spaceEventBase,
    sourceKind: ContextSourceKind,
    sourceId: z.string().min(1).max(1024),
    versionId: z.string().min(1).max(200),
    errorCode: z.string().min(1).max(100),
  }),
  z.strictObject({
    event: z.literal("space.archived"),
    ...spaceEventBase,
  }),
]);
export type SpaceEvent = z.infer<typeof SpaceEvent>;

// --- Context HTTP API (Space service `/v1/context/*`) ----------------------------------------

export const ContextSearchRequest = z.object({
  query: z.string().trim().min(1).max(2000),
  threadId: z.string().min(1).max(200).optional(),
  conversationId: z.string().min(1).max(200).optional(),
  modalities: z.array(ContextModality).max(10).optional(),
  limit: z.number().int().min(1).max(30).default(8),
  mode: z.enum(["ambient", "tool"]).default("tool"),
  turnSeq: z.number().int().nonnegative().optional(),
});
export type ContextSearchRequest = z.infer<typeof ContextSearchRequest>;

export const ContextSearchHit = z.object({
  chunkId: z.number().int().nonnegative(),
  citationId: z.string().min(1).max(64),
  sourceKind: ContextSourceKind,
  sourceId: z.string().min(1).max(1024),
  scope: z.string().min(1).max(200),
  spaceId: z.string().min(1).max(200).optional(),
  filePath: z.string().min(1).max(1024).optional(),
  originThreadId: z.string().min(1).max(200).optional(),
  modality: ContextModality,
  title: z.string().max(500),
  sectionPath: z.string().max(500),
  snippet: z.string().max(4000),
  anchor: ContextAnchor,
  score: z.number().finite(),
  verified: z.boolean().optional(),
  untrusted: z.literal(true),
});
export type ContextSearchHit = z.infer<typeof ContextSearchHit>;

export const ContextSearchResponse = z.object({
  hits: z.array(ContextSearchHit),
  degraded: z.boolean().default(false),
  degradedReason: z.string().max(200).optional(),
  generation: z.number().int().nonnegative().optional(),
  /** True if any hit came from a shared, department, or company scope (triggers `untrustedContextReadInTurn`). */
  containsSharedContext: z.boolean().default(false),
});
export type ContextSearchResponse = z.infer<typeof ContextSearchResponse>;

export const ContextReadRequest = z.object({
  sourceId: z.string().min(1).max(1024),
  scope: z.string().min(1).max(200).optional(),
  anchor: ContextAnchor.optional(),
  expandSiblings: z.boolean().default(true),
  maxChars: z.number().int().min(200).max(64_000).default(16_000),
});
export type ContextReadRequest = z.infer<typeof ContextReadRequest>;

export const ContextReadResponse = z.object({
  sourceId: z.string().min(1).max(1024),
  scope: z.string().min(1).max(200),
  title: z.string().max(500),
  text: z.string(),
  blocks: z.array(ContextBlock).default([]),
  anchor: ContextAnchor.optional(),
  truncated: z.boolean().default(false),
  containsSharedContext: z.boolean().default(false),
  untrusted: z.literal(true),
});
export type ContextReadResponse = z.infer<typeof ContextReadResponse>;

export const ContextListRequest = z.object({
  limit: z.number().int().min(1).max(200).default(50),
});
export type ContextListRequest = z.infer<typeof ContextListRequest>;

export const ContextListItem = z.object({
  scope: z.string().min(1).max(200),
  sourceKind: ContextSourceKind,
  sourceId: z.string().min(1).max(1024),
  title: z.string().max(500),
  status: IndexStatus,
  chunkCount: z.number().int().nonnegative(),
  originThreadId: z.string().min(1).max(200).optional(),
  verified: z.boolean().default(false),
  updatedAt: z.iso.datetime(),
});
export type ContextListItem = z.infer<typeof ContextListItem>;

export const ContextListResponse = z.object({
  items: z.array(ContextListItem),
  degraded: z.boolean().default(false),
});
export type ContextListResponse = z.infer<typeof ContextListResponse>;

export const ContextBlocksRequest = z.object({
  path: z.string().min(1).max(1024),
});
export type ContextBlocksRequest = z.infer<typeof ContextBlocksRequest>;

export const ContextBlocksResponse = z.object({
  path: z.string().min(1).max(1024),
  mediaType: z.string().max(200),
  totalPages: z.number().int().positive().optional(),
  blocks: z.array(ContextBlock),
});
export type ContextBlocksResponse = z.infer<typeof ContextBlocksResponse>;

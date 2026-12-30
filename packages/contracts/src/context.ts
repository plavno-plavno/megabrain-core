/**
 * Shared schemas for Space Context & hybrid vector retrieval (`space-context-stage-1`, concept v1.0).
 * Pure Zod definitions with zero runtime dependencies so every package (core, cortex, client) shares exact types.
 */
import { z } from "zod";

export const SPACE_EVENTS_TOPIC = "mb.space.events";

export const IndexStatus = z.enum(["queued", "indexing", "ready", "failed"]);
export type IndexStatus = z.infer<typeof IndexStatus>;

export const ContextSourceKind = z.enum(["file", "audio", "image", "table", "thread", "connection", "external_chat"]);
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

/** Data classification level for sources and curated contexts (`space-context-stage-5`). */
export const ContextSensitivity = z.enum(["public", "internal", "confidential"]);
export type ContextSensitivity = z.infer<typeof ContextSensitivity>;

/** Tenant-wide context governance policy stored in Cortex `tenant_policy.context_policy` (`space-context-stage-5`). */
export const TenantContextPolicy = z.object({
  blockConfidentialWithExternalTools: z.boolean().default(true),
  defaultSensitivity: ContextSensitivity.default("internal"),
  allowDepartmentPublishByUnitHead: z.boolean().default(true),
  defaultExpirationDays: z.number().int().positive().max(3650).nullable().default(null),
  allowExternalShare: z.boolean().default(false),
});
export type TenantContextPolicy = z.infer<typeof TenantContextPolicy>;

export const DEFAULT_TENANT_CONTEXT_POLICY: TenantContextPolicy = {
  blockConfidentialWithExternalTools: true,
  defaultSensitivity: "internal",
  allowDepartmentPublishByUnitHead: true,
  defaultExpirationDays: null,
  allowExternalShare: false,
};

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
  versionId: z.string().min(1).max(200).optional(),
  contextId: z.string().min(1).max(200).optional(),
  level: ContextLevel.optional(),
  sensitivity: ContextSensitivity.optional(),
  expiresAt: z.iso.datetime().optional(),
  expired: z.boolean().optional(),
  departmentName: z.string().max(200).optional(),
});
export type CitationRef = z.infer<typeof CitationRef>;

/** Structured extracted block persisted in `.derived/{path}.blocks.json` for chunking and anchored preview. */
export const ContextBlock = z.object({
  blockIndex: z.number().int().nonnegative(),
  parentId: z.string().min(1).max(200),
  sectionPath: z.string().max(500),
  text: z.string(),
  modality: ContextModality.optional(),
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

/** Normalized `[x1, y1, x2, y2]` bounding box in `[0, 1]` image coordinates. */
export const NormalizedBbox = z
  .tuple([z.number().min(0).max(1), z.number().min(0).max(1), z.number().min(0).max(1), z.number().min(0).max(1)])
  .refine(([x1, y1, x2, y2]) => x2 > x1 && y2 > y1, {
    message: "bbox must satisfy x2 > x1 and y2 > y1 within [0, 1]",
  });
export type NormalizedBbox = z.infer<typeof NormalizedBbox>;

/** Region recognized by VLM/OCR on a raster image or scanned PDF page (`space-context-stage-2`). */
export const ContextVisionRegion = z.object({
  page: z.number().int().positive().optional(),
  label: z.string().max(200).optional(),
  bbox: NormalizedBbox.optional(),
  text: z.string().min(1).max(32_000),
  modality: z.enum(["ocr", "vision"]).default("ocr"),
});
export type ContextVisionRegion = z.infer<typeof ContextVisionRegion>;

/** Cached VLM/OCR extraction persisted in `.derived/{path}.vision.json` keyed by `sha256`. */
export const ContextVisionDocument = z.object({
  version: z.literal(1),
  path: z.string().min(1).max(1024),
  mediaType: z.string().max(200),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  model: z.string().min(1).max(300),
  summary: z.string().max(32_000).default(""),
  pageCount: z.number().int().positive().optional(),
  regions: z.array(ContextVisionRegion).default([]),
});
export type ContextVisionDocument = z.infer<typeof ContextVisionDocument>;

/** Structured distilled item extracted from a Space thread (`space-context-stage-2`). */
export const ContextThreadSummaryItem = z.object({
  kind: z.enum(["decision", "fact", "action_item", "summary"]).default("summary"),
  title: z.string().min(1).max(300),
  body: z.string().min(1).max(4000),
  messageId: z.string().min(1).max(200),
  seq: z.number().int().positive(),
  windowId: z.string().min(1).max(100),
});
export type ContextThreadSummaryItem = z.infer<typeof ContextThreadSummaryItem>;

/** Cached thread summary persisted in `.derived/threads/{threadId}.summary.json` for blue/green reindexing. */
export const ContextThreadSummaryDocument = z.object({
  version: z.literal(1),
  spaceId: z.string().min(1).max(200),
  threadId: z.string().min(1).max(200),
  threadTitle: z.string().max(300).default(""),
  lastSeq: z.number().int().nonnegative(),
  updatedAt: z.iso.datetime(),
  items: z.array(ContextThreadSummaryItem).default([]),
});
export type ContextThreadSummaryDocument = z.infer<typeof ContextThreadSummaryDocument>;

const RASTER_IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp)$/i;
const RASTER_IMAGE_MIME_RE = /^image\/(png|jpe?g|webp|gif|bmp)$/i;

/** Deterministic check whether a Space path/MIME refers to a supported raster image (`space-context-stage-2`). */
export function isRasterImagePath(path: string, mediaType?: string | null): boolean {
  if (RASTER_IMAGE_EXT_RE.test(path.trim())) return true;
  if (mediaType && RASTER_IMAGE_MIME_RE.test(mediaType.split(";")[0]?.trim() ?? "")) return true;
  return false;
}

/** Deterministic `sourceKind` for a Space file (`image` for raster images, `table` for xlsx/csv/tsv, `file` otherwise). */
export function sourceKindForSpaceFile(path: string, mediaType?: string | null): "image" | "table" | "file" {
  if (isRasterImagePath(path, mediaType)) return "image";
  if (isTabularPath(path)) return "table";
  return "file";
}

/** Strict metadata-only Redpanda event on `mb.space.events` — MUST NEVER carry text, chunks, vectors, or secrets. */
const spaceEventBase = {
  id: z.string().min(1).max(200),
  tenant: z.string().min(1).max(200),
  scope: z.string().min(1).max(200),
  at: z.iso.datetime(),
};

export const ChatIndexEvent = z.strictObject({
  event: z.literal("external_chat.changed"),
  scope: z.literal("connectors"),
  at: z.iso.datetime(),
  sourceKind: z.literal("external_chat"),
  tenant: z.string().regex(/^[\w-]{1,100}$/),
  id: z.string().regex(/^[1-9]\d{0,18}$/),
  bindingId: z.uuid(),
  generation: z.number().int().positive(),
});
export type ChatIndexEvent = z.infer<typeof ChatIndexEvent>;

export const SpaceEvent = z.discriminatedUnion("event", [
  ChatIndexEvent,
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
  contextIds: z.array(z.string().min(1).max(200)).max(20).optional(),
  allowedConnections: z.array(z.string().min(1).max(200)).max(100).optional(),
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
  versionId: z.string().min(1).max(200).optional(),
  contextId: z.string().min(1).max(200).optional(),
  shareId: z.string().min(1).max(200).optional(),
  modality: ContextModality,
  title: z.string().max(500),
  sectionPath: z.string().max(500),
  snippet: z.string().max(4000),
  anchor: ContextAnchor,
  score: z.number().finite(),
  verified: z.boolean().optional(),
  sensitivity: ContextSensitivity.optional(),
  expiresAt: z.iso.datetime().optional(),
  expired: z.boolean().optional(),
  level: ContextLevel.optional(),
  departmentName: z.string().max(200).optional(),
  untrusted: z.literal(true),
});
export type ContextSearchHit = z.infer<typeof ContextSearchHit>;

export const ContextSearchResponse = z.object({
  hits: z.array(ContextSearchHit),
  degraded: z.boolean().default(false),
  degradedReason: z.string().max(200).optional(),
  generation: z.number().int().nonnegative().optional(),
  reranked: z.boolean().optional(),
  /** True if any hit came from a shared, department, or company scope (triggers `untrustedContextReadInTurn`). */
  containsSharedContext: z.boolean().default(false),
});
export type ContextSearchResponse = z.infer<typeof ContextSearchResponse>;

export const ContextReadRequest = z.object({
  file: z.object({
    mode: z.enum(["outline", "find", "slice"]),
    view: z.enum(["text", "source"]).optional(),
    from: z.number().int().min(0).max(16_777_216).optional(),
    needle: z.string().trim().min(1).max(160).optional(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  }).optional(),
  sourceId: z.string().min(1).max(1024),
  scope: z.string().min(1).max(200).optional(),
  versionId: z.string().min(1).max(200).optional(),
  threadId: z.string().min(1).max(200).optional(),
  conversationId: z.string().min(1).max(200).optional(),
  anchor: ContextAnchor.optional(),
  expandSiblings: z.boolean().default(true),
  maxChars: z.number().int().min(200).max(64_000).default(16_000),
});
export type ContextReadRequest = z.infer<typeof ContextReadRequest>;

export const ContextReadResponse = z.object({
  sha256: z.string().optional(),
  bytes: z.number().int().nonnegative().optional(),
  view: z.enum(["source", "text"]).optional(),
  totalChars: z.number().int().nonnegative().optional(),
  from: z.number().int().nonnegative().optional(),
  next: z.number().int().nonnegative().optional(),
  positions: z.array(z.number().int().nonnegative()).optional(),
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
  threadId: z.string().min(1).max(200).optional(),
  conversationId: z.string().min(1).max(200).optional(),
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
  sensitivity: ContextSensitivity.optional(),
  expiresAt: z.iso.datetime().optional(),
  expired: z.boolean().optional(),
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
  sourceScope: z.string().min(1).max(200).optional(),
  versionId: z.string().min(1).max(200).optional(),
  threadId: z.string().min(1).max(200).optional(),
  conversationId: z.string().min(1).max(200).optional(),
});
export type ContextBlocksRequest = z.infer<typeof ContextBlocksRequest>;

export const ContextBlocksResponse = z.object({
  path: z.string().min(1).max(1024),
  mediaType: z.string().max(200),
  totalPages: z.number().int().positive().optional(),
  blocks: z.array(ContextBlock),
  verified: z.boolean().optional(),
  sensitivity: ContextSensitivity.optional(),
  expiresAt: z.iso.datetime().optional(),
});
export type ContextBlocksResponse = z.infer<typeof ContextBlocksResponse>;

// --- Stage 3: Named Contexts & Sharing (`live` / `snapshot`) ---------------------------------

export const ContextMemberRefType = z.enum(["file", "prefix", "thread", "connection", "dataset", "context"]);
export type ContextMemberRefType = z.infer<typeof ContextMemberRefType>;

export const ContextShareMode = z.enum(["live", "snapshot"]);
export type ContextShareMode = z.infer<typeof ContextShareMode>;

export const ContextShareTargetType = z.enum(["conversation", "thread", "space", "user", "department"]);
export type ContextShareTargetType = z.infer<typeof ContextShareTargetType>;

export const ContextMemberInput = z.object({
  refType: ContextMemberRefType,
  refScope: z.string().min(1).max(200).optional(),
  refId: z.string().min(1).max(1024),
  pinnedVersion: z.string().min(1).max(200).optional(),
  label: z.string().max(300).optional(),
});
export type ContextMemberInput = z.infer<typeof ContextMemberInput>;

export const ContextMember = z.object({
  refType: ContextMemberRefType,
  refScope: z.string().min(1).max(200),
  refId: z.string().min(1).max(1024),
  pinnedVersion: z.string().min(1).max(200).optional(),
  label: z.string().max(300).optional(),
  addedBy: z.string().min(1).max(200),
  addedAt: z.iso.datetime(),
});
export type ContextMember = z.infer<typeof ContextMember>;

export const ContextSnapshotMember = z.object({
  refType: ContextMemberRefType,
  refScope: z.string().min(1).max(200),
  refId: z.string().min(1).max(1024),
  versionId: z.string().min(1).max(200).optional(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  label: z.string().max(300).optional(),
});
export type ContextSnapshotMember = z.infer<typeof ContextSnapshotMember>;

export const ContextSnapshotRecord = z.object({
  id: z.string().min(1).max(200),
  contextId: z.string().min(1).max(200),
  members: z.array(ContextSnapshotMember),
  createdBy: z.string().min(1).max(200),
  createdAt: z.iso.datetime(),
});
export type ContextSnapshotRecord = z.infer<typeof ContextSnapshotRecord>;

export const ContextShareRecord = z.object({
  id: z.string().min(1).max(200),
  contextId: z.string().min(1).max(200),
  mode: ContextShareMode,
  snapshotId: z.string().min(1).max(200).optional(),
  snapshotAt: z.iso.datetime().optional(),
  targetType: ContextShareTargetType,
  targetId: z.string().min(1).max(300),
  permissions: z.array(z.enum(["search", "read"])).default(["search", "read"]),
  canReshare: z.boolean().default(false),
  grantedBy: z.string().min(1).max(200),
  expiresAt: z.iso.datetime().optional(),
  revokedAt: z.iso.datetime().optional(),
  createdAt: z.iso.datetime(),
});
export type ContextShareRecord = z.infer<typeof ContextShareRecord>;

export const SharedViaInfo = z.object({
  shareId: z.string().min(1).max(200),
  mode: ContextShareMode,
  snapshotId: z.string().min(1).max(200).optional(),
  snapshotAt: z.iso.datetime().optional(),
  targetType: ContextShareTargetType,
  targetId: z.string().min(1).max(300),
  grantedBy: z.string().min(1).max(200),
  expiresAt: z.iso.datetime().optional(),
});
export type SharedViaInfo = z.infer<typeof SharedViaInfo>;

export const NamedContextSummary = z.object({
  id: z.string().min(1).max(200),
  level: ContextLevel,
  scopeId: z.string().min(1).max(200),
  spaceId: z.string().min(1).max(200).optional(),
  threadId: z.string().min(1).max(200).optional(),
  name: z.string().min(1).max(200),
  description: z.string().max(2000).default(""),
  isDefault: z.boolean().default(false),
  verified: z.boolean().default(false),
  sensitivity: ContextSensitivity.optional(),
  expiresAt: z.iso.datetime().optional(),
  expired: z.boolean().optional(),
  rules: z.record(z.string(), z.unknown()).optional(),
  departmentName: z.string().max(200).optional(),
  memberCount: z.number().int().nonnegative(),
  shareCount: z.number().int().nonnegative().default(0),
  sharedVia: SharedViaInfo.optional(),
  createdBy: z.string().min(1).max(200),
  updatedAt: z.iso.datetime(),
  archivedAt: z.iso.datetime().optional(),
});
export type NamedContextSummary = z.infer<typeof NamedContextSummary>;

export const NamedContextDetail = NamedContextSummary.extend({
  members: z.array(ContextMember),
  shares: z.array(ContextShareRecord).optional(),
  readOnly: z.boolean().default(false),
});
export type NamedContextDetail = z.infer<typeof NamedContextDetail>;

export const ActiveContextChip = z.object({
  kind: z.enum(["thread", "space", "personal", "department", "company", "named"]),
  id: z.string().min(1).max(200),
  label: z.string().min(1).max(200),
  contextId: z.string().min(1).max(200).optional(),
  shareId: z.string().min(1).max(200).optional(),
  mode: ContextShareMode.optional(),
  snapshotAt: z.iso.datetime().optional(),
  memberCount: z.number().int().nonnegative().optional(),
  sourceScope: z.string().min(1).max(200).optional(),
  verified: z.boolean().optional(),
  sensitivity: ContextSensitivity.optional(),
  expiresAt: z.iso.datetime().optional(),
  expired: z.boolean().optional(),
  level: ContextLevel.optional(),
  departmentName: z.string().max(200).optional(),
});
export type ActiveContextChip = z.infer<typeof ActiveContextChip>;

export const ActiveContextsResponse = z.object({
  items: z.array(ActiveContextChip),
  hasDepartmentContext: z.boolean().default(false),
  hasCompanyContext: z.boolean().default(false),
});
export type ActiveContextsResponse = z.infer<typeof ActiveContextsResponse>;

export const CreateNamedContextRequest = z.object({
  name: z.string().trim().min(1).max(200),
  description: z.string().max(2000).optional(),
  threadId: z.string().min(1).max(200).optional(),
  members: z.array(ContextMemberInput).max(200).optional(),
});
export type CreateNamedContextRequest = z.infer<typeof CreateNamedContextRequest>;

export const UpdateNamedContextRequest = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  description: z.string().max(2000).optional(),
  archive: z.boolean().optional(),
});
export type UpdateNamedContextRequest = z.infer<typeof UpdateNamedContextRequest>;

export const AddContextMembersRequest = z.object({
  members: z.array(ContextMemberInput).min(1).max(200),
});
export type AddContextMembersRequest = z.infer<typeof AddContextMembersRequest>;

export const RemoveContextMemberRequest = z.object({
  refType: ContextMemberRefType,
  refScope: z.string().min(1).max(200),
  refId: z.string().min(1).max(1024),
});
export type RemoveContextMemberRequest = z.infer<typeof RemoveContextMemberRequest>;

export const ShareContextRequest = z.object({
  mode: ContextShareMode,
  targetType: ContextShareTargetType,
  targetId: z.string().min(1).max(300),
  expiresAt: z.iso.datetime().optional(),
});
export type ShareContextRequest = z.infer<typeof ShareContextRequest>;

export const NamedContextsListResponse = z.object({
  contexts: z.array(NamedContextSummary),
});
export type NamedContextsListResponse = z.infer<typeof NamedContextsListResponse>;

// --- Stage 4: Tabular Files (DuckDB/In-Process), PG Datasets & DB Semantic Catalog -----------

export const TabularFormat = z.enum(["xlsx", "csv", "tsv"]);
export type TabularFormat = z.infer<typeof TabularFormat>;

export const isTabularPath = (path: string): boolean => /\.(xlsx|csv|tsv)$/i.test(path);

export const TabularCellValue = z.union([z.string(), z.number(), z.boolean(), z.null()]);
export type TabularCellValue = z.infer<typeof TabularCellValue>;

export const TabularRow = z.record(z.string(), TabularCellValue);
export type TabularRow = z.infer<typeof TabularRow>;

export const TabularColumnType = z.enum(["string", "integer", "number", "boolean", "date", "null"]);
export type TabularColumnType = z.infer<typeof TabularColumnType>;

export const ContextTableColumnProfile = z.object({
  name: z.string().min(1).max(300),
  type: TabularColumnType,
  nullCount: z.number().int().nonnegative(),
  distinctEstimate: z.number().int().nonnegative().optional(),
  min: z.union([z.string(), z.number()]).optional(),
  max: z.union([z.string(), z.number()]).optional(),
});
export type ContextTableColumnProfile = z.infer<typeof ContextTableColumnProfile>;

export const ContextTableSheetProfile = z.object({
  name: z.string().min(1).max(200),
  rowCount: z.number().int().nonnegative(),
  columns: z.array(ContextTableColumnProfile).max(500),
  sampleRows: z.array(TabularRow).max(5),
});
export type ContextTableSheetProfile = z.infer<typeof ContextTableSheetProfile>;

/** Cached schema profile persisted in S3 at `.derived/{path}.schema.json`. */
export const ContextTableSchemaDocument = z.object({
  version: z.literal(1),
  path: z.string().min(1).max(1024),
  format: TabularFormat,
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  sheets: z.array(ContextTableSheetProfile).max(50),
  truncated: z.boolean().default(false),
});
export type ContextTableSchemaDocument = z.infer<typeof ContextTableSchemaDocument>;

export const TabularFilterOp = z.enum([
  "eq",
  "ne",
  "gt",
  "gte",
  "lt",
  "lte",
  "contains",
  "starts_with",
  "in",
  "is_null",
  "not_null",
]);
export type TabularFilterOp = z.infer<typeof TabularFilterOp>;

export const TabularFilter = z.object({
  column: z.string().min(1).max(300),
  op: TabularFilterOp,
  value: z.union([TabularCellValue, z.array(TabularCellValue).max(100)]).optional(),
});
export type TabularFilter = z.infer<typeof TabularFilter>;

export const TabularAggregateFn = z.enum(["count", "sum", "avg", "min", "max"]);
export type TabularAggregateFn = z.infer<typeof TabularAggregateFn>;

export const TabularAggregate = z.object({
  fn: TabularAggregateFn,
  column: z.string().min(1).max(300).optional(),
  as: z.string().min(1).max(200),
});
export type TabularAggregate = z.infer<typeof TabularAggregate>;

export const TabularOrderBy = z.object({
  column: z.string().min(1).max(300),
  direction: z.enum(["asc", "desc"]).default("asc"),
});
export type TabularOrderBy = z.infer<typeof TabularOrderBy>;

export const ContextDatasetColumn = z.object({
  name: z.string().min(1).max(300),
  type: TabularColumnType.default("string"),
  description: z.string().max(500).optional(),
});
export type ContextDatasetColumn = z.infer<typeof ContextDatasetColumn>;

export const ContextDatasetSummary = z.object({
  id: z.string().min(1).max(200),
  scope: z.string().min(1).max(200),
  name: z.string().min(1).max(200),
  description: z.string().max(2000).default(""),
  columns: z.array(ContextDatasetColumn).max(200),
  rowCount: z.number().int().nonnegative(),
  versionId: z.string().min(1).max(200),
  createdBy: z.string().min(1).max(200),
  updatedAt: z.iso.datetime(),
  archivedAt: z.iso.datetime().optional(),
});
export type ContextDatasetSummary = z.infer<typeof ContextDatasetSummary>;

export const ContextDatasetRecord = ContextDatasetSummary.extend({
  rows: z.array(TabularRow),
});
export type ContextDatasetRecord = z.infer<typeof ContextDatasetRecord>;

export const CreateDatasetRequest = z.object({
  name: z.string().trim().min(1).max(200),
  description: z.string().max(2000).optional(),
  columns: z.array(ContextDatasetColumn).min(1).max(200),
  rows: z.array(TabularRow).max(50_000).optional(),
});
export type CreateDatasetRequest = z.infer<typeof CreateDatasetRequest>;

export const UpsertDatasetRowsRequest = z.object({
  columns: z.array(ContextDatasetColumn).min(1).max(200).optional(),
  rows: z.array(TabularRow).max(50_000),
  mode: z.enum(["replace", "append"]).default("replace"),
});
export type UpsertDatasetRowsRequest = z.infer<typeof UpsertDatasetRowsRequest>;

export const DbCatalogColumn = z.object({
  name: z.string().min(1).max(300),
  type: z.string().min(1).max(200),
  nullable: z.boolean().optional(),
  description: z.string().max(500).optional(),
});
export type DbCatalogColumn = z.infer<typeof DbCatalogColumn>;

export const DbCatalogForeignKey = z.object({
  column: z.string().min(1).max(300),
  referencesTable: z.string().min(1).max(300),
  referencesColumn: z.string().min(1).max(300),
});
export type DbCatalogForeignKey = z.infer<typeof DbCatalogForeignKey>;

export const DbCatalogEntry = z.object({
  connectionId: z.string().min(1).max(200),
  scope: z.string().min(1).max(200),
  engine: z.string().min(1).max(100),
  title: z.string().max(300),
  schemaName: z.string().max(200).default("public"),
  tableName: z.string().min(1).max(300),
  columns: z.array(DbCatalogColumn).max(500),
  foreignKeys: z.array(DbCatalogForeignKey).max(200).default([]),
  description: z.string().max(2000).default(""),
  sampleQueries: z.array(z.string().max(1000)).max(10).default([]),
  allowedTools: z.array(z.string().min(1).max(200)).max(20).default([]),
  updatedAt: z.iso.datetime(),
});
export type DbCatalogEntry = z.infer<typeof DbCatalogEntry>;

export const DbCatalogQueryMatch = z.object({
  connectionId: z.string().min(1).max(200),
  engine: z.string().min(1).max(100),
  title: z.string().max(300),
  schemaName: z.string().max(200),
  tableName: z.string().min(1).max(300),
  columns: z.array(DbCatalogColumn),
  foreignKeys: z.array(DbCatalogForeignKey),
  description: z.string().max(2000),
  sampleQueries: z.array(z.string().max(1000)),
  sqlTool: z.string().min(1).max(200).optional(),
  anchor: z.object({
    kind: z.literal("db"),
    connectionId: z.string().min(1).max(200),
    table: z.string().min(1).max(200),
  }),
});
export type DbCatalogQueryMatch = z.infer<typeof DbCatalogQueryMatch>;

export const ContextQueryRequest = z.object({
  sourceType: z.enum(["file", "dataset", "db"]),
  path: z.string().min(1).max(1024).optional(),
  sheet: z.string().min(1).max(200).optional(),
  datasetId: z.string().min(1).max(200).optional(),
  connectionId: z.string().min(1).max(200).optional(),
  query: z.string().max(1000).optional(),
  sql: z.string().max(8000).optional(),
  select: z.array(z.string().min(1).max(300)).max(100).optional(),
  filters: z.array(TabularFilter).max(50).optional(),
  groupBy: z.array(z.string().min(1).max(300)).max(20).optional(),
  aggregates: z.array(TabularAggregate).max(30).optional(),
  orderBy: z.array(TabularOrderBy).max(10).optional(),
  limit: z.number().int().min(1).max(200).default(50),
  offset: z.number().int().nonnegative().default(0),
  sourceScope: z.string().min(1).max(200).optional(),
  versionId: z.string().min(1).max(200).optional(),
  threadId: z.string().min(1).max(200).optional(),
  conversationId: z.string().min(1).max(200).optional(),
  allowedConnections: z.array(z.string().min(1).max(200)).max(100).optional(),
});
export type ContextQueryRequest = z.infer<typeof ContextQueryRequest>;

export const ContextQueryResponse = z.object({
  sourceType: z.enum(["file", "dataset", "db"]),
  engine: z.enum(["duckdb", "in_process", "pg_dataset", "db_catalog"]),
  sheet: z.string().max(200).optional(),
  columns: z.array(z.string().max(300)).default([]),
  rows: z.array(TabularRow).default([]),
  totalMatched: z.number().int().nonnegative().default(0),
  truncated: z.boolean().default(false),
  anchor: ContextAnchor.optional(),
  dbMatches: z.array(DbCatalogQueryMatch).optional(),
  containsSharedContext: z.boolean().default(false),
  untrusted: z.literal(true),
});
export type ContextQueryResponse = z.infer<typeof ContextQueryResponse>;

export const TablePreviewSheet = z.object({
  name: z.string().min(1).max(200),
  columns: z.array(z.string().max(300)).max(500),
  rows: z.array(TabularRow).max(500),
  totalRows: z.number().int().nonnegative(),
  truncated: z.boolean().default(false),
});
export type TablePreviewSheet = z.infer<typeof TablePreviewSheet>;

export const ContextTablePreviewRequest = z.object({
  path: z.string().min(1).max(1024),
  sourceScope: z.string().min(1).max(200).optional(),
  versionId: z.string().min(1).max(200).optional(),
  threadId: z.string().min(1).max(200).optional(),
  conversationId: z.string().min(1).max(200).optional(),
});
export type ContextTablePreviewRequest = z.infer<typeof ContextTablePreviewRequest>;

export const ContextTablePreviewResponse = z.object({
  path: z.string().min(1).max(1024),
  format: TabularFormat,
  sheets: z.array(TablePreviewSheet).max(50),
  verified: z.boolean().optional(),
  sensitivity: ContextSensitivity.optional(),
  expiresAt: z.iso.datetime().optional(),
});
export type ContextTablePreviewResponse = z.infer<typeof ContextTablePreviewResponse>;

// --- Stage 5: Org-Level Governance & Metadata-Only Admin API (`space-context-stage-5`) --------

/** Metadata-only summary of an indexed source for Cortex Admin Console (NEVER carries text, chunks, or vectors). */
export const InternalContextSourceSummary = z.strictObject({
  scope: z.string().min(1).max(200),
  sourceKind: ContextSourceKind,
  sourceId: z.string().min(1).max(1024),
  versionId: z.string().min(1).max(200),
  originThreadId: z.string().min(1).max(200).optional(),
  status: z.enum(["queued", "indexing", "ready", "failed", "deleted"]),
  chunkCount: z.number().int().nonnegative(),
  verified: z.boolean(),
  sensitivity: ContextSensitivity,
  expiresAt: z.iso.datetime().optional(),
  expired: z.boolean(),
  embedModel: z.string().max(200).optional(),
  updatedAt: z.iso.datetime(),
});
export type InternalContextSourceSummary = z.infer<typeof InternalContextSourceSummary>;

export const InternalContextSourcesResponse = z.strictObject({
  sources: z.array(InternalContextSourceSummary),
});
export type InternalContextSourcesResponse = z.infer<typeof InternalContextSourcesResponse>;

export const InternalCreateOrgContextRequest = z.strictObject({
  level: z.enum(["department", "company"]),
  departmentId: z.number().int().positive().optional(),
  name: z.string().trim().min(1).max(200),
  description: z.string().max(2000).optional(),
  verified: z.boolean().optional(),
  sensitivity: ContextSensitivity.optional(),
  expiresAt: z.iso.datetime().nullable().optional(),
  isDefault: z.boolean().optional(),
  rules: z.record(z.string(), z.unknown()).optional(),
  createdBy: z.string().min(1).max(200),
  members: z.array(ContextMemberInput).max(200).optional(),
});
export type InternalCreateOrgContextRequest = z.infer<typeof InternalCreateOrgContextRequest>;

export const InternalCurateContextRequest = z.strictObject({
  name: z.string().trim().min(1).max(200).optional(),
  description: z.string().max(2000).optional(),
  verified: z.boolean().optional(),
  sensitivity: ContextSensitivity.optional(),
  expiresAt: z.iso.datetime().nullable().optional(),
  isDefault: z.boolean().optional(),
  rules: z.record(z.string(), z.unknown()).optional(),
  archive: z.boolean().optional(),
});
export type InternalCurateContextRequest = z.infer<typeof InternalCurateContextRequest>;

export const InternalPromoteContextRequest = z.strictObject({
  actor: z.string().min(1).max(200),
  members: z.array(ContextMemberInput).min(1).max(200),
  verified: z.boolean().optional(),
  sensitivity: ContextSensitivity.optional(),
  expiresAt: z.iso.datetime().nullable().optional(),
});
export type InternalPromoteContextRequest = z.infer<typeof InternalPromoteContextRequest>;

export const InternalCurateSourceRequest = z.strictObject({
  scope: z.string().min(1).max(200),
  sourceKind: ContextSourceKind,
  sourceId: z.string().min(1).max(1024),
  verified: z.boolean().optional(),
  sensitivity: ContextSensitivity.optional(),
  expiresAt: z.iso.datetime().nullable().optional(),
});
export type InternalCurateSourceRequest = z.infer<typeof InternalCurateSourceRequest>;

import { ReactionEvent, MessageAction, InteractionResult, messageMeta, type MessageMeta } from "./interactions.js";
/**
 * Client↔gateway protocol (`client-gateway` spec, concept 4.2).
 *
 * All messages are JSON objects using a single envelope with a `type` field. Protocol version is `PROTOCOL_VERSION`;
 * the client sends it in `client.hello`. Conversation stream messages carry `cursor`, the stream position
 * used by the client to resume the stream after a disconnect (`stream.resume`).
 */
import { z } from "zod";
import {
  ActiveContextChip,
  CitationRef,
  ContextBlock,
  ContextMember,
  ContextMemberInput,
  ContextMemberRefType,
  ContextSensitivity,
  ContextShareMode,
  ContextShareRecord,
  ContextShareTargetType,
  IndexStatus,
  NamedContextDetail,
  NamedContextSummary,
  TablePreviewSheet,
  TabularFormat,
} from "./context.js";
import { QuotaExceededDetail } from "./quotas.js";
import {
  decodedBase64ByteLength,
  FileEncoding,
  isValidBase64,
  MAX_BASE64_PAYLOAD_CHARS,
  MAX_BINARY_PAYLOAD_BYTES,
  SpacePath,
} from "./space.js";

export const PROTOCOL_VERSION = 1;

const id = z.string().min(1).max(200);
const text = z.string().max(200_000);

/** Event position in the conversation stream. Opaque string; the client does not need to compare cursors. */
export const Cursor = z.string().min(1).max(100);
export type Cursor = z.infer<typeof Cursor>;

/** Local tools that a device may advertise in stage 1 (`device-tools-bridge` spec). */
export const LocalToolName = z.enum(["fs.list", "fs.stat", "fs.search", "fs.read", "fs.upload"]);
export type LocalToolName = z.infer<typeof LocalToolName>;

/** Folder opened by the user. Local tools address files as "folder + relative path". */
export const WorkspaceRoot = z.object({
  id: id,
  name: z.string().min(1).max(500),
  path: z.string().min(1).max(4096),
});
export type WorkspaceRoot = z.infer<typeof WorkspaceRoot>;

/** `error` error codes. */
export const ErrorCode = z.enum([
  "unknown_type",
  "invalid_message",
  "auth_failed",
  "auth_expired",
  "forbidden",
  "not_found",
  "device_mismatch",
  "conflict",
  "timeout",
  "rate_limited",
  "quota_exceeded",
  "unavailable",
  "internal",
]);
export type ErrorCode = z.infer<typeof ErrorCode>;

// ---------------------------------------------------------------------------------------------
// Client → gateway
// ---------------------------------------------------------------------------------------------

export const ClientHello = z.object({
  type: z.literal("client.hello"),
  protocol: z.literal(PROTOCOL_VERSION),
  deviceId: id,
  capabilities: z.array(LocalToolName).max(20),
  roots: z.array(WorkspaceRoot).max(100),
});

export const AuthorAttribution = z.object({
  kind: z.enum(["user", "agent"]),
  id,
  name: z.string().min(1).max(200),
  agentVersion: z.number().int().positive().optional(),
});
export type AuthorAttribution = z.infer<typeof AuthorAttribution>;

export const UserMessage = z.object({
  type: z.literal("user.message"),
  /** Client-supplied ID: retrying with the same value does not create a duplicate turn. */
  clientMessageId: id,
  text: text.min(1),
  /** Owner space or shared Space files attached to the turn (`inbox/…`, `docs/…`, `artifacts/…` paths). */
  attachments: z.array(z.string().min(1).max(1024)).max(10).optional(),
  /** Shared space and thread context; if omitted, the turn goes to the personal harness. */
  spaceId: id.optional(),
  threadId: id.optional(),
  /** Recipients (`agent:{id}`, `user:{id}`) and Space routing markers (`team:auto`, `team:follow:{runId}`). */
  mentions: z.array(id).max(20).optional(),
});

// Space files (`client-gateway` spec, `collaborative-spaces`). When `spaceId` is set,
// the gateway calls the Space service on behalf of the member with the corresponding role; otherwise, the personal space.
const requestId = id;

export const FilesList = z.object({
  type: z.literal("files.list"),
  requestId,
  /** Section prefix: `inbox/`, `docs/`, `artifacts/`; if omitted, all sections except internal. */
  prefix: z.string().max(1024).optional(),
  spaceId: id.optional(),
});

export const FilesUpload = z.object({
  type: z.literal("files.upload"),
  requestId,
  /** Filename without path; the file is placed in `inbox/`. */
  name: z.string().min(1).max(255),
  size: z.number().int().nonnegative(),
  mediaType: z.string().max(200).optional(),
  spaceId: id.optional(),
  /** Originating Space thread ID (`space-context-stage-1`). */
  originThreadId: id.optional(),
});

export const FilesUploadConfirm = z.object({
  type: z.literal("files.upload.confirm"),
  requestId,
  uploadId: id,
  size: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  /** Text extracted by the client from PDF, DOCX, XLSX: the agent reads this instead of the binary file. */
  text: z.string().max(2_000_000).optional(),
  spaceId: id.optional(),
});

export const FilesDownload = z.object({
  type: z.literal("files.download"),
  requestId,
  path: z.string().min(1).max(1024),
  spaceId: id.optional(),
});

// User conversations (`client-gateway` spec, "Conversation list and switching"). Target is the harness from the token.
const conversationId = z.string().min(1).max(100);

export const ConversationsList = z.object({ type: z.literal("conversations.list"), requestId });
/** Conversation text without switching: current or archived. */
export const ConversationsRead = z.object({ type: z.literal("conversations.read"), requestId, conversationId });
/** Make a conversation current; without `conversationId`, start a new one. */
export const ConversationsSwitch = z.object({ type: z.literal("conversations.switch"), requestId, conversationId: conversationId.optional() });

/** Write a text or binary (base64) space file from the client editor; creates a new version. */
export const FilesWrite = z
  .object({
    type: z.literal("files.write"),
    requestId,
    path: z.string().min(1).max(1024),
    content: z.string().max(MAX_BASE64_PAYLOAD_CHARS),
    encoding: FileEncoding.optional(),
    mediaType: z.string().max(200).optional(),
    spaceId: id.optional(),
    expectedSha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    originThreadId: id.optional(),
  })
  .superRefine((v, ctx) => {
    const enc = v.encoding ?? "utf8";
    if (enc === "base64") {
      if (!isValidBase64(v.content)) {
        ctx.addIssue({ code: "custom", path: ["content"], message: "content must be valid base64" });
        return;
      }
      if (decodedBase64ByteLength(v.content) > MAX_BINARY_PAYLOAD_BYTES) {
        ctx.addIssue({
          code: "custom",
          path: ["content"],
          message: "decoded base64 payload must not exceed 10 MiB",
        });
      }
      return;
    }
    if (v.content.length > 2_000_000) {
      ctx.addIssue({
        code: "custom",
        path: ["content"],
        message: "utf8 content must not exceed 2_000_000 characters",
      });
    }
  });

/** Delete an owner file; previous versions remain in storage. */
export const FilesDelete = z.object({
  type: z.literal("files.delete"),
  requestId,
  path: z.string().min(1).max(1024),
  spaceId: id.optional(),
});

// Shared space subscriptions and threads (`collaborative-spaces` spec).
const HistoryTag = z.string().regex(/^[a-f0-9]{64}$/);
export const SpaceSubscribe = z.object({
  /** Opt-in conditional history. "miss" requests the first tagged page. */
  historyTag: z.union([HistoryTag, z.literal("miss")]).optional(),
  pageSize: z.number().int().min(1).max(50).optional(),
  type: z.literal("space.subscribe"),
  spaceId: id,
  threadId: id,
  cursor: Cursor.optional(),
});
export const SpaceUnsubscribe = z.object({
  type: z.literal("space.unsubscribe"),
  spaceId: id,
  threadId: id,
});
export const ThreadsList = z.object({ type: z.literal("threads.list"), requestId, spaceId: id });
export const ThreadsCreate = z.object({
  type: z.literal("threads.create"),
  requestId,
  spaceId: id,
  title: z.string().trim().min(1).max(200),
});
export const ThreadsRead = z.object({
  beforeSeq: z.number().int().positive().safe().optional(),
  type: z.literal("threads.read"),
  requestId,
  spaceId: id,
  threadId: id,
});
export const ThreadsDelete = z.object({
  type: z.literal("threads.delete"),
  requestId,
  spaceId: id,
  threadId: id,
});
export const ArtifactsPin = z.object({
  type: z.literal("artifacts.pin"),
  requestId,
  spaceId: id,
  artifactId: id,
  pinned: z.boolean(),
  tags: z.array(z.string().min(1).max(100)).max(50).optional(),
});

export const ThreadNotifyMode = z.enum(["all", "mentions", "muted"]);
export type ThreadNotifyMode = z.infer<typeof ThreadNotifyMode>;

export const SpacesUnreadSync = z.object({
  type: z.literal("spaces.unread.sync"),
  requestId,
});
export const ThreadMarkRead = z.object({
  type: z.literal("thread.mark_read"),
  requestId: requestId.optional(),
  spaceId: id,
  threadId: id,
  seq: z.number().int().nonnegative(),
});
export const ThreadReadersRequest = z.object({
  type: z.literal("thread.readers"),
  requestId,
  spaceId: id,
  threadId: id,
  seq: z.number().int().positive(),
});
export const ThreadNotifyModeSet = z.object({
  type: z.literal("thread.notify_mode"),
  requestId,
  spaceId: id,
  threadId: id,
  mode: ThreadNotifyMode,
});

// Workspace global search (`workspace-search` spec, concept 11.10).
export const SearchEntityKind = z.enum(["space", "conversation", "personal_message", "thread", "thread_message", "file"]);
export type SearchEntityKind = z.infer<typeof SearchEntityKind>;

export const SearchScope = z.enum(["personal", "space"]);
export type SearchScope = z.infer<typeof SearchScope>;

export const SearchFileSection = z.enum(["inbox/", "docs/", "artifacts/"]);
export type SearchFileSection = z.infer<typeof SearchFileSection>;

export const SearchHighlightSpan = z.object({
  start: z.number().int().nonnegative(),
  end: z.number().int().nonnegative(),
});
export type SearchHighlightSpan = z.infer<typeof SearchHighlightSpan>;

export const SearchAuthor = z.object({
  kind: z.enum(["user", "agent"]),
  id,
  name: z.string().max(200).optional(),
});
export type SearchAuthor = z.infer<typeof SearchAuthor>;

export const SearchTotalByCategory = z.object({
  spaces: z.number().int().nonnegative(),
  chats: z.number().int().nonnegative(),
  threads: z.number().int().nonnegative(),
  files: z.number().int().nonnegative(),
});
export type SearchTotalByCategory = z.infer<typeof SearchTotalByCategory>;

export const SearchQuery = z.object({
  type: z.literal("search.query"),
  requestId,
  query: z.string().trim().min(1).max(200),
  types: z.array(SearchEntityKind).min(1).max(6).optional(),
  spaceId: id.optional(),
  limit: z.number().int().min(1).max(50).optional(),
  offset: z.number().int().nonnegative().optional(),
});

export const SearchContext = z
  .object({
    type: z.literal("search.context"),
    requestId,
    scope: SearchScope,
    spaceId: id.optional(),
    conversationId: conversationId.optional(),
    threadId: id.optional(),
    messageId: id,
    seq: z.number().int().positive().optional(),
    radius: z.number().int().min(1).max(100).optional(),
  })
  .superRefine((v, ctx) => {
    if (v.scope === "personal") {
      if (!v.conversationId) {
        ctx.addIssue({ code: "custom", path: ["conversationId"], message: "conversationId is required for personal scope" });
      }
      if (v.spaceId !== undefined) {
        ctx.addIssue({ code: "custom", path: ["spaceId"], message: "spaceId is not allowed for personal scope" });
      }
      if (v.threadId !== undefined) {
        ctx.addIssue({ code: "custom", path: ["threadId"], message: "threadId is not allowed for personal scope" });
      }
    } else {
      if (!v.spaceId) {
        ctx.addIssue({ code: "custom", path: ["spaceId"], message: "spaceId is required for space scope" });
      }
      if (!v.threadId) {
        ctx.addIssue({ code: "custom", path: ["threadId"], message: "threadId is required for space scope" });
      }
      if (v.conversationId !== undefined) {
        ctx.addIssue({ code: "custom", path: ["conversationId"], message: "conversationId is not allowed for space scope" });
      }
    }
  });

export const ApprovalDecision = z.object({
  type: z.literal("approval.decision"),
  requestId: id,
  /** Client-supplied decision ID: retrying the same decision does not create a duplicate. */
  decisionId: id,
  decision: z.enum(["approve", "reject"]),
});

export const TaskCancel = z.object({ type: z.literal("task.cancel"), taskId: id });
export const TaskPause = z.object({ type: z.literal("task.pause"), taskId: id });

export const StreamResume = z.object({
  type: z.literal("stream.resume"),
  approvalInbox: z.boolean().optional(),
  /** Cursor of the last received event; without a cursor, streams from the start of retained history. */
  cursor: Cursor.optional(),
});

export const DeviceError = z.object({
  code: z.enum([
    "denied_by_user",
    "denied_by_policy",
    "outside_roots",
    "not_found",
    "too_large",
    "unsupported",
    "timeout",
    "failed",
  ]),
  message: z.string().max(2000),
});

export const DeviceResult = z.discriminatedUnion("ok", [
  z.object({ type: z.literal("device.result"), callId: id, ok: z.literal(true), result: z.unknown() }),
  z.object({ type: z.literal("device.result"), callId: id, ok: z.literal(false), error: DeviceError }),
]);

export const ContextBlocksRead = z.object({
  type: z.literal("context.blocks"),
  requestId,
  path: z.string().min(1).max(1024),
  spaceId: id.optional(),
  sourceScope: id.optional(),
  versionId: id.optional(),
  threadId: id.optional(),
  conversationId: id.optional(),
});

export const ContextTableRead = z.object({
  type: z.literal("context.table"),
  requestId,
  path: z.string().min(1).max(1024),
  spaceId: id.optional(),
  sourceScope: id.optional(),
  versionId: id.optional(),
  threadId: id.optional(),
  conversationId: id.optional(),
});

export const ContextsList = z.object({
  type: z.literal("contexts.list"),
  requestId,
  spaceId: id.optional(),
  includeShared: z.boolean().optional(),
});

export const ContextsActive = z.object({
  type: z.literal("contexts.active"),
  requestId,
  spaceId: id.optional(),
  threadId: id.optional(),
  conversationId: id.optional(),
});

export const ContextsGet = z.object({
  type: z.literal("contexts.get"),
  requestId,
  contextId: id,
  spaceId: id.optional(),
  threadId: id.optional(),
  conversationId: id.optional(),
});

export const ContextsCreate = z.object({
  type: z.literal("contexts.create"),
  requestId,
  spaceId: id.optional(),
  name: z.string().trim().min(1).max(200),
  description: z.string().max(2000).optional(),
  threadId: id.optional(),
  members: z.array(ContextMemberInput).max(200).optional(),
});

export const ContextsUpdate = z.object({
  type: z.literal("contexts.update"),
  requestId,
  contextId: id,
  spaceId: id.optional(),
  name: z.string().trim().min(1).max(200).optional(),
  description: z.string().max(2000).optional(),
  archive: z.boolean().optional(),
});

export const ContextsMembersAdd = z.object({
  type: z.literal("contexts.members.add"),
  requestId,
  contextId: id,
  spaceId: id.optional(),
  members: z.array(ContextMemberInput).min(1).max(200),
});

export const ContextsMembersRemove = z.object({
  type: z.literal("contexts.members.remove"),
  requestId,
  contextId: id,
  spaceId: id.optional(),
  refType: ContextMemberRefType,
  refScope: id,
  refId: z.string().min(1).max(1024),
});

export const ContextsShare = z.object({
  type: z.literal("contexts.share"),
  requestId,
  contextId: id,
  spaceId: id.optional(),
  mode: ContextShareMode,
  targetType: ContextShareTargetType,
  targetId: z.string().min(1).max(300),
  expiresAt: z.iso.datetime().optional(),
});

export const ContextsShareRevoke = z.object({
  type: z.literal("contexts.share.revoke"),
  requestId,
  contextId: id,
  shareId: id,
  spaceId: id.optional(),
});

export const ClientMessage = z.union([
  ClientHello,
  UserMessage,
  ApprovalDecision,
  TaskCancel,
  TaskPause,
  StreamResume,
  DeviceResult,
  FilesList,
  FilesUpload,
  FilesUploadConfirm,
  FilesDownload,
  FilesWrite,
  FilesDelete,
  MessageAction,
  ConversationsList,
  ConversationsRead,
  ConversationsSwitch,
  SpaceSubscribe,
  SpaceUnsubscribe,
  ThreadsList,
  ThreadsCreate,
  ThreadsRead,
  ThreadsDelete,
  ArtifactsPin,
  SpacesUnreadSync,
  ThreadMarkRead,
  ThreadReadersRequest,
  ThreadNotifyModeSet,
  SearchQuery,
  SearchContext,
  ContextBlocksRead,
  ContextTableRead,
  ContextsList,
  ContextsActive,
  ContextsGet,
  ContextsCreate,
  ContextsUpdate,
  ContextsMembersAdd,
  ContextsMembersRemove,
  ContextsShare,
  ContextsShareRevoke,
]);
export type ClientMessage = z.infer<typeof ClientMessage>;

export const CLIENT_MESSAGE_TYPES = [
  "client.hello",
  "user.message",
  "approval.decision",
  "task.cancel",
  "task.pause",
  "stream.resume",
  "device.result",
  "files.list",
  "files.upload",
  "files.upload.confirm",
  "files.download",
  "files.write",
  "files.delete",
  "conversations.action",
  "conversations.list",
  "conversations.read",
  "conversations.switch",
  "space.subscribe",
  "space.unsubscribe",
  "threads.list",
  "threads.create",
  "threads.read",
  "threads.delete",
  "artifacts.pin",
  "spaces.unread.sync",
  "thread.mark_read",
  "thread.readers",
  "thread.notify_mode",
  "search.query",
  "search.context",
  "context.blocks",
  "context.table",
  "contexts.list",
  "contexts.active",
  "contexts.get",
  "contexts.create",
  "contexts.update",
  "contexts.members.add",
  "contexts.members.remove",
  "contexts.share",
  "contexts.share.revoke",
] as const;
export type ClientMessageType = (typeof CLIENT_MESSAGE_TYPES)[number];

// ---------------------------------------------------------------------------------------------
// Gateway → client
// ---------------------------------------------------------------------------------------------

/** Fields common to conversation stream events. */
const streamed = { cursor: Cursor, originConversationId: conversationId.optional() };
const spaceContext = {
  spaceId: id.optional(),
  threadId: id.optional(),
  runId: id.optional(),
  author: AuthorAttribution.optional(),
};

export const AssistantDelta = z.object({
  type: z.literal("assistant.delta"),
  ...streamed,
  ...spaceContext,
  responseId: id,
  text: text,
});

/** Partial response `responseId` cancelled: model call retried after failure, chunks will arrive anew. */
export const AssistantReset = z.object({
  type: z.literal("assistant.reset"),
  ...streamed,
  ...spaceContext,
  responseId: id,
});

export const AssistantMessage = z.object({
  type: z.literal("assistant.message"),
  ...streamed,
  ...spaceContext,
  responseId: id,
  text: text,
  citations: z.array(CitationRef).max(50).optional(),
  seq: z.number().int().positive().optional(),
  ts: z.string().max(40).optional(),
});

export const ThreadMessage = z.object({
  ...messageMeta,
  type: z.literal("thread.message"),
  ...streamed,
  messageId: id,
  spaceId: id,
  threadId: id,
  author: AuthorAttribution,
  text: text,
  attachments: z.array(z.string().max(1024)).max(10).optional(),
  seq: z.number().int().positive().optional(),
  ts: z.string().max(40).optional(),
});

export const ToolStarted = z.object({
  type: z.literal("tool.started"),
  ...streamed,
  ...spaceContext,
  toolCallId: id,
  tool: z.string().min(1).max(200),
  /** Short description for the progress indicator; arguments with paths and data are excluded. */
  summary: z.string().max(500).optional(),
});

/** Optional verification metadata attached when an HTML page artifact is produced by `page.create@1`. */
export const ArtifactPageMeta = z.object({
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  status: z.enum(["passed", "passed_with_warnings", "best_effort"]),
  electron: z.string().min(1).max(40),
  reportPath: z.string().max(1024).optional(),
  revisionOf: z.string().min(1).max(1024).optional(),
  kind: z.string().max(100).optional(),
});
export type ArtifactPageMeta = z.infer<typeof ArtifactPageMeta>;

/** Optional structured document metadata attached when a `.docx` artifact is produced by `doc.create@1` or `doc.edit@1`. */
export const ArtifactDocMeta = z.object({
  pageCount: z.number().int().positive().optional(),
  wordCount: z.number().int().nonnegative(),
  sectionsCount: z.number().int().nonnegative(),
  fidelity: z.enum(["lossless", "imported"]),
  visualStatus: z.enum(["passed", "skipped", "warnings"]).optional(),
  visualIssues: z.array(z.string().max(500)).max(20).optional(),
});
export type ArtifactDocMeta = z.infer<typeof ArtifactDocMeta>;

export const ToolFinished = z.object({
  type: z.literal("tool.finished"),
  ...streamed,
  ...spaceContext,
  toolCallId: id,
  tool: z.string().min(1).max(200),
  outcome: z.enum(["ok", "failed", "denied", "rejected", "cancelled"]),
  /** Saved artifact (`space.save_artifact`, `page.create`, `doc.create`, `doc.edit`): the owner sees a card and can open the file. */
  artifact: z
    .object({
      path: z.string().max(1024),
      title: z.string().max(500),
      mediaType: z.string().max(200),
      page: ArtifactPageMeta.optional(),
      doc: ArtifactDocMeta.optional(),
    })
    .optional(),
});

/** Safe raster thumbnail reference for `page.progress`: Space path inside `artifacts/` or raster `data:` URI (≤ 512 KB binary). */
export const PageThumbnail = z.union([
  SpacePath.refine((p) => p.startsWith("artifacts/"), "thumbnail path must start with artifacts/"),
  z
    .string()
    .max(700_000)
    .regex(/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/, "thumbnail must be raster PNG/JPEG/WebP data URI")
    .refine((uri) => {
      const b64 = uri.slice(uri.indexOf(",") + 1);
      const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
      return Math.floor((b64.length * 3) / 4) - pad <= 512 * 1024;
    }, "thumbnail data URI must not exceed 512 KB"),
]);
export type PageThumbnail = z.infer<typeof PageThumbnail>;

export const PageProgressPhase = z.enum(["analyze", "plan", "generate", "behavior", "check", "visual", "snapshot", "done", "failed"]);
export type PageProgressPhase = z.infer<typeof PageProgressPhase>;

/** Durable progress event emitted by delegated `page-builder` runs into the parent conversation/thread stream. */
export const PageProgress = z.object({
  type: z.literal("page.progress"),
  ...streamed,
  spaceId: id.optional(),
  threadId: id.optional(),
  author: AuthorAttribution.optional(),
  /** Child `page-builder` run ID. */
  runId: id,
  parentRunId: id,
  phase: PageProgressPhase,
  iteration: z.number().int().nonnegative(),
  maxIterations: z.number().int().min(1).max(8),
  message: z.string().max(500).optional(),
  checks: z.object({ errors: z.number().int().nonnegative(), warnings: z.number().int().nonnegative() }).optional(),
  plan: z.object({ title: z.string().max(300), sections: z.array(z.string().max(300)).max(50) }).optional(),
  behavior: z.object({ passed: z.number().int().nonnegative(), total: z.number().int().positive() }).optional(),
  review: z.object({ overall: z.number().min(0).max(5), pass: z.boolean() }).optional(),
  thumbnail: PageThumbnail.optional(),
});

export const ApprovalRequest = z.object({
  type: z.literal("approval.request"),
  expiresAt: z.string().optional(),
  ...streamed,
  spaceId: id.optional(),
  threadId: id.optional(),
  author: AuthorAttribution.optional(),
  requestId: id,
  tool: z.string().min(1).max(200),
  /** Call arguments formatted for human display. */
  args: z.record(z.string(), z.unknown()),
  /** Run requesting approval: user's harness or a farm agent run. */
  runId: id,
  agent: z.object({ id: id, version: z.number().int().positive() }).optional(),
  /** Scope of user approval: a single call or until the end of the approval session (`once`). */
  scope: z.enum(["call", "session"]),
  /** Reason approval was triggered (`policy`, `local_read`, or `untrusted_context`). */
  reason: z.enum(["policy", "local_read", "untrusted_context"]).optional(),
});

/** Approval request is no longer pending: resolved (possibly from another device), withdrawn, or expired. */
export const ApprovalResolved = z.object({
  type: z.literal("approval.resolved"),
  ...streamed,
  ...spaceContext,
  requestId: id,
  outcome: z.enum(["approved", "rejected", "withdrawn", "expired"]),
});

/** Out-of-band private projection. Independent of conversation and thread cursors. */
export const ApprovalInbox = z.object({
  type: z.literal("approval.inbox"),
  items: z.array(ApprovalRequest.omit({type:true,cursor:true}).extend({
    initiatedBy: id, at: z.string(), outcome: ApprovalResolved.shape.outcome.optional(),
  })),
});
export type ApprovalInbox = z.infer<typeof ApprovalInbox>;

export const TaskUpdate = z.object({
  type: z.literal("task.update"),
  initiatedBy: id.optional(),
  ...streamed,
  ...spaceContext,
  taskId: id,
  kind: z.enum(["agent_run", "watch"]),
  title: z.string().max(500),
  status: z.enum(["running", "paused", "waiting_approval", "completed", "failed", "cancelled", "expired"]),
  summary: z.string().max(4000).optional(),
});

export const Notification = z.object({
  type: z.literal("notification"),
  ...streamed,
  notificationId: id,
  title: z.string().max(500),
  body: z.string().max(4000),
  link: z.string().max(2000).optional(),
});

/** Harness switched the current conversation: the device displays it, fetching text via `conversations.read`. */
export const ConversationSwitched = z.object({
  type: z.literal("conversation.switched"),
  ...streamed,
  conversationId,
});

/** Durable hard-stop event emitted when a user, department, or tenant token quota is exhausted (`token-quotas`). */
export const QuotaExceeded = z.object({
  type: z.literal("quota.exceeded"),
  ...streamed,
  ...spaceContext,
  quota: QuotaExceededDetail,
  message: z.string().max(500).optional(),
});

/** Dialog or thread message formatted for display. */
export const ShownMessage = z.object({
  ...messageMeta,
  role: z.enum(["user", "assistant"]),
  id: id,
  text: text,
  attachments: z.array(z.string().max(1024)).max(10).optional(),
  spaceId: id.optional(),
  threadId: id.optional(),
  runId: id.optional(),
  author: AuthorAttribution.optional(),
  ts: z.string().max(40).optional(),
  seq: z.number().int().positive().optional(),
  citations: z.array(CitationRef).max(50).optional(),
});

/** Dialog or thread snapshot: returned instead of a gap when the client cursor is older than the stored stream. */
export const StreamSnapshot = z.object({
  historyTag: HistoryTag.optional(),
  historyUnchanged: z.literal(true).optional(),
  hasOlder: z.boolean().optional(),
  artifacts: z.array(ToolFinished).max(100).optional(),
  type: z.literal("stream.snapshot"),
  /** Cursor from which the stream resumes after the snapshot. */
  cursor: Cursor,
  spaceId: id.optional(),
  threadId: id.optional(),
  messages: z.array(ShownMessage).max(1000),
  pendingApprovals: z.array(ApprovalRequest.omit({ type: true, cursor: true })).max(100),
  tasks: z.array(TaskUpdate.omit({ type: true, cursor: true })).max(500),
  lastReadSeq: z.number().int().nonnegative().optional(),
  otherReadWatermark: z.number().int().nonnegative().optional(),
});

/** Targeted command for a single device. Not part of the dialog stream: has no cursor and is not replayed on resume. */
export const DeviceCall = z.object({
  type: z.literal("device.call"),
  callId: id,
  tool: LocalToolName,
  args: z.record(z.string(), z.unknown()),
  /** Timestamp (ISO 8601) after which the server will no longer accept the result. */
  deadline: z.iso.datetime(),
});

/** Space directory entry formatted for the client. */
export const SpaceFile = z.object({
  path: z.string().max(1024),
  size: z.number().int().nonnegative(),
  mediaType: z.string().max(200),
  sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  createdAt: z.string().max(40),
  author: z.object({ user: z.string(), agent: z.string().optional(), runId: z.string().optional() }),
  originThreadId: z.string().min(1).max(200).optional(),
  indexStatus: IndexStatus.optional(),
});

export const FilesListing = z.object({ type: z.literal("files.listing"), requestId, files: z.array(SpaceFile).max(5000) });
export const FilesUploadReady = z.object({
  type: z.literal("files.upload.ready"),
  requestId,
  uploadId: id,
  /** Temporary upload URL (PUT) for a single object. */
  url: z.string().max(4096),
  targetPath: z.string().max(1024),
  expiresAt: z.string().max(40),
  maxBytes: z.number().int().positive(),
});
export const FilesUploaded = z.object({ type: z.literal("files.uploaded"), requestId, file: SpaceFile });
export const FilesWritten = z.object({ type: z.literal("files.written"), requestId, file: SpaceFile });
export const FilesDeleted = z.object({ type: z.literal("files.deleted"), requestId, path: z.string().max(1024) });
export const FilesDownloadReady = z.object({ type: z.literal("files.download.ready"), requestId, url: z.string().max(4096), expiresAt: z.string().max(40) });

/** Dialog list item: title from the first message, last message timestamp, message count. */
export const ConversationSummary = z.object({
  id: conversationId,
  title: z.string().max(200),
  updatedAt: z.string().max(40),
  messageCount: z.number().int().nonnegative(),
});
export const ConversationsListing = z.object({
  type: z.literal("conversations.listing"),
  requestId,
  currentId: conversationId,
  /** Current dialog and archive, newest first. */
  conversations: z.array(ConversationSummary).max(500),
});
export const ConversationsTranscript = z.object({ type: z.literal("conversations.transcript"), requestId, conversationId, messages: z.array(ShownMessage).max(1000) });
export const ConversationsSwitched = z.object({ type: z.literal("conversations.switched"), requestId, conversationId, messages: z.array(ShownMessage).max(1000) });

export const ThreadSummary = z.object({
  id: id,
  spaceId: id,
  title: z.string().max(200),
  updatedAt: z.string().max(40),
  messageCount: z.number().int().nonnegative(),
  latestSeq: z.number().int().nonnegative().optional(),
  unreadCount: z.number().int().nonnegative().optional(),
  unreadMentions: z.number().int().nonnegative().optional(),
  lastReadSeq: z.number().int().nonnegative().optional(),
  otherReadWatermark: z.number().int().nonnegative().optional(),
  notifyMode: ThreadNotifyMode.optional(),
  lastPreview: z.string().max(200).optional(),
});
export const ThreadsListing = z.object({
  type: z.literal("threads.listing"),
  requestId,
  spaceId: id,
  threads: z.array(ThreadSummary).max(500),
});
export const ThreadCreated = z.object({
  type: z.literal("thread.created"),
  requestId,
  thread: ThreadSummary,
});
export const ThreadTranscript = z.object({
  hasOlder: z.boolean().optional(),
  artifacts: z.array(ToolFinished).max(100).optional(),
  type: z.literal("thread.transcript"),
  requestId,
  spaceId: id,
  threadId: id,
  messages: z.array(ShownMessage).max(1000),
});
export const ThreadDeleted = z.object({
  type: z.literal("thread.deleted"),
  requestId,
  spaceId: id,
  threadId: id,
});
export const ArtifactPinned = z.object({
  type: z.literal("artifact.pinned"),
  requestId,
  spaceId: id,
  artifactId: id,
  pinned: z.boolean(),
  pinnedBy: z.string().max(200).nullable(),
  pinnedAt: z.string().max(40).nullable(),
  tags: z.array(z.string().max(100)).max(50),
});

export const SpaceUnreadSummary = z.object({
  spaceId: id,
  unreadCount: z.number().int().nonnegative(),
  unreadMentions: z.number().int().nonnegative(),
  latestMsgAt: z.string().max(40).optional(),
});
export const SpacesUnreadSnapshot = z.object({
  type: z.literal("spaces.unread.snapshot"),
  requestId: requestId.optional(),
  spaces: z.array(SpaceUnreadSummary).max(500),
});
export const ThreadActivityEvent = z.object({
  type: z.literal("thread.activity"),
  spaceId: id,
  threadId: id,
  seq: z.number().int().positive(),
  messageId: id,
  ts: z.string().max(40),
  author: AuthorAttribution,
  preview: z.string().max(200),
  mentionedUserIds: z.array(id).max(100).default([]),
  notifyMode: ThreadNotifyMode.optional(),
});
export const ThreadReadWatermarkEvent = z.object({
  type: z.literal("thread.read_watermark"),
  spaceId: id,
  threadId: id,
  readerUserId: id,
  readerLastReadSeq: z.number().int().nonnegative(),
  maxReadSeq: z.number().int().nonnegative(),
  maxReadByUser: id.nullable(),
  secondReadSeq: z.number().int().nonnegative(),
});
export const ThreadReader = z.object({
  userId: id,
  readAt: z.string().max(40),
});
export const ThreadReadersResult = z.object({
  type: z.literal("thread.readers.result"),
  requestId,
  spaceId: id,
  threadId: id,
  seq: z.number().int().positive(),
  readers: z.array(ThreadReader).max(200),
});
export const ThreadNotifyModeUpdated = z.object({
  type: z.literal("thread.notify_mode.updated"),
  requestId,
  spaceId: id,
  threadId: id,
  mode: ThreadNotifyMode,
});

const SearchHitSpacePath = SpacePath.refine((p) => !p.startsWith(".derived/"), "search hits cannot reference .derived/");

export const SearchHit = z.object({
  id: z.string().min(1).max(300),
  kind: SearchEntityKind,
  scope: SearchScope,
  spaceId: id.optional(),
  spaceTitle: z.string().max(200).optional(),
  spaceRole: z.enum(["owner", "editor", "viewer"]).optional(),
  conversationId: conversationId.optional(),
  conversationTitle: z.string().max(200).optional(),
  threadId: id.optional(),
  threadTitle: z.string().max(200).optional(),
  messageId: id.optional(),
  seq: z.number().int().positive().optional(),
  filePath: SearchHitSpacePath.optional(),
  section: SearchFileSection.optional(),
  mediaType: z.string().max(200).optional(),
  reportPath: SearchHitSpacePath.optional(),
  title: z.string().max(500),
  snippet: z.string().max(1000),
  titleHighlights: z.array(SearchHighlightSpan).max(100),
  snippetHighlights: z.array(SearchHighlightSpan).max(100),
  author: SearchAuthor.optional(),
  updatedAt: z.string().max(40),
  score: z.number().finite(),
});

export const SearchResults = z.object({
  type: z.literal("search.results"),
  requestId,
  query: z.string().max(200),
  totalByCategory: SearchTotalByCategory,
  hits: z.array(SearchHit).max(50),
  hasMore: z.boolean(),
});

export const SearchContextResult = z.object({
  type: z.literal("search.context.result"),
  requestId,
  scope: SearchScope,
  spaceId: id.optional(),
  conversationId: conversationId.optional(),
  threadId: id.optional(),
  focusMessageId: id,
  messages: z.array(ShownMessage).max(250),
  hasOlder: z.boolean(),
  hasNewer: z.boolean(),
});

export const ContextIndexingEvent = z.object({
  type: z.literal("context.indexing"),
  spaceId: id.optional(),
  path: z.string().min(1).max(1024),
  status: IndexStatus,
  error: z.string().max(500).optional(),
});

export const ContextBlocksResult = z.object({
  type: z.literal("context.blocks.result"),
  requestId,
  path: z.string().min(1).max(1024),
  mediaType: z.string().max(200),
  totalPages: z.number().int().positive().optional(),
  blocks: z.array(ContextBlock),
  verified: z.boolean().optional(),
  sensitivity: ContextSensitivity.optional(),
  expiresAt: z.iso.datetime().optional(),
});

export const ContextTableResult = z.object({
  type: z.literal("context.table.result"),
  requestId,
  path: z.string().min(1).max(1024),
  format: TabularFormat,
  sheets: z.array(TablePreviewSheet).max(50),
  verified: z.boolean().optional(),
  sensitivity: ContextSensitivity.optional(),
  expiresAt: z.iso.datetime().optional(),
});

export const ContextsListing = z.object({
  type: z.literal("contexts.listing"),
  requestId,
  contexts: z.array(NamedContextSummary),
});

export const ContextsActiveResult = z.object({
  type: z.literal("contexts.active.result"),
  requestId,
  items: z.array(ActiveContextChip),
  hasDepartmentContext: z.boolean().default(false),
  hasCompanyContext: z.boolean().default(false),
});

export const ContextsDetail = z.object({
  type: z.literal("contexts.detail"),
  requestId,
  context: NamedContextDetail,
});

export const ContextsCreated = z.object({
  type: z.literal("contexts.created"),
  requestId,
  context: NamedContextDetail,
});

export const ContextsUpdated = z.object({
  type: z.literal("contexts.updated"),
  requestId,
  context: NamedContextSummary,
});

export const ContextsMembersUpdated = z.object({
  type: z.literal("contexts.members.updated"),
  requestId,
  contextId: id,
  members: z.array(ContextMember),
});

export const ContextsShared = z.object({
  type: z.literal("contexts.shared"),
  requestId,
  share: ContextShareRecord,
});

export const ContextsShareRevoked = z.object({
  type: z.literal("contexts.share.revoked"),
  requestId,
  contextId: id,
  shareId: id,
});

export const ErrorMessage = z.object({
  type: z.literal("error"),
  code: ErrorCode,
  message: z.string().max(2000),
  /** Type or ID of the client message to which the error relates. */
  ref: z.string().max(200).optional(),
  /** Structured details when `code === "quota_exceeded"`. */
  quota: QuotaExceededDetail.optional(),
});

export const ServerMessage = z.discriminatedUnion("type", [
  ApprovalInbox,
  ReactionEvent,
  AssistantDelta,
  AssistantReset,
  AssistantMessage,
  ThreadMessage,
  ToolStarted,
  ToolFinished,
  PageProgress,
  ApprovalRequest,
  ApprovalResolved,
  TaskUpdate,
  Notification,
  QuotaExceeded,
  StreamSnapshot,
  DeviceCall,
  FilesListing,
  FilesUploadReady,
  FilesUploaded,
  FilesWritten,
  FilesDownloadReady,
  FilesDeleted,
  ConversationSwitched,
  ConversationsListing,
  ConversationsTranscript,
  InteractionResult,
  ConversationsSwitched,
  ThreadsListing,
  ThreadCreated,
  ThreadTranscript,
  ThreadDeleted,
  ArtifactPinned,
  SpacesUnreadSnapshot,
  z.object({ type: z.literal("space.member_role_changed"), spaceId: id, role: z.enum(["owner", "editor", "viewer"]) }),
  z.object({ type: z.literal("space.member_removed"), spaceId: id }),
  z.object({ type: z.literal("space.archived"), spaceId: id }),
  ThreadActivityEvent,
  ThreadReadWatermarkEvent,
  ThreadReadersResult,
  ThreadNotifyModeUpdated,
  SearchResults,
  SearchContextResult,
  ContextIndexingEvent,
  ContextBlocksResult,
  ContextTableResult,
  ContextsListing,
  ContextsActiveResult,
  ContextsDetail,
  ContextsCreated,
  ContextsUpdated,
  ContextsMembersUpdated,
  ContextsShared,
  ContextsShareRevoked,
  ErrorMessage,
]);
export type ServerMessage = z.infer<typeof ServerMessage>;

/** Dialog stream events: each has a cursor and is replayed on `stream.resume`. */
export const StreamEvent = z.discriminatedUnion("type", [
  ReactionEvent,
  AssistantDelta,
  AssistantReset,
  AssistantMessage,
  ThreadMessage,
  ToolStarted,
  ToolFinished,
  PageProgress,
  ApprovalRequest,
  ApprovalResolved,
  TaskUpdate,
  Notification,
  QuotaExceeded,
  ConversationSwitched,
]);
export type StreamEvent = z.infer<typeof StreamEvent>;
/** Event before cursor assignment: assigned by the stream upon publication. */
export type StreamEventDraft = StreamEvent extends infer E ? (E extends { cursor: string } ? Omit<E, "cursor"> : never) : never;

export type ClientHello = z.infer<typeof ClientHello>;
export type UserMessage = z.infer<typeof UserMessage>;
export type SpaceSubscribe = z.infer<typeof SpaceSubscribe>;
export type SpaceUnsubscribe = z.infer<typeof SpaceUnsubscribe>;
export type ThreadsList = z.infer<typeof ThreadsList>;
export type ThreadsCreate = z.infer<typeof ThreadsCreate>;
export type ThreadsRead = z.infer<typeof ThreadsRead>;
export type ThreadsDelete = z.infer<typeof ThreadsDelete>;
export type ArtifactsPin = z.infer<typeof ArtifactsPin>;
export type ApprovalDecision = z.infer<typeof ApprovalDecision>;
export type DeviceResult = z.infer<typeof DeviceResult>;
export type DeviceCall = z.infer<typeof DeviceCall>;
export type ApprovalRequest = z.infer<typeof ApprovalRequest>;
export type ApprovalResolved = z.infer<typeof ApprovalResolved>;
export type ThreadMessage = z.infer<typeof ThreadMessage>;
export type PageProgress = z.infer<typeof PageProgress>;
export type TaskUpdate = z.infer<typeof TaskUpdate>;
export type QuotaExceeded = z.infer<typeof QuotaExceeded>;
export type StreamSnapshot = z.infer<typeof StreamSnapshot>;
export type ErrorMessage = z.infer<typeof ErrorMessage>;
export type SpaceFile = z.infer<typeof SpaceFile>;
export type FilesListing = z.infer<typeof FilesListing>;
export type FilesUploadReady = z.infer<typeof FilesUploadReady>;
export type FilesUploaded = z.infer<typeof FilesUploaded>;
export type FilesDownloadReady = z.infer<typeof FilesDownloadReady>;
export type ConversationSummary = z.infer<typeof ConversationSummary>;
export type ThreadSummary = z.infer<typeof ThreadSummary>;
export type ThreadsListing = z.infer<typeof ThreadsListing>;
export type ThreadCreated = z.infer<typeof ThreadCreated>;
export type ThreadTranscript = z.infer<typeof ThreadTranscript>;
export type ThreadDeleted = z.infer<typeof ThreadDeleted>;
export type ArtifactPinned = z.infer<typeof ArtifactPinned>;
export type SpacesUnreadSync = z.infer<typeof SpacesUnreadSync>;
export type ThreadMarkRead = z.infer<typeof ThreadMarkRead>;
export type ThreadReadersRequest = z.infer<typeof ThreadReadersRequest>;
export type ThreadNotifyModeSet = z.infer<typeof ThreadNotifyModeSet>;
export type SpaceUnreadSummary = z.infer<typeof SpaceUnreadSummary>;
export type SpacesUnreadSnapshot = z.infer<typeof SpacesUnreadSnapshot>;
export type ThreadActivityEvent = z.infer<typeof ThreadActivityEvent>;
export type ThreadReadWatermarkEvent = z.infer<typeof ThreadReadWatermarkEvent>;
export type ThreadReader = z.infer<typeof ThreadReader>;
export type ThreadReadersResult = z.infer<typeof ThreadReadersResult>;
export type ThreadNotifyModeUpdated = z.infer<typeof ThreadNotifyModeUpdated>;
export type SearchQuery = z.infer<typeof SearchQuery>;
export type SearchContext = z.infer<typeof SearchContext>;
export type SearchHit = z.infer<typeof SearchHit>;
export type SearchResults = z.infer<typeof SearchResults>;
export type SearchContextResult = z.infer<typeof SearchContextResult>;
export type ContextBlocksRead = z.infer<typeof ContextBlocksRead>;
export type ContextTableRead = z.infer<typeof ContextTableRead>;
export type ContextIndexingEvent = z.infer<typeof ContextIndexingEvent>;
export type ContextBlocksResult = z.infer<typeof ContextBlocksResult>;
export type ContextTableResult = z.infer<typeof ContextTableResult>;
export type ContextsList = z.infer<typeof ContextsList>;
export type ContextsActive = z.infer<typeof ContextsActive>;
export type ContextsGet = z.infer<typeof ContextsGet>;
export type ContextsCreate = z.infer<typeof ContextsCreate>;
export type ContextsUpdate = z.infer<typeof ContextsUpdate>;
export type ContextsMembersAdd = z.infer<typeof ContextsMembersAdd>;
export type ContextsMembersRemove = z.infer<typeof ContextsMembersRemove>;
export type ContextsShare = z.infer<typeof ContextsShare>;
export type ContextsShareRevoke = z.infer<typeof ContextsShareRevoke>;
export type ContextsListing = z.infer<typeof ContextsListing>;
export type ContextsActiveResult = z.infer<typeof ContextsActiveResult>;
export type ContextsDetail = z.infer<typeof ContextsDetail>;
export type ContextsCreated = z.infer<typeof ContextsCreated>;
export type ContextsUpdated = z.infer<typeof ContextsUpdated>;
export type ContextsMembersUpdated = z.infer<typeof ContextsMembersUpdated>;
export type ContextsShared = z.infer<typeof ContextsShared>;
export type ContextsShareRevoked = z.infer<typeof ContextsShareRevoked>;
export type ShownMessage = z.infer<typeof ShownMessage>;

/** Attachments block in the message text for the model; the gateway strips it when displaying the dialog snapshot. */
const ATTACH_OPEN = "\n\n<attachments>\n";
const ATTACH_CLOSE = "\n</attachments>";

/** Message text for the model: attachments are listed in a separate block and read via `space.read` or `image.analyze`. */
export function withAttachments(text: string, attachments: readonly string[] | undefined): string {
  if (!attachments?.length) return text;
  return `${text}${ATTACH_OPEN}Пользователь приложил файлы из своего пространства (текст и документы — через space.read, изображения — через image.analyze):\n${attachments.map((p) => `- ${p}`).join("\n")}${ATTACH_CLOSE}`;
}

/** Inverse of `withAttachments`: message text and attachment paths. */
export function splitAttachments(content: string): { text: string; attachments?: string[] } {
  const at = content.lastIndexOf(ATTACH_OPEN);
  if (at < 0 || !content.endsWith(ATTACH_CLOSE)) return { text: content };
  const block = content.slice(at + ATTACH_OPEN.length, content.length - ATTACH_CLOSE.length);
  const attachments = block.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2));
  return { text: content.slice(0, at), attachments };
}

/** Dialog messages for display: user text without the attachments block and non-empty assistant replies, at most the last 1000. */
export function toShownMessages(
  messages: readonly { messageId?: string; meta?: MessageMeta; role: string; content?: unknown; citations?: readonly CitationRef[] }[],
): ShownMessage[] {
  const out = messages.flatMap((m, i): ShownMessage[] => {
    if (typeof m.content !== "string") return [];
    if (m.role === "user") {
      const { text, attachments } = splitAttachments(m.content);
      return [{ role: "user", id: m.messageId ?? String(i), ...m.meta, text, ...(attachments ? { attachments } : {}) }];
    }
    return m.role === "assistant" && m.content
      ? [
          {
            role: "assistant",
            id: m.messageId ?? String(i),
            ...m.meta,
            text: m.content,
            ...(m.citations?.length ? { citations: [...m.citations] } : {}),
          },
        ]
      : [];
  });
  return out.slice(-1000);
}

/** Dialog title: first user message without attachments, on a single line. */
export function conversationTitle(messages: readonly { role: string; content?: unknown }[]): string {
  const first = messages.find((m) => m.role === "user" && typeof m.content === "string");
  const text = first ? splitAttachments(first.content as string).text.replace(/\s+/g, " ").trim() : "";
  return text.length > 80 ? `${text.slice(0, 79)}…` : text;
}

const CLIENT_SCHEMAS: Record<ClientMessageType, z.ZodType<ClientMessage>> = {
  "client.hello": ClientHello,
  "user.message": UserMessage,
  "approval.decision": ApprovalDecision,
  "task.cancel": TaskCancel,
  "task.pause": TaskPause,
  "stream.resume": StreamResume,
  "device.result": DeviceResult,
  "files.list": FilesList,
  "files.upload": FilesUpload,
  "files.upload.confirm": FilesUploadConfirm,
  "files.download": FilesDownload,
  "files.write": FilesWrite,
  "files.delete": FilesDelete,
  "conversations.action": MessageAction,
  "conversations.list": ConversationsList,
  "conversations.read": ConversationsRead,
  "conversations.switch": ConversationsSwitch,
  "space.subscribe": SpaceSubscribe,
  "space.unsubscribe": SpaceUnsubscribe,
  "threads.list": ThreadsList,
  "threads.create": ThreadsCreate,
  "threads.read": ThreadsRead,
  "threads.delete": ThreadsDelete,
  "artifacts.pin": ArtifactsPin,
  "spaces.unread.sync": SpacesUnreadSync,
  "thread.mark_read": ThreadMarkRead,
  "thread.readers": ThreadReadersRequest,
  "thread.notify_mode": ThreadNotifyModeSet,
  "search.query": SearchQuery,
  "search.context": SearchContext,
  "context.blocks": ContextBlocksRead,
  "context.table": ContextTableRead,
  "contexts.list": ContextsList,
  "contexts.active": ContextsActive,
  "contexts.get": ContextsGet,
  "contexts.create": ContextsCreate,
  "contexts.update": ContextsUpdate,
  "contexts.members.add": ContextsMembersAdd,
  "contexts.members.remove": ContextsMembersRemove,
  "contexts.share": ContextsShare,
  "contexts.share.revoke": ContextsShareRevoke,
};

export type ParseClientMessageResult =
  | { readonly ok: true; readonly message: ClientMessage }
  | { readonly ok: false; readonly error: ErrorMessage };

/**
 * Parses a raw client message. Unknown type and schema violation yield different error codes
 * (`client-gateway` spec, "Unified Protocol Envelope").
 */
export function parseClientMessage(raw: string): ParseClientMessageResult {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { ok: false, error: { type: "error", code: "invalid_message", message: "message is not valid JSON" } };
  }
  const typeField = typeof data === "object" && data !== null ? (data as { type?: unknown }).type : undefined;
  if (typeof typeField !== "string") {
    return { ok: false, error: { type: "error", code: "invalid_message", message: "message has no string field type" } };
  }
  if (!(CLIENT_MESSAGE_TYPES as readonly string[]).includes(typeField)) {
    return {
      ok: false,
      error: { type: "error", code: "unknown_type", message: `unknown message type ${typeField}`, ref: typeField.slice(0, 200) },
    };
  }
  // Schema is selected by type so the error names the specific field rather than "no variant matched".
  const parsed = CLIENT_SCHEMAS[typeField as ClientMessageType].safeParse(data);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? issue.path.join(".") : "message";
    return {
      ok: false,
      error: { type: "error", code: "invalid_message", message: `${where}: ${issue?.message ?? "invalid"}`, ref: typeField },
    };
  }
  return { ok: true, message: parsed.data };
}

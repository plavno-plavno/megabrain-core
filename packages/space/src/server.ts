import { registerFileSharing } from "./file-sharing.js";
import { externalChatCall, externalChatEnabled, mergeExternalChat } from "./external-chat.js";
import { FILE_NAV_BYTES, navigateFile } from "./file-navigation.js";
import { createHash, randomUUID } from "node:crypto";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import type pg from "pg";
import { z } from "zod";
import {
  AddContextMembersRequest,
  ConfirmUploadRequest,
  ContextBlocksDocument,
  ContextBlocksRequest,
  ContextLevel,
  ContextListRequest,
  ContextReadRequest,
  ContextSearchRequest,
  ContextSensitivity,
  ContextTablePreviewRequest,
  ContextTableSchemaDocument,
  CreateDatasetRequest,
  CreateGrantRequest,
  CreateNamedContextRequest,
  CreateSpaceRequest,
  CreateUploadRequest,
  DEFAULT_TENANT_CONTEXT_POLICY,
  DownloadUrlRequest,
  HARNESS_AGENT_ID,
  IndexStatus,
  InternalContextSourcesResponse,
  InternalContextSourceSummary,
  InternalCreateOrgContextRequest,
  InternalCurateContextRequest,
  InternalCurateSourceRequest,
  InternalPromoteContextRequest,
  isTabularPath,
  isValidBase64,
  MAX_BINARY_PAYLOAD_BYTES,
  NamedContextDetail,
  NamedContextSummary,
  PinArtifactRequest,
  PinArtifactResponse,
  ReadFileRequest,
  RemoveContextMemberRequest,
  SaveArtifactRequest,
  ShareContextRequest,
  sourceKindForSpaceFile,
  SpacePath,
  SpaceSummaryResponse,
  TabularAggregate,
  TabularFilter,
  TabularOrderBy,
  UpdateNamedContextRequest,
  UpsertDatasetRowsRequest,
  WriteFileRequest,
  type ContextMemberInput,
  type ContextTablePreviewResponse,
  type FileEncoding,
  type FileEntry,
  type SpaceEvent,
  type SpaceRole,
  type TenantContextPolicy,
} from "@megabrain/contracts";
import type { TokenVerifier } from "@megabrain/auth";
import type { SearchDocumentInput, WorkspaceSearchStore } from "@megabrain/stream";
import { extractDocumentBlocks } from "./block-extract.js";
import {
  buildEffectiveContextPlan,
  extractAllowedConnectionsFromTools,
  isSharedOrOrgScope,
  normalizeConnectionId,
  type ContextStore,
  type RerankFn,
} from "./context-store.js";
import { insertSpaceOutbox } from "./outbox.js";
import { toSpaceId, type ObjectStore, type SpaceDb } from "./store.js";
import { buildTablePreview, MAX_TABULAR_PREVIEW_ROWS, TabularParseError } from "./tabular.js";
import { TabularQueryError } from "./tabular-query.js";
import { extractSearchText, MAX_BINARY_EXTRACT_BYTES, MAX_INDEX_TEXT_BYTES, truncateUtf8Bytes } from "./text-extract.js";

const DatasetQueryBody = z.object({
  sql: z.string().max(8000).optional(),
  select: z.array(z.string().min(1).max(300)).max(100).optional(),
  filters: z.array(TabularFilter).max(50).optional(),
  groupBy: z.array(z.string().min(1).max(300)).max(20).optional(),
  aggregates: z.array(TabularAggregate).max(30).optional(),
  orderBy: z.array(TabularOrderBy).max(10).optional(),
  limit: z.number().int().min(1).max(200).default(50),
  offset: z.number().int().nonnegative().default(0),
  threadId: z.string().min(1).max(200).optional(),
  conversationId: z.string().min(1).max(200).optional(),
});

const DbCatalogQueryBody = z.object({
  query: z.string().max(1000).optional(),
  connectionId: z.string().min(1).max(200).optional(),
  limit: z.number().int().min(1).max(100).default(20),
  threadId: z.string().min(1).max(200).optional(),
  conversationId: z.string().min(1).max(200).optional(),
  allowedConnections: z.array(z.string().min(1).max(200)).max(100).optional(),
});

/** Caller identity: space, user, role, and (for a run) run and agent IDs. */
export interface Caller {
  readonly tenant: string;
  readonly spaceId: string;
  readonly user: string;
  readonly owner: string;
  readonly role: SpaceRole;
  readonly runId?: string;
  readonly agentId?: string;
  readonly harness: boolean;
  readonly deptAncestors?: readonly number[];
  readonly iatSec?: number;
  readonly allowedConnections?: readonly string[];
  readonly hasInlineTools?: boolean;
  readonly contextPolicy?: TenantContextPolicy;
  readonly hasExternalTools?: boolean;
  readonly excludeConfidential?: boolean;
}

export interface ContextIndexingNotification {
  readonly tenant: string;
  readonly scope: string;
  readonly spaceId?: string;
  readonly path: string;
  readonly status: IndexStatus;
  readonly error?: string;
}

export interface SpaceServerOptions {
  readonly db: SpaceDb;
  readonly objects: ObjectStore;
  readonly verifier: TokenVerifier;
  readonly technicalTokens: readonly string[];
  readonly uploadTtlSec?: number;
  readonly downloadTtlSec?: number;
  readonly now?: () => Date;
  readonly search?: WorkspaceSearchStore;
  readonly context?: ContextStore;
  readonly embedQuery?: (query: string) => Promise<{ embedding: number[]; generation: number; dims: number } | null>;
  /** Optional cross-encoder reranker hook (Stage 5 `llm.reranker_model`). */
  readonly rerank?: RerankFn;
  /** Optional cached resolver for human-readable department names (`deptId -> name`). */
  readonly resolveDepartmentNames?: () => Promise<ReadonlyMap<number, string>>;
  readonly onContextIndexing?: (ev: ContextIndexingNotification) => Promise<void> | void;
  readonly onSpaceEvent?: (ev: SpaceEvent) => Promise<void> | void;
  readonly isSpaceAccessRevoked?: (params: {
    readonly tenant: string;
    readonly spaceId: string;
    readonly userId: string;
    readonly iatSec?: number;
  }) => Promise<boolean> | boolean;
  /** Optional authoritative resolver for `mcp:<id>` connections when capability tokens carry `tools_hash`. */
  readonly resolveAllowedConnections?: (token: string, caller: Caller) => Promise<readonly string[]> | readonly string[];
  /** Max concurrent background workspace-search indexing jobs (default 4). */
  readonly searchIndexConcurrency?: number;
  /** Max queued background workspace-search indexing jobs before dropping oldest (default 256). */
  readonly searchIndexMaxQueued?: number;
}

export type SpaceServerInstance = FastifyInstance & {
  /** Waits until all queued async workspace-search indexing tasks complete (useful in tests and graceful shutdown). */
  drainSearchIndex(): Promise<void>;
};

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra?: Record<string, unknown>,
  ) {
    super(message);
  }
}

function decodePayload(content: string, encoding: FileEncoding): Buffer {
  if (encoding === "base64") {
    if (!isValidBase64(content)) {
      throw new HttpError(400, "invalid_request", "content must be valid base64");
    }
    const buf = Buffer.from(content, "base64");
    if (buf.byteLength > MAX_BINARY_PAYLOAD_BYTES) {
      throw new HttpError(400, "invalid_request", "decoded base64 payload exceeds 10 MiB limit");
    }
    return buf;
  }
  const buf = Buffer.from(content, "utf8");
  if (buf.byteLength > MAX_BINARY_PAYLOAD_BYTES) {
    throw new HttpError(400, "invalid_request", "utf8 payload exceeds 10 MiB limit");
  }
  return buf;
}

function isDocxFile(path: string, mediaType: string): boolean {
  return path.toLowerCase().endsWith(".docx") || mediaType.toLowerCase().includes("wordprocessingml");
}

const notFound = () => new HttpError(404, "not_found", "not found");

interface FileRow {
  id: string;
  path: string;
  version_id: string;
  size: string;
  sha256: string;
  media_type: string;
  author_user: string;
  author_agent: string | null;
  author_run: string | null;
  sources: string[];
  created_at: Date;
  current: boolean;
  origin_thread_id?: string | null;
}

function toEntry(r: FileRow, indexStatus?: IndexStatus): FileEntry {
  return {
    path: r.path,
    size: Number(r.size),
    mediaType: r.media_type,
    sha256: r.sha256,
    versionId: r.version_id,
    createdAt: r.created_at.toISOString(),
    author: { user: r.author_user, ...(r.author_agent ? { agent: r.author_agent } : {}), ...(r.author_run ? { runId: r.author_run } : {}) },
    sources: r.sources ?? [],
    ...(indexStatus ? { indexStatus } : {}),
    ...(r.origin_thread_id ? { originThreadId: r.origin_thread_id } : {}),
  };
}

function runFolder(c: Caller): string {
  return `artifacts/${c.agentId ?? "unknown"}/${encodeURIComponent(c.runId ?? "unknown")}/`;
}

const canMemberRead = (c: Caller): boolean => c.role === "owner" || c.role === "editor" || c.role === "viewer";
const canMemberWrite = (c: Caller): boolean => c.role === "owner" || c.role === "editor";

const DERIVED_PATH_RE = /^\.derived\/(.+)\.txt$/;

function isIndexableFilePath(path: string): boolean {
  return path.startsWith("inbox/") || path.startsWith("docs/") || path.startsWith("artifacts/");
}

function fileTitleFromPath(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash >= 0 ? path.slice(slash + 1) : path;
}

function pairedReportCandidate(path: string): string | null {
  return /\.html?$/i.test(path) ? path.replace(/\.html?$/i, ".report.json") : null;
}

function pairedHtmlCandidate(path: string): string | null {
  return /\.report\.json$/i.test(path) ? path.replace(/\.report\.json$/i, ".html") : null;
}

function rawSharedSpaceId(scope: string): string | null {
  return scope.startsWith("shared:") ? scope.slice("shared:".length) : null;
}

async function indexBestEffort(op: () => Promise<void>): Promise<void> {
  try {
    await op();
  } catch (err) {
    console.warn("[space] workspace search index update failed:", err instanceof Error ? err.message : String(err));
  }
}

/** Minimum file size in bytes to use S3 `Range` reads in `POST /v1/files/read` (files smaller than 256 KiB read in full). */
export const RANGE_READ_THRESHOLD_BYTES = 256 * 1024;

/**
 * Decodes a UTF-8 byte window fetched via S3 `Range` (with ±4 byte margin around `[requestedOffset, requestedOffset + requestedLength)`),
 * aligning both leading and trailing multi-byte UTF-8 boundaries cleanly without broken replacement characters (`\uFFFD`).
 */
export function decodeUtf8RangeSlice(
  bytes: Uint8Array,
  rangeStart: number,
  totalBytes: number,
  requestedOffset: number,
  requestedLength: number,
): { readonly text: string; readonly truncated: boolean } {
  if (bytes.byteLength === 0 || requestedLength <= 0 || requestedOffset >= totalBytes) {
    return { text: "", truncated: false };
  }
  let leadCut = Math.max(0, Math.min(bytes.byteLength, requestedOffset - rangeStart));
  // If `requestedOffset` lands mid-codepoint (UTF-8 continuation byte 10xxxxxx), advance to the next codepoint start.
  if (leadCut > 0) {
    while (leadCut < bytes.byteLength && (bytes[leadCut]! & 0xc0) === 0x80) {
      leadCut += 1;
    }
  }
  let tailCut = Math.max(leadCut, Math.min(bytes.byteLength, requestedOffset - rangeStart + requestedLength));
  // Align the right boundary: if the last codepoint starting before `tailCut` extends past `tailCut`,
  // extend into the +4 margin if available (so sequential byte-range chunks concatenate seamlessly) or trim cleanly.
  if (tailCut > leadCut && rangeStart + tailCut < totalBytes) {
    let lastStart = tailCut - 1;
    const minScan = Math.max(leadCut, tailCut - 4);
    while (lastStart > minScan && (bytes[lastStart]! & 0xc0) === 0x80) {
      lastStart -= 1;
    }
    const lead = bytes[lastStart]!;
    let expectedLen = 1;
    if ((lead & 0x80) === 0) expectedLen = 1;
    else if ((lead & 0xe0) === 0xc0) expectedLen = 2;
    else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
    else if ((lead & 0xf8) === 0xf0) expectedLen = 4;

    if (lastStart + expectedLen > tailCut) {
      if (lastStart + expectedLen <= bytes.byteLength) {
        tailCut = lastStart + expectedLen;
      } else {
        tailCut = lastStart;
      }
    }
  }

  const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(leadCut, tailCut));
  const truncated = rangeStart + tailCut < totalBytes;
  return { text, truncated };
}

/**
 * Space service (`user-space` spec; API — `docs/api/space.md`). Every call checks both the capability token
 * and current grants in the database; foreign resources return 404 to avoid leaking their existence.
 */
export function buildSpaceServer(opts: SpaceServerOptions): SpaceServerInstance {
  const { db, objects } = opts;
  const now = opts.now ?? (() => new Date());
  // 20 MiB bodyLimit gives headroom for JSON-enveloped base64 payloads up to 14M chars (~10 MiB binary).
  const app = Fastify({ logger: false, bodyLimit: 20 * 1024 * 1024 });

  // Bounded background queue for best-effort workspace search extraction & upsert (never blocks HTTP or PG tx).
  const searchQueueConcurrency = Math.max(1, opts.searchIndexConcurrency ?? 4);
  const searchQueueMaxPending = Math.max(1, opts.searchIndexMaxQueued ?? 256);
  let searchActive = 0;
  const searchPending: Array<() => Promise<void>> = [];
  const searchIdleWaiters: Array<() => void> = [];

  const notifySearchIdle = () => {
    if (searchActive === 0 && searchPending.length === 0) {
      while (searchIdleWaiters.length > 0) {
        searchIdleWaiters.shift()?.();
      }
    }
  };

  const pumpSearchQueue = () => {
    while (searchActive < searchQueueConcurrency && searchPending.length > 0) {
      const task = searchPending.shift()!;
      searchActive += 1;
      void indexBestEffort(task).finally(() => {
        searchActive -= 1;
        pumpSearchQueue();
        notifySearchIdle();
      });
    }
  };

  const enqueueSearchIndex = (task: () => Promise<void>): void => {
    if (searchPending.length >= searchQueueMaxPending) {
      searchPending.shift();
    }
    searchPending.push(task);
    pumpSearchQueue();
  };

  const drainSearchIndex = (): Promise<void> => {
    if (searchActive === 0 && searchPending.length === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      searchIdleWaiters.push(resolve);
    });
  };

  const upsertSearchDocs = async (search: WorkspaceSearchStore, docs: readonly SearchDocumentInput[]): Promise<void> => {
    if (!docs.length) return;
    if (typeof search.upsertMany === "function") {
      await search.upsertMany(docs);
    } else {
      for (const d of docs) await search.upsert(d);
    }
  };

  const cleanupUncommittedObject = async (key: string, versionId: string, hadExisting: boolean): Promise<void> => {
    try {
      if (versionId && versionId !== "null" && typeof objects.removeVersion === "function") {
        await objects.removeVersion(key, versionId);
      } else if (!hadExisting) {
        await objects.remove(key);
      }
    } catch {
      // Best-effort cleanup of uncommitted S3 upload.
    }
  };

  app.addHook("onClose", async () => {
    await drainSearchIndex();
  });

  app.setErrorHandler((e, _req, reply) => {
    if (e instanceof HttpError) return reply.code(e.status).send({ code: e.code, message: e.message, ...(e.extra ?? {}) });
    if ((e as { validation?: unknown }).validation || (e as { name?: string }).name === "ZodError") {
      return reply.code(400).send({ code: "invalid_request", message: (e as Error).message });
    }
    return reply.code(500).send({ code: "internal", message: "internal error" });
  });

  const bearer = (req: FastifyRequest): string => {
    const h = req.headers.authorization ?? "";
    if (!h.startsWith("Bearer ")) throw new HttpError(401, "unauthorized", "token required");
    return h.slice(7);
  };
  const technical = (req: FastifyRequest): void => {
    if (!opts.technicalTokens.includes(bearer(req))) throw new HttpError(401, "unauthorized", "technical account token required");
  };
  registerFileSharing(app, opts, technical);
  const caller = async (req: FastifyRequest): Promise<Caller> => {
    let claims;
    try {
      claims = await opts.verifier.verifySpaceCaller(bearer(req));
    } catch {
      throw new HttpError(401, "unauthorized", "valid capability or space token required");
    }
    let resolved: Caller;
    if ("run_id" in claims) {
      const harness = claims.agent.id === HARNESS_AGENT_ID;
      const spaceId = claims.space_id ? toSpaceId(claims.space_id) : toSpaceId(claims.sub);
      const role: SpaceRole = harness ? (claims.space_role ?? "owner") : "agent";
      const hasInlineTools = Array.isArray(claims.tools);
      const allowedConnections = hasInlineTools
        ? extractAllowedConnectionsFromTools(claims.tools!.map((t) => t.key))
        : undefined;
      const contextPolicy = claims.context_policy ?? DEFAULT_TENANT_CONTEXT_POLICY;
      const hasExternalTools =
        claims.has_external_tools === true ||
        (hasInlineTools && claims.tools!.some((t) => t.risk === "external"));
      const excludeConfidential = Boolean(contextPolicy.blockConfidentialWithExternalTools && hasExternalTools);
      resolved = {
        tenant: claims.tenant,
        spaceId,
        user: claims.sub,
        owner: claims.sub,
        role,
        runId: claims.run_id,
        agentId: claims.agent.id,
        harness,
        ...(claims.dept_ancestors?.length ? { deptAncestors: claims.dept_ancestors } : {}),
        ...(typeof claims.iat === "number" ? { iatSec: claims.iat } : {}),
        ...(allowedConnections !== undefined ? { allowedConnections } : {}),
        hasInlineTools,
        contextPolicy,
        hasExternalTools,
        excludeConfidential,
      };
    } else {
      const contextPolicy = claims.context_policy ?? DEFAULT_TENANT_CONTEXT_POLICY;
      resolved = {
        tenant: claims.tenant,
        spaceId: toSpaceId(claims.space_id),
        user: claims.sub,
        owner: claims.sub,
        role: claims.space_role,
        harness: false,
        ...(claims.dept_ancestors?.length ? { deptAncestors: claims.dept_ancestors } : {}),
        ...(typeof claims.iat === "number" ? { iatSec: claims.iat } : {}),
        contextPolicy,
        hasExternalTools: false,
        excludeConfidential: false,
      };
    }
    if (opts.isSpaceAccessRevoked) {
      const revoked = await opts.isSpaceAccessRevoked({
        tenant: resolved.tenant,
        spaceId: resolved.spaceId,
        userId: resolved.user,
        ...(resolved.iatSec !== undefined ? { iatSec: resolved.iatSec } : {}),
      });
      if (revoked) throw new HttpError(403, "forbidden", "space access has been revoked");
    }
    return resolved;
  };

  /** Path read permission: Space members (owner/editor/viewer) — everything; agent — run directory or active grant. */
  const canRead = async (q: pg.PoolClient, c: Caller, path: string): Promise<boolean> => {
    if (canMemberRead(c)) return true;
    if (c.runId && c.agentId && path.startsWith(runFolder(c))) return true;
    if (!c.runId) return false;
    const r = await q.query<{ resource: string }>(
      "SELECT resource FROM grants WHERE run_id = $1 AND revoked_at IS NULL AND expires_at > $2",
      [c.runId, now()],
    );
    return r.rows.some(({ resource }) => {
      const prefix = resource.slice("files:".length);
      return path === prefix || (prefix.endsWith("/") && path.startsWith(prefix));
    });
  };

  const currentFile = async (q: pg.PoolClient, path: string): Promise<FileRow | undefined> =>
    (await q.query<FileRow>("SELECT * FROM files WHERE path = $1 AND current AND deleted_at IS NULL", [path])).rows[0];

  const artifactTitleForFile = async (q: pg.PoolClient, fileId: string): Promise<string | undefined> =>
    (await q.query<{ title: string }>("SELECT title FROM artifacts WHERE file_id = $1 ORDER BY created_at DESC LIMIT 1", [fileId])).rows[0]?.title;

  const checkQuota = async (q: pg.PoolClient, addBytes: number): Promise<void> => {
    const s = (await q.query<{ quota_bytes: string; quota_files: number }>("SELECT quota_bytes, quota_files FROM spaces")).rows[0];
    if (!s) throw new HttpError(404, "not_found", "space does not exist");
    const u = (await q.query<{ bytes: string; files: string }>(
      "SELECT coalesce(sum(size), 0) AS bytes, count(*) AS files FROM files WHERE current AND deleted_at IS NULL",
    )).rows[0] as { bytes: string; files: string };
    if (Number(u.bytes) + addBytes > Number(s.quota_bytes) || Number(u.files) + 1 > s.quota_files) {
      throw new HttpError(413, "quota_exceeded", "space quota would be exceeded");
    }
  };

  /** New file version: the previous version remains accessible to members with read permission ("File Versions" spec). */
  const storeFile = async (
    q: pg.PoolClient,
    c: { tenant: string; spaceId: string; user: string },
    path: string,
    meta: {
      versionId: string;
      size: number;
      sha256: string;
      mediaType: string;
      authorUser: string;
      authorAgent?: string;
      authorRun?: string;
      sources: string[];
      originThreadId?: string;
    },
  ): Promise<FileRow> => {
    const previous = await q.query<Pick<FileRow, "origin_thread_id">>(
      "UPDATE files SET current = false WHERE path = $1 AND current RETURNING CASE WHEN deleted_at IS NULL THEN origin_thread_id END AS origin_thread_id",
      [path],
    );
    return (
      await q.query<FileRow>(
        `INSERT INTO files (tenant, space_id, owner, path, version_id, size, sha256, media_type, author_user, author_agent, author_run, sources, origin_thread_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
        [
          c.tenant,
          c.spaceId,
          c.user,
          path,
          meta.versionId,
          meta.size,
          meta.sha256,
          meta.mediaType,
          meta.authorUser,
          meta.authorAgent ?? null,
          meta.authorRun ?? null,
          JSON.stringify(meta.sources),
          meta.originThreadId ?? (path.startsWith("docs/") ? previous.rows[0]?.origin_thread_id : null) ?? null,
        ],
      )
    ).rows[0] as FileRow;
  };

  const emitQueuedContext = async (ev: SpaceEvent & { event: "file.upserted" }, title: string): Promise<void> => {
    if (opts.context) {
      await indexBestEffort(() =>
        opts.context!.upsertSourceStatus({
          tenant: ev.tenant,
          scope: ev.scope,
          originThreadId: ev.originThreadId ?? null,
          sourceKind: ev.sourceKind,
          sourceId: ev.sourceId,
          versionId: ev.versionId,
          sha256: ev.sha256,
          title,
          mediaType: ev.mediaType ?? null,
          status: "queued",
        }),
      );
    }
    if (opts.onContextIndexing) {
      const spc = rawSharedSpaceId(ev.scope);
      await indexBestEffort(async () => {
        await opts.onContextIndexing!({
          tenant: ev.tenant,
          scope: ev.scope,
          ...(spc ? { spaceId: spc } : {}),
          path: ev.sourceId,
          status: "queued",
        });
      });
    }
    if (opts.onSpaceEvent) {
      await indexBestEffort(async () => {
        await opts.onSpaceEvent!(ev);
      });
    }
  };

  app.get("/healthz", async () => "ok");

  app.post("/v1/spaces", async (req) => {
    technical(req);
    const b = CreateSpaceRequest.parse(req.body);
    const spaceId = toSpaceId(b.spaceId ?? (b.user as string));
    const kind =
      b.kind ??
      (spaceId.startsWith("shared:")
        ? "shared"
        : spaceId.startsWith("dept:")
          ? "department"
          : spaceId.startsWith("company:")
            ? "company"
            : "personal");
    const ownerUser = b.user ?? (kind === "personal" ? spaceId.slice("personal:".length) : null);
    return db.as(b.tenant, spaceId, async (q) => {
      const r = b.quotaBytes
        ? await q.query(
            "INSERT INTO spaces (tenant, space_id, kind, owner_user, owner, quota_bytes) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (tenant, space_id) DO NOTHING",
            [b.tenant, spaceId, kind, ownerUser, ownerUser, b.quotaBytes],
          )
        : await q.query(
            "INSERT INTO spaces (tenant, space_id, kind, owner_user, owner) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (tenant, space_id) DO NOTHING",
            [b.tenant, spaceId, kind, ownerUser, ownerUser],
          );
      // Repeated provisioning does not create a second space, but applies the quota.
      if (r.rowCount === 0 && b.quotaBytes) {
        await q.query(
          "UPDATE spaces SET quota_bytes = $1 WHERE tenant = $2 AND space_id = $3 AND quota_bytes IS DISTINCT FROM $1",
          [b.quotaBytes, b.tenant, spaceId],
        );
      }
      return { created: r.rowCount === 1 };
    });
  });

  app.get("/v1/quota", async (req) => {
    const c = await caller(req);
    if (!canMemberRead(c)) throw new HttpError(403, "forbidden", "quota requires space membership");
    return db.as(c.tenant, c.spaceId, async (q) => {
      const s = (await q.query<{ quota_bytes: string; quota_files: number; inbox_retention_days: number }>("SELECT * FROM spaces")).rows[0];
      if (!s) throw notFound();
      const u = (await q.query<{ bytes: string; files: string }>("SELECT coalesce(sum(size),0) AS bytes, count(*) AS files FROM files WHERE current AND deleted_at IS NULL")).rows[0] as { bytes: string; files: string };
      return { usedBytes: Number(u.bytes), maxBytes: Number(s.quota_bytes), files: Number(u.files), maxFiles: s.quota_files, inboxRetentionDays: s.inbox_retention_days };
    });
  });

  app.get<{ Querystring: { prefix?: string } }>("/v1/files", async (req) => {
    const c = await caller(req);
    const prefix = req.query.prefix ?? "";
    const statusMap = new Map<string, IndexStatus>();
    if (opts.context) {
      await indexBestEffort(async () => {
        const sources = await opts.context!.listSources(c.tenant, [c.spaceId], 500);
        for (const s of sources) {
          if (s.sourceKind === "file") statusMap.set(s.sourceId, s.status);
        }
      });
    }
    return db.as(c.tenant, c.spaceId, async (q) => {
      const rows = (await q.query<FileRow>("SELECT * FROM files WHERE current AND deleted_at IS NULL AND path LIKE $1 ORDER BY path", [`${prefix.replace(/[%_]/g, "\\$&")}%`])).rows;
      if (canMemberRead(c)) {
        return { entries: rows.map((r) => toEntry(r, statusMap.get(r.path))) };
      }
      // Agent role: load all active run grants in a single SQL query instead of N+1 `canRead` queries.
      let grantPrefixes: string[] = [];
      if (c.runId) {
        const gr = await q.query<{ resource: string }>(
          "SELECT resource FROM grants WHERE run_id = $1 AND revoked_at IS NULL AND expires_at > $2",
          [c.runId, now()],
        );
        grantPrefixes = gr.rows.map(({ resource }) => resource.slice("files:".length));
      }
      const folder = c.runId && c.agentId ? runFolder(c) : null;
      const visible: FileEntry[] = [];
      for (const r of rows) {
        const allowed =
          (folder !== null && r.path.startsWith(folder)) ||
          grantPrefixes.some((p) => r.path === p || (p.endsWith("/") && r.path.startsWith(p)));
        if (allowed) visible.push(toEntry(r, statusMap.get(r.path)));
      }
      return { entries: visible };
    });
  });

  app.get<{ Querystring: { path: string } }>("/v1/files/versions", async (req) => {
    const c = await caller(req);
    if (!canMemberRead(c)) throw notFound();
    const path = SpacePath.parse(req.query.path);
    return db.as(c.tenant, c.spaceId, async (q) => {
      const rows = (await q.query<FileRow>("SELECT * FROM files WHERE path = $1 ORDER BY created_at DESC", [path])).rows;
      if (rows.length === 0) throw notFound();
      return {
        path,
        versions: rows.map((r) => ({ versionId: r.version_id, size: Number(r.size), createdAt: r.created_at.toISOString(), author: toEntry(r).author, current: r.current })),
      };
    });
  });

  const isTextual = (mediaType: string): boolean =>
    !/openxmlformats/i.test(mediaType) && /^text\/|json|(?:\/|\+)xml\b|csv|markdown|yaml/i.test(mediaType);

  app.post("/v1/files/read", async (req) => {
    const c = await caller(req);
    const b = ReadFileRequest.parse(req.body);
    const row = await db.as(c.tenant, c.spaceId, async (q) => {
      if (!(await canRead(q, c, b.path))) throw notFound();
      if (b.versionId) return (await q.query<FileRow>("SELECT * FROM files WHERE path = $1 AND version_id = $2", [b.path, b.versionId])).rows[0];
      return currentFile(q, b.path);
    });
    if (!row) throw notFound();
    // For PDF, DOCX, XLSX from the client, extracted text sits nearby (`.derived/{path}.txt`): the model reads it.
    const derived = b.versionId || isTextual(row.media_type) ? undefined : await db.as(c.tenant, c.spaceId, (q) => currentFile(q, `.derived/${row.path}.txt`));
    if (!derived && /^image\//i.test(row.media_type) && !/svg/i.test(row.media_type)) {
      throw new HttpError(422, "binary_image", `File ${row.path} is an image (${row.media_type}); use image.analyze to inspect its contents.`);
    }
    const source = derived ?? row;
    const objectKey = objects.key(c.tenant, c.spaceId, source.path);
    const versionId = source.version_id === "null" ? undefined : source.version_id;
    const length = b.length ?? 65_536;
    const sourceSize = Number(source.size);

    if (sourceSize >= RANGE_READ_THRESHOLD_BYTES && typeof objects.getRange === "function") {
      if (b.offset >= sourceSize) {
        return { path: row.path, text: "", offset: b.offset, total: sourceSize, truncated: false, untrusted: true as const };
      }
      const padStart = Math.max(0, b.offset - 4);
      const padEnd = Math.min(sourceSize - 1, b.offset + length + 4 - 1);
      const range = await objects.getRange(objectKey, padStart, padEnd, versionId);
      if (!range) throw notFound();
      const { text, truncated } = decodeUtf8RangeSlice(range.bytes, range.start, range.total, b.offset, length);
      return { path: row.path, text, offset: b.offset, total: range.total, truncated, untrusted: true as const };
    }

    const text = new TextDecoder().decode(await objects.get(objectKey, versionId));
    return { path: row.path, text: text.slice(b.offset, b.offset + length), offset: b.offset, total: text.length, truncated: b.offset + length < text.length, untrusted: true as const };
  });

  /** Best-effort sync of `.derived/{path}.txt` after writing a `.docx` so `POST /v1/files/read` never serves stale text. */
  const syncDocxDerivedText = async (c: Caller, path: string, plainText: string): Promise<void> => {
    const derivedPath = `.derived/${path}.txt`;
    await indexBestEffort(async () => {
      const trimmed = plainText.trim();
      if (trimmed.length > 0) {
        const put = await objects.put(objects.key(c.tenant, c.spaceId, derivedPath), trimmed, "text/plain; charset=utf-8");
        await db.as(c.tenant, c.spaceId, async (q) => {
          await storeFile(q, c, derivedPath, {
            ...put,
            mediaType: "text/plain; charset=utf-8",
            authorUser: c.user,
            authorAgent: c.agentId,
            authorRun: c.runId,
            sources: [path],
          });
        });
      } else {
        const removed = await db.as(c.tenant, c.spaceId, async (q) => {
          const r = await q.query("UPDATE files SET deleted_at = now() WHERE path = $1 AND current AND deleted_at IS NULL", [derivedPath]);
          return (r.rowCount ?? 0) > 0;
        });
        if (removed) {
          await objects.remove(objects.key(c.tenant, c.spaceId, derivedPath));
        }
      }
    });
  };

  app.post("/v1/files/write", async (req) => {
    const c = await caller(req);
    if (!canMemberWrite(c)) throw new HttpError(403, "forbidden", "write requires owner or editor role");
    const b = WriteFileRequest.parse(req.body);
    const payload = decodePayload(b.content, b.encoding);
    const derivedMatch = DERIVED_PATH_RE.exec(b.path);

    // Phase 1: short read-only pre-check (expectedSha256 + quota) before touching S3.
    const precheck = await db.as(c.tenant, c.spaceId, async (q) => {
      const existing = await currentFile(q, b.path);
      if (b.expectedSha256) {
        if (!existing) {
          throw new HttpError(409, "conflict", "target file does not exist");
        }
        if (existing.sha256 !== b.expectedSha256) {
          throw new HttpError(409, "conflict", "file was modified concurrently", { currentSha256: existing.sha256 });
        }
      }
      await checkQuota(q, payload.byteLength);
      return { hadExisting: Boolean(existing) };
    });

    // Phase 2: S3 upload strictly OUTSIDE any PostgreSQL transaction.
    const objectKey = objects.key(c.tenant, c.spaceId, b.path);
    const put = await objects.put(objectKey, payload, b.mediaType);

    // Phase 3: short commit transaction (FOR UPDATE + quota + metadata + outbox, zero S3 I/O).
    let written: {
      entry: FileEntry;
      row: FileRow;
      origForDerived?: { row: FileRow; artifactTitle?: string; reportPath?: string };
      reportPath?: string;
      pairedHtml?: { row: FileRow; artifactTitle?: string };
      upsertedEvent?: SpaceEvent & { event: "file.upserted" };
    };
    try {
      written = await db.as(c.tenant, c.spaceId, async (q) => {
        if (b.expectedSha256) {
          const existing = (
            await q.query<FileRow>("SELECT * FROM files WHERE path = $1 AND current AND deleted_at IS NULL FOR UPDATE", [b.path])
          ).rows[0];
          if (!existing) {
            throw new HttpError(409, "conflict", "target file does not exist");
          }
          if (existing.sha256 !== b.expectedSha256) {
            throw new HttpError(409, "conflict", "file was modified concurrently", { currentSha256: existing.sha256 });
          }
        }
        await checkQuota(q, payload.byteLength);
        const row = await storeFile(q, c, b.path, {
          ...put,
          mediaType: b.mediaType,
          authorUser: c.user,
          authorAgent: c.agentId,
          authorRun: c.runId,
          sources: b.sources,
          ...(b.originThreadId ? { originThreadId: b.originThreadId } : {}),
        });
        let upsertedEvent: (SpaceEvent & { event: "file.upserted" }) | undefined;
        if (!derivedMatch && isIndexableFilePath(b.path)) {
          upsertedEvent = {
            event: "file.upserted",
            id: randomUUID(),
            tenant: c.tenant,
            scope: c.spaceId,
            at: now().toISOString(),
            sourceKind: sourceKindForSpaceFile(b.path, b.mediaType),
            sourceId: b.path,
            versionId: row.version_id,
            sha256: row.sha256,
            mediaType: b.mediaType,
            ...(row.origin_thread_id ? { originThreadId: row.origin_thread_id } : {}),
          };
          await insertSpaceOutbox(q, upsertedEvent);
        }
        let origForDerived: { row: FileRow; artifactTitle?: string; reportPath?: string } | undefined;
        let reportPath: string | undefined;
        let pairedHtml: { row: FileRow; artifactTitle?: string } | undefined;

        if (opts.search) {
          if (derivedMatch) {
            const origPath = derivedMatch[1]!;
            if (isIndexableFilePath(origPath)) {
              const orig = await currentFile(q, origPath);
              if (orig) {
                const artTitle = await artifactTitleForFile(q, orig.id);
                const repCand = pairedReportCandidate(orig.path);
                const repRow = repCand ? await currentFile(q, repCand) : undefined;
                origForDerived = {
                  row: orig,
                  ...(artTitle ? { artifactTitle: artTitle } : {}),
                  ...(repRow ? { reportPath: repRow.path } : {}),
                };
              }
            }
          } else if (isIndexableFilePath(b.path)) {
            const repCand = pairedReportCandidate(b.path);
            if (repCand && (await currentFile(q, repCand))) {
              reportPath = repCand;
            }
            const htmlCand = pairedHtmlCandidate(b.path);
            if (htmlCand) {
              const htmlRow = await currentFile(q, htmlCand);
              if (htmlRow) {
                const artTitle = await artifactTitleForFile(q, htmlRow.id);
                pairedHtml = { row: htmlRow, ...(artTitle ? { artifactTitle: artTitle } : {}) };
              }
            }
          }
        }

        return { entry: toEntry(row), row, origForDerived, reportPath, pairedHtml, upsertedEvent };
      });
    } catch (err) {
      await cleanupUncommittedObject(objectKey, put.versionId, precheck.hadExisting);
      throw err;
    }

    if (written.upsertedEvent) {
      await emitQueuedContext(written.upsertedEvent, fileTitleFromPath(b.path));
    }

    let docxExtracted: Awaited<ReturnType<typeof extractSearchText>> | undefined;
    if (!derivedMatch && isIndexableFilePath(b.path) && isDocxFile(b.path, b.mediaType)) {
      docxExtracted = await extractSearchText({ path: b.path, mediaType: b.mediaType, bytes: payload });
      await syncDocxDerivedText(c, b.path, docxExtracted.text);
    }

    if (opts.search) {
      const search = opts.search;
      enqueueSearchIndex(async () => {
        if (derivedMatch) {
          const target = written.origForDerived;
          if (!target) return;
          const body = truncateUtf8Bytes(payload.toString("utf8").trim(), MAX_INDEX_TEXT_BYTES).text;
          await upsertSearchDocs(search, [
            {
              tenant: c.tenant,
              scope: c.spaceId,
              entityType: "file",
              entityId: target.row.path,
              spaceId: rawSharedSpaceId(c.spaceId),
              filePath: target.row.path,
              mediaType: target.row.media_type,
              reportPath: target.reportPath ?? null,
              title: target.artifactTitle || fileTitleFromPath(target.row.path),
              body,
              authorKind: target.row.author_agent ? "agent" : "user",
              authorId: target.row.author_agent ?? target.row.author_user,
              updatedAt: target.row.created_at,
            },
          ]);
          return;
        }
        if (isIndexableFilePath(b.path)) {
          const extracted = docxExtracted ?? (await extractSearchText({ path: b.path, mediaType: b.mediaType, bytes: payload }));
          const docs: SearchDocumentInput[] = [
            {
              tenant: c.tenant,
              scope: c.spaceId,
              entityType: "file",
              entityId: b.path,
              spaceId: rawSharedSpaceId(c.spaceId),
              filePath: b.path,
              mediaType: b.mediaType,
              reportPath: written.reportPath ?? null,
              title: extracted.title || fileTitleFromPath(b.path),
              body: extracted.text,
              authorKind: c.agentId ? "agent" : "user",
              authorId: c.agentId ?? c.user,
              updatedAt: written.row.created_at,
            },
          ];
          if (written.pairedHtml) {
            const htmlRow = written.pairedHtml.row;
            const htmlBytes = await objects.get(
              objects.key(c.tenant, c.spaceId, htmlRow.path),
              htmlRow.version_id === "null" ? undefined : htmlRow.version_id,
            );
            const htmlExtracted = await extractSearchText({ path: htmlRow.path, mediaType: htmlRow.media_type, bytes: htmlBytes });
            docs.push({
              tenant: c.tenant,
              scope: c.spaceId,
              entityType: "file",
              entityId: htmlRow.path,
              spaceId: rawSharedSpaceId(c.spaceId),
              filePath: htmlRow.path,
              mediaType: htmlRow.media_type,
              reportPath: b.path,
              title: written.pairedHtml.artifactTitle || htmlExtracted.title || fileTitleFromPath(htmlRow.path),
              body: htmlExtracted.text,
              authorKind: htmlRow.author_agent ? "agent" : "user",
              authorId: htmlRow.author_agent ?? htmlRow.author_user,
              updatedAt: htmlRow.created_at,
            });
          }
          await upsertSearchDocs(search, docs);
        }
      });
    }

    return written.entry;
  });

  app.delete<{ Querystring: { path: string } }>("/v1/files", async (req) => {
    const c = await caller(req);
    if (!canMemberWrite(c)) throw new HttpError(403, "forbidden", "delete requires owner or editor role");
    const path = SpacePath.parse(req.query.path);
    const deletedEvent = await db.as(c.tenant, c.spaceId, async (q) => {
      const r = await q.query<{ media_type: string | null }>(
        "UPDATE files SET deleted_at = now() WHERE path = $1 AND current AND deleted_at IS NULL RETURNING media_type",
        [path],
      );
      if (r.rowCount === 0) throw notFound();
      const ev: SpaceEvent | undefined = !path.startsWith(".derived/")
        ? {
            event: "file.deleted",
            id: randomUUID(),
            tenant: c.tenant,
            scope: c.spaceId,
            at: now().toISOString(),
            sourceKind: sourceKindForSpaceFile(path, r.rows[0]?.media_type),
            sourceId: path,
          }
        : undefined;
      if (ev) await insertSpaceOutbox(q, ev);
      return ev;
    });
    await objects.remove(objects.key(c.tenant, c.spaceId, path)); // versions remain in the bucket
    if (opts.search && !path.startsWith(".derived/")) {
      await indexBestEffort(() => opts.search!.deleteDocument(c.tenant, c.spaceId, "file", path));
    }
    if (opts.context && !path.startsWith(".derived/")) {
      // Fast-path delete (<10ms) across file/image/table kinds so deleted file vanishes from context search immediately.
      await indexBestEffort(async () => {
        await opts.context!.deleteSource(c.tenant, c.spaceId, "file", path);
        await opts.context!.deleteSource(c.tenant, c.spaceId, "image", path);
        await opts.context!.deleteSource(c.tenant, c.spaceId, "table", path);
      });
    }
    if (deletedEvent && opts.onSpaceEvent) {
      await indexBestEffort(async () => {
        await opts.onSpaceEvent!(deletedEvent);
      });
    }
    return { path, deleted: true as const };
  });

  app.post("/v1/files/download-url", async (req) => {
    const c = await caller(req);
    const b = DownloadUrlRequest.parse(req.body);
    const row = await db.as(c.tenant, c.spaceId, async (q) => ((await canRead(q, c, b.path)) ? currentFile(q, b.path) : undefined));
    if (!row) throw notFound();
    const ttl = opts.downloadTtlSec ?? 300;
    const url = await objects.downloadUrl(objects.key(c.tenant, c.spaceId, row.path), ttl, b.versionId ?? (row.version_id === "null" ? undefined : row.version_id));
    return { url, expiresAt: new Date(now().getTime() + ttl * 1000).toISOString() };
  });

  app.post("/v1/uploads", async (req) => {
    const c = await caller(req);
    if (!canMemberWrite(c)) throw new HttpError(403, "forbidden", "uploads require owner or editor role");
    const b = CreateUploadRequest.parse(req.body);
    const ttl = opts.uploadTtlSec ?? 600;
    return db.as(c.tenant, c.spaceId, async (q) => {
      const existing = (await q.query<{ id: string; object_key: string; max_bytes: string; expires_at: Date }>("SELECT * FROM uploads WHERE idempotency_key = $1", [b.idempotencyKey])).rows[0];
      if (existing) {
        // Retrying the call with the same key returns the same upload.
        return { uploadId: existing.id, url: await objects.uploadUrl(existing.object_key, ttl), expiresAt: existing.expires_at.toISOString(), maxBytes: Number(existing.max_bytes) };
      }
      await checkQuota(q, b.maxBytes);
      const id = randomUUID();
      const objectKey = objects.key(c.tenant, c.spaceId, b.targetPath);
      const expiresAt = new Date(now().getTime() + ttl * 1000);
      await q.query(
        "INSERT INTO uploads (id, tenant, space_id, owner, target_path, object_key, max_bytes, idempotency_key, expires_at, origin_thread_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
        [id, c.tenant, c.spaceId, c.user, b.targetPath, objectKey, b.maxBytes, b.idempotencyKey, expiresAt, b.originThreadId ?? null],
      );
      return { uploadId: id, url: await objects.uploadUrl(objectKey, ttl), expiresAt: expiresAt.toISOString(), maxBytes: b.maxBytes };
    });
  });

  app.post<{ Params: { uploadId: string } }>("/v1/uploads/:uploadId/confirm", async (req) => {
    const c = await caller(req);
    if (!canMemberWrite(c)) throw new HttpError(403, "forbidden", "upload confirmation requires owner or editor role");
    const b = ConfirmUploadRequest.parse(req.body);

    type UploadRow = {
      id: string;
      target_path: string;
      object_key: string;
      max_bytes: string;
      file_id: string | null;
      origin_thread_id: string | null;
    };

    // Phase 1: short read transaction to check existence & idempotent already-confirmed upload.
    const initial = await db.as(c.tenant, c.spaceId, async (q) => {
      const up = (await q.query<UploadRow>("SELECT * FROM uploads WHERE id = $1", [req.params.uploadId])).rows[0];
      if (!up) throw notFound();
      if (up.file_id) {
        const existing = (await q.query<FileRow>("SELECT * FROM files WHERE id = $1", [up.file_id])).rows[0] as FileRow;
        return { done: true as const, entry: toEntry(existing) };
      }
      return { done: false as const, up };
    });
    if (initial.done) return initial.entry;

    // Phase 2: streaming S3 read + SHA-256 strictly OUTSIDE any PG transaction (no 100 MiB RAM buffer).
    const up = initial.up;
    const maxBytes = Number(up.max_bytes);
    let verified: { size: number; sha256: string; versionId: string; mediaType: string; exceededMaxBytes?: boolean } | undefined;
    if (typeof objects.getStreamAndHash === "function") {
      verified = await objects.getStreamAndHash(up.object_key, { maxBytes });
    } else {
      const head = await objects.head(up.object_key);
      if (head) {
        const bytes = await objects.get(up.object_key, head.versionId === "null" ? undefined : head.versionId);
        verified = {
          size: bytes.byteLength,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          versionId: head.versionId,
          mediaType: head.mediaType,
          exceededMaxBytes: bytes.byteLength > maxBytes,
        };
      }
    }
    if (!verified) throw new HttpError(409, "upload_mismatch", "the object was not uploaded");
    if (verified.exceededMaxBytes || verified.size !== b.size || verified.sha256 !== b.sha256 || verified.size > maxBytes) {
      throw new HttpError(409, "upload_mismatch", "uploaded object does not match the reported size and hash");
    }

    // Phase 3: short commit transaction (`FOR UPDATE` + storeFile + outbox, zero S3 I/O).
    const confirmed = await db.as(c.tenant, c.spaceId, async (q) => {
      const locked = (await q.query<UploadRow>("SELECT * FROM uploads WHERE id = $1 FOR UPDATE", [req.params.uploadId])).rows[0];
      if (!locked) throw notFound();
      if (locked.file_id) {
        return {
          entry: toEntry((await q.query<FileRow>("SELECT * FROM files WHERE id = $1", [locked.file_id])).rows[0] as FileRow),
          index: undefined,
          upsertedEvent: undefined,
        };
      }
      const row = await storeFile(q, c, locked.target_path, {
        versionId: verified.versionId,
        size: b.size,
        sha256: verified.sha256,
        mediaType: verified.mediaType,
        authorUser: c.user,
        authorRun: c.runId,
        sources: ["device"],
        ...(locked.origin_thread_id ? { originThreadId: locked.origin_thread_id } : {}),
      });
      await q.query("UPDATE uploads SET file_id = $1 WHERE id = $2", [row.id, locked.id]);
      let upsertedEvent: (SpaceEvent & { event: "file.upserted" }) | undefined;
      if (isIndexableFilePath(locked.target_path)) {
        upsertedEvent = {
          event: "file.upserted",
          id: randomUUID(),
          tenant: c.tenant,
          scope: c.spaceId,
          at: now().toISOString(),
          sourceKind: sourceKindForSpaceFile(locked.target_path, verified.mediaType),
          sourceId: locked.target_path,
          versionId: row.version_id,
          sha256: row.sha256,
          mediaType: verified.mediaType,
          ...(locked.origin_thread_id ? { originThreadId: locked.origin_thread_id } : {}),
        };
        await insertSpaceOutbox(q, upsertedEvent);
      }
      let derivedRow: FileRow | undefined;
      let reportPath: string | undefined;
      if (opts.search && isIndexableFilePath(locked.target_path)) {
        derivedRow = await currentFile(q, `.derived/${locked.target_path}.txt`);
        const repCand = pairedReportCandidate(locked.target_path);
        if (repCand && (await currentFile(q, repCand))) reportPath = repCand;
      }
      return {
        entry: toEntry(row),
        index: {
          row,
          objectKey: locked.object_key,
          versionId: verified.versionId,
          size: b.size,
          mediaType: verified.mediaType,
          derivedRow,
          reportPath,
        },
        upsertedEvent,
      };
    });

    if (confirmed.upsertedEvent) {
      await emitQueuedContext(confirmed.upsertedEvent, fileTitleFromPath(confirmed.upsertedEvent.sourceId));
    }

    if (opts.search && confirmed.index && isIndexableFilePath(confirmed.index.row.path)) {
      const search = opts.search;
      const idx = confirmed.index;
      enqueueSearchIndex(async () => {
        let title = fileTitleFromPath(idx.row.path);
        let body = "";
        if (idx.derivedRow) {
          const derivedBytes = await objects.get(
            objects.key(c.tenant, c.spaceId, idx.derivedRow.path),
            idx.derivedRow.version_id === "null" ? undefined : idx.derivedRow.version_id,
          );
          body = truncateUtf8Bytes(new TextDecoder("utf-8", { fatal: false }).decode(derivedBytes).trim(), MAX_INDEX_TEXT_BYTES).text;
        } else if (idx.size <= MAX_BINARY_EXTRACT_BYTES) {
          const fileBytes = await objects.get(idx.objectKey, idx.versionId === "null" ? undefined : idx.versionId);
          const extracted = await extractSearchText({ path: idx.row.path, mediaType: idx.mediaType, bytes: fileBytes });
          if (extracted.title) title = extracted.title;
          body = extracted.text;
        }
        await upsertSearchDocs(search, [
          {
            tenant: c.tenant,
            scope: c.spaceId,
            entityType: "file",
            entityId: idx.row.path,
            spaceId: rawSharedSpaceId(c.spaceId),
            filePath: idx.row.path,
            mediaType: idx.mediaType,
            reportPath: idx.reportPath ?? null,
            title,
            body,
            authorKind: "user",
            authorId: c.user,
            updatedAt: idx.row.created_at,
          },
        ]);
      });
    }

    return confirmed.entry;
  });

  app.post("/v1/artifacts", async (req) => {
    const c = await caller(req);
    if (!c.runId || !c.agentId) throw new HttpError(403, "forbidden", "artifacts require an agent or harness run token");
    const b = SaveArtifactRequest.parse(req.body);
    const payload = decodePayload(b.content, b.encoding);
    const path = runFolder(c) + b.name;

    // Phase 1: short pre-check quota transaction before S3 upload.
    const precheck = await db.as(c.tenant, c.spaceId, async (q) => {
      await checkQuota(q, payload.byteLength);
      const existing = await currentFile(q, path);
      return { hadExisting: Boolean(existing) };
    });

    // Phase 2: S3 upload strictly OUTSIDE any PG transaction.
    const objectKey = objects.key(c.tenant, c.spaceId, path);
    const put = await objects.put(objectKey, payload, b.mediaType);

    // Phase 3: short commit transaction (quota + storeFile + outbox + artifacts, zero S3 I/O).
    let saved: {
      card: {
        id: string;
        type: string;
        title: string;
        path: string;
        author: FileEntry["author"];
        sources: string[];
        createdAt: string;
        pinned: boolean;
        pinnedBy: string | null;
        pinnedAt: string | null;
        threadId: string | null;
        tags: string[];
      };
      createdAt: Date;
      reportPath?: string;
      pairedHtml?: { row: FileRow; artifactTitle?: string };
      upsertedEvent: SpaceEvent & { event: "file.upserted" };
    };
    try {
      saved = await db.as(c.tenant, c.spaceId, async (q) => {
        await checkQuota(q, payload.byteLength);
        const file = await storeFile(q, c, path, {
          ...put,
          mediaType: b.mediaType,
          authorUser: c.user,
          authorAgent: c.agentId,
          authorRun: c.runId,
          sources: b.sources,
          ...(b.threadId ? { originThreadId: b.threadId } : {}),
        });
        const upsertedEvent: SpaceEvent & { event: "file.upserted" } = {
          event: "file.upserted",
          id: randomUUID(),
          tenant: c.tenant,
          scope: c.spaceId,
          at: now().toISOString(),
          sourceKind: sourceKindForSpaceFile(path, b.mediaType),
          sourceId: path,
          versionId: file.version_id,
          sha256: file.sha256,
          mediaType: b.mediaType,
          ...(b.threadId ? { originThreadId: b.threadId } : {}),
        };
        await insertSpaceOutbox(q, upsertedEvent);
        const tags = b.tags ?? [];
        const a = (
          await q.query<{ id: string; created_at: Date; pinned: boolean; pinned_by: string | null; pinned_at: Date | null; thread_id: string | null; tags: string[] }>(
            "INSERT INTO artifacts (tenant, space_id, owner, file_id, type, title, thread_id, tags) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb) RETURNING id, created_at, pinned, pinned_by, pinned_at, thread_id, tags",
            [c.tenant, c.spaceId, c.user, file.id, b.mediaType, b.title, b.threadId ?? null, JSON.stringify(tags)],
          )
        ).rows[0] as { id: string; created_at: Date; pinned: boolean; pinned_by: string | null; pinned_at: Date | null; thread_id: string | null; tags: string[] };
        let reportPath: string | undefined;
        let pairedHtml: { row: FileRow; artifactTitle?: string } | undefined;
        if (opts.search) {
          const repCand = pairedReportCandidate(path);
          if (repCand && (await currentFile(q, repCand))) reportPath = repCand;
          const htmlCand = pairedHtmlCandidate(path);
          if (htmlCand) {
            const htmlRow = await currentFile(q, htmlCand);
            if (htmlRow) {
              const artTitle = await artifactTitleForFile(q, htmlRow.id);
              pairedHtml = { row: htmlRow, ...(artTitle ? { artifactTitle: artTitle } : {}) };
            }
          }
        }
        return {
          card: {
            id: a.id,
            type: b.mediaType,
            title: b.title,
            path,
            author: toEntry(file).author,
            sources: b.sources,
            createdAt: a.created_at.toISOString(),
            pinned: a.pinned,
            pinnedBy: a.pinned_by,
            pinnedAt: a.pinned_at?.toISOString() ?? null,
            threadId: a.thread_id,
            tags: a.tags ?? [],
          },
          createdAt: a.created_at,
          reportPath,
          pairedHtml,
          upsertedEvent,
        };
      });
    } catch (err) {
      await cleanupUncommittedObject(objectKey, put.versionId, precheck.hadExisting);
      throw err;
    }

    await emitQueuedContext(saved.upsertedEvent, b.title || fileTitleFromPath(path));

    let docxExtracted: Awaited<ReturnType<typeof extractSearchText>> | undefined;
    if (isDocxFile(path, b.mediaType)) {
      docxExtracted = await extractSearchText({ path, mediaType: b.mediaType, bytes: payload });
      await syncDocxDerivedText(c, path, docxExtracted.text);
    }

    if (opts.search) {
      const search = opts.search;
      enqueueSearchIndex(async () => {
        const extracted = docxExtracted ?? (await extractSearchText({ path, mediaType: b.mediaType, bytes: payload }));
        const docs: SearchDocumentInput[] = [
          {
            tenant: c.tenant,
            scope: c.spaceId,
            entityType: "file",
            entityId: path,
            spaceId: rawSharedSpaceId(c.spaceId),
            filePath: path,
            mediaType: b.mediaType,
            reportPath: saved.reportPath ?? null,
            title: b.title || extracted.title || fileTitleFromPath(path),
            body: extracted.text,
            authorKind: "agent",
            authorId: c.agentId ?? null,
            updatedAt: saved.createdAt,
          },
        ];
        if (saved.pairedHtml) {
          const htmlRow = saved.pairedHtml.row;
          const htmlBytes = await objects.get(
            objects.key(c.tenant, c.spaceId, htmlRow.path),
            htmlRow.version_id === "null" ? undefined : htmlRow.version_id,
          );
          const htmlExtracted = await extractSearchText({ path: htmlRow.path, mediaType: htmlRow.media_type, bytes: htmlBytes });
          docs.push({
            tenant: c.tenant,
            scope: c.spaceId,
            entityType: "file",
            entityId: htmlRow.path,
            spaceId: rawSharedSpaceId(c.spaceId),
            filePath: htmlRow.path,
            mediaType: htmlRow.media_type,
            reportPath: path,
            title: saved.pairedHtml.artifactTitle || htmlExtracted.title || fileTitleFromPath(htmlRow.path),
            body: htmlExtracted.text,
            authorKind: htmlRow.author_agent ? "agent" : "user",
            authorId: htmlRow.author_agent ?? htmlRow.author_user,
            updatedAt: htmlRow.created_at,
          });
        }
        await upsertSearchDocs(search, docs);
      });
    }

    return saved.card;
  });

  app.post<{ Params: { artifactId: string } }>("/v1/artifacts/:artifactId/pin", async (req) => {
    const c = await caller(req);
    if (!canMemberWrite(c)) throw new HttpError(403, "forbidden", "pinning artifacts requires owner or editor role");
    const b = PinArtifactRequest.parse(req.body);
    return db.as(c.tenant, c.spaceId, async (q) => {
      const updated = await q.query<{
        id: string;
        file_id: string;
        pinned: boolean;
        pinned_by: string | null;
        pinned_at: Date | null;
        thread_id: string | null;
        tags: string[];
      }>(
        `UPDATE artifacts
            SET pinned = $1,
                pinned_by = $2,
                pinned_at = CASE WHEN $1 THEN $3::timestamptz ELSE NULL END,
                tags = COALESCE($4::jsonb, tags)
          WHERE id = $5
          RETURNING id, file_id, pinned, pinned_by, pinned_at, thread_id, tags`,
        [b.pinned, b.pinned ? c.user : null, now().toISOString(), b.tags !== undefined ? JSON.stringify(b.tags) : null, req.params.artifactId],
      );
      const row = updated.rows[0];
      if (!row) throw notFound();
      const file = (await q.query<{ path: string }>("SELECT path FROM files WHERE id = $1", [row.file_id])).rows[0];
      if (!file) throw notFound();
      return PinArtifactResponse.parse({
        id: row.id,
        path: file.path,
        pinned: row.pinned,
        pinnedBy: row.pinned_by,
        pinnedAt: row.pinned_at?.toISOString() ?? null,
        threadId: row.thread_id,
        tags: row.tags ?? [],
      });
    });
  });

  app.post("/v1/grants", async (req) => {
    const token = bearer(req);
    if (opts.technicalTokens.includes(token)) {
      const raw = req.body as { tenant?: string; spaceId?: string; owner?: string };
      const tenant = typeof raw?.tenant === "string" && raw.tenant ? raw.tenant : "";
      const rawSpace = raw?.spaceId ?? raw?.owner ?? "";
      if (!tenant || !rawSpace) throw new HttpError(400, "invalid_request", "tenant and spaceId are required");
      const spaceId = toSpaceId(rawSpace);
      const b = CreateGrantRequest.parse(req.body);
      return db.as(tenant, spaceId, async (q) => {
        const g = (
          await q.query("INSERT INTO grants (tenant, space_id, owner, run_id, resource, expires_at) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *", [
            tenant,
            spaceId,
            raw?.owner ?? spaceId,
            b.runId,
            b.resource,
            b.expiresAt,
          ])
        ).rows[0];
        return grantOut(g);
      });
    }
    const c = await caller(req);
    if (!canMemberWrite(c)) throw new HttpError(403, "forbidden", "grants are created by owner or editor");
    const b = CreateGrantRequest.parse(req.body);
    return db.as(c.tenant, c.spaceId, async (q) => {
      const g = (await q.query("INSERT INTO grants (tenant, space_id, owner, run_id, resource, expires_at) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *", [c.tenant, c.spaceId, c.user, b.runId, b.resource, b.expiresAt])).rows[0];
      return grantOut(g);
    });
  });

  app.delete<{ Params: { grantId: string } }>("/v1/grants/:grantId", async (req) => {
    const c = await caller(req);
    if (!canMemberWrite(c)) throw new HttpError(403, "forbidden", "grants are revoked by owner or editor");
    return db.as(c.tenant, c.spaceId, async (q) => {
      const g = (await q.query("UPDATE grants SET revoked_at = coalesce(revoked_at, now()) WHERE id = $1 RETURNING *", [req.params.grantId])).rows[0];
      if (!g) throw notFound();
      return grantOut(g);
    });
  });

  app.post<{ Params: { runId: string }; Body: { tenant: string; spaceId?: string; owner?: string } }>("/v1/runs/:runId/close", async (req) => {
    technical(req);
    const b = req.body as { tenant: string; spaceId?: string; owner?: string };
    const spaceId = toSpaceId(b.spaceId ?? b.owner ?? "");
    return db.as(b.tenant, spaceId, async (q) => {
      const r = await q.query("UPDATE grants SET revoked_at = now() WHERE run_id = $1 AND revoked_at IS NULL", [req.params.runId]);
      return { runId: req.params.runId, revokedGrants: r.rowCount ?? 0 };
    });
  });

  app.get<{ Params: { tenant: string; spaceId: string } }>("/v1/internal/spaces/:tenant/:spaceId/summary", async (req) => {
    technical(req);
    const { tenant, spaceId } = req.params;
    return db.as(tenant, spaceId, async (q) => {
      const s = (await q.query<{ quota_bytes: string }>("SELECT quota_bytes FROM spaces")).rows[0];
      if (!s) throw notFound();
      const u = (
        await q.query<{ bytes: string; files: string }>("SELECT coalesce(sum(size), 0) AS bytes, count(*) AS files FROM files WHERE current AND deleted_at IS NULL")
      ).rows[0] as { bytes: string; files: string };
      const a = (
        await q.query<{ artifacts: string }>("SELECT count(*) AS artifacts FROM artifacts a JOIN files f ON f.id = a.file_id WHERE f.current AND f.deleted_at IS NULL")
      ).rows[0] as { artifacts: string };
      const g = (
        await q.query<{ grants: string }>("SELECT count(*) AS grants FROM grants WHERE revoked_at IS NULL AND expires_at > $1", [now()])
      ).rows[0] as { grants: string };
      return SpaceSummaryResponse.parse({
        spaceId,
        usedBytes: Number(u.bytes),
        maxBytes: Number(s.quota_bytes),
        fileCount: Number(u.files),
        artifactCount: Number(a.artifacts),
        activeGrantCount: Number(g.grants),
      });
    });
  });

  // --- Space Context endpoints (`space-context-stage-1`) ----------------------------------------

  const effectiveAllowedConnections = async (
    req: FastifyRequest,
    c: Caller,
    requested?: readonly string[],
  ): Promise<string[]> => {
    const reqNorm = requested?.length
      ? Array.from(new Set(requested.map(normalizeConnectionId).filter(Boolean)))
      : undefined;
    if (opts.resolveAllowedConnections) {
      const resolved = Array.from(
        new Set((await opts.resolveAllowedConnections(bearer(req), c)).map(normalizeConnectionId).filter(Boolean)),
      );
      return reqNorm ? reqNorm.filter((id) => resolved.includes(id)) : resolved;
    }
    if (c.hasInlineTools) {
      const tokenConns = Array.from(
        new Set((c.allowedConnections ?? []).map(normalizeConnectionId).filter(Boolean)),
      );
      return reqNorm ? reqNorm.filter((id) => tokenConns.includes(id)) : tokenConns;
    }
    if (c.runId && reqNorm) {
      return reqNorm;
    }
    return [];
  };

  const callerPlan = (
    c: Caller,
    extra?: { threadId?: string; conversationId?: string; contextIds?: readonly string[] },
  ) =>
    buildEffectiveContextPlan({
      tenant: c.tenant,
      userId: c.user,
      spaceId: c.spaceId,
      ...(extra?.threadId ? { threadId: extra.threadId } : {}),
      ...(extra?.conversationId ? { conversationId: extra.conversationId } : {}),
      ...(c.deptAncestors ? { deptAncestors: c.deptAncestors } : {}),
      ...(extra?.contextIds ? { contextIds: extra.contextIds } : {}),
      ...(c.excludeConfidential ? { excludeConfidential: true } : {}),
    });

  const resolveDepartmentNamesBestEffort = async (): Promise<ReadonlyMap<number, string> | undefined> => {
    if (!opts.resolveDepartmentNames) return undefined;
    try {
      return await opts.resolveDepartmentNames();
    } catch {
      return undefined;
    }
  };

  const lookupSourceCurationMeta = async (
    tenant: string,
    scope: string,
    sourceId: string,
  ): Promise<{ verified: boolean; sensitivity: ContextSensitivity; expiresAt?: string } | null> => {
    if (!opts.context) return null;
    for (const kind of ["file", "table", "image", "thread"] as const) {
      const status = await opts.context.getSourceStatus(tenant, scope, kind, sourceId).catch(() => null);
      if (status && status.status !== "deleted") {
        return {
          verified: status.verified,
          sensitivity: status.sensitivity,
          ...(status.expiresAt ? { expiresAt: status.expiresAt } : {}),
        };
      }
    }
    return null;
  };

  app.post("/v1/context/search", async (req) => {
    const c = await caller(req);
    const b = ContextSearchRequest.parse(req.body);
    const plan = callerPlan(c, {
      ...(b.threadId ? { threadId: b.threadId } : {}),
      ...(b.conversationId ? { conversationId: b.conversationId } : {}),
      ...(b.contextIds ? { contextIds: b.contextIds } : {}),
    });

    let queryEmbedding: number[] | null = null;
    if (opts.embedQuery) {
      try {
        const res = await opts.embedQuery(b.query);
        queryEmbedding = res?.embedding ?? null;
      } catch {
        queryEmbedding = null;
      }
    }

    if (opts.context) {
      const [allowedConnections, departmentNames] = await Promise.all([
        effectiveAllowedConnections(req, c, b.allowedConnections),
        resolveDepartmentNamesBestEffort(),
      ]);
      const base=await opts.context.search({
        plan,
        query: b.query,
        queryEmbedding,
        ...(b.modalities ? { modalities: b.modalities } : {}),
        allowedConnections,
        limit: b.limit,
        ...(c.runId ? { runId: c.runId } : {}),
        ...(b.turnSeq !== undefined ? { turnSeq: b.turnSeq } : {}),
        mode: b.mode,
        ...(opts.rerank ? { rerank: opts.rerank } : {}),
        ...(departmentNames ? { departmentNames } : {}),
      });
      if (!externalChatEnabled() || c.excludeConfidential || b.contextIds?.length || (b.modalities && !b.modalities.includes("text"))) return base;
      return mergeExternalChat(
        base,
        { op: "search", tenant: c.tenant, scope: plan.primaryScope, query: b.query, vector: queryEmbedding, limit: b.limit },
        b.limit,
      );
    }

    if (opts.search) {
      const fb = await opts.search.search({
        tenant: plan.tenant,
        allowedScopes: plan.allowedScopes,
        query: b.query,
        limit: b.limit,
        offset: 0,
      });
      const hits = fb.hits.map((h, idx) => {
        const scope = h.scope === "space" && h.spaceId ? `shared:${h.spaceId}` : plan.primaryScope;
        return {
          chunkId: 0,
          citationId: `S${idx + 1}`,
          sourceKind: (h.filePath ? "file" : "thread") as "file" | "thread",
          sourceId: h.filePath ?? h.messageId ?? h.id,
          scope,
          ...(h.spaceId ? { spaceId: h.spaceId } : {}),
          ...(h.filePath ? { filePath: h.filePath } : {}),
          modality: "text" as const,
          title: h.title,
          sectionPath: "",
          snippet: h.snippet,
          anchor: h.filePath
            ? ({ kind: "doc", quote: h.snippet.slice(0, 180) } as const)
            : ({
                kind: "message",
                messageId: h.messageId ?? h.id,
                ...(h.threadId ? { threadId: h.threadId } : {}),
                ...(h.conversationId ? { conversationId: h.conversationId } : {}),
                ...(h.seq ? { seq: h.seq } : {}),
              } as const),
          score: h.score,
          verified: false,
          untrusted: true as const,
        };
      });
      return {
        hits,
        degraded: true,
        degradedReason: "context_store_not_configured",
        containsSharedContext: hits.some((h) => isSharedOrOrgScope(h.scope)),
      };
    }

    return { hits: [], degraded: true, degradedReason: "context_store_not_configured", containsSharedContext: false };
  });

  app.post("/v1/context/read", async (req) => {
    const c = await caller(req);
    const b = ContextReadRequest.parse(req.body);
    const plan = callerPlan(c, {
      ...(b.threadId ? { threadId: b.threadId } : {}),
      ...(b.conversationId ? { conversationId: b.conversationId } : {}),
    });

    if (b.file && (!isIndexableFilePath(b.sourceId) || (b.scope && b.scope !== c.spaceId) || !canMemberRead(c))) throw notFound();
    if (b.sourceId.startsWith("external_chat/")) {
      if (!externalChatEnabled() || c.excludeConfidential || (b.scope && b.scope !== plan.primaryScope))
        throw new HttpError(403, "forbidden", "unavailable chat source");
      const result = (await externalChatCall({
        op: "read",
        tenant: c.tenant,
        scope: plan.primaryScope,
        sourceId: b.sourceId,
        versionId: b.versionId,
      }).catch(() => {
        throw new HttpError(404, "not_found", "unavailable chat source");
      })) as { text: string };
      return { ...result, text: result.text.slice(0, b.maxChars), truncated: result.text.length > b.maxChars };
    }

    let sharedReadGrant: { allowed: boolean; pinnedVersion?: string; shareId?: string; contextId?: string } = { allowed: false };
    if (b.scope && !plan.allowedScopes.includes(b.scope)) {
      if (opts.context) {
        sharedReadGrant = await opts.context.hasContextShareForSource(c.tenant, plan, b.scope, b.sourceId, b.versionId);
      }
      if (!sharedReadGrant.allowed) {
        throw new HttpError(403, "forbidden", "requested scope is outside caller context plan");
      }
    }

    if (c.excludeConfidential && opts.context) {
      const scopesToCheck = b.scope ? [b.scope] : plan.allowedScopes;
      for (const sc of scopesToCheck) {
        const meta = await lookupSourceCurationMeta(c.tenant, sc, b.sourceId);
        if (meta?.sensitivity === "confidential") {
          throw new HttpError(403, "forbidden", "confidential context is blocked when external tools are enabled");
        }
      }
    }

    if (b.file) {
      if (b.file.mode === "find" && !b.file.needle) throw new HttpError(400, "invalid_input", "file.needle is required for find");
      if (b.anchor || b.versionId) throw new HttpError(400, "invalid_input", "Use file.sha256 for the current file without anchor or versionId");
      const row = await db.as(c.tenant, c.spaceId, async (q) => {
        if (!(await canRead(q, c, b.sourceId))) throw notFound();
        return currentFile(q, b.sourceId);
      });
      if (!row) throw notFound();
      if (!/\.(?:html?|txt|md|markdown|csv|tsv|log|jsonl?|ya?ml|xml|sql|[jt]sx?|css)$/i.test(row.path) || /^image\//i.test(row.media_type))
        throw new HttpError(422, "unsupported_file", "Use document search or image analysis for this file");
      if (Number(row.size) > FILE_NAV_BYTES) throw new HttpError(413, "too_large", "Use indexed context.search above 8 MiB");
      if (b.file.sha256 && b.file.sha256 !== row.sha256) throw new HttpError(409, "version_changed", "File changed. Request a new outline");
      const bytes = await objects.get(objects.key(c.tenant, c.spaceId, row.path), row.version_id === "null" ? undefined : row.version_id);
      if (bytes.byteLength > FILE_NAV_BYTES || createHash("sha256").update(bytes).digest("hex") !== row.sha256)
        throw new HttpError(409, "version_changed", "File changed. Request a new outline");
      let source: string;
      try { source = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
      catch { throw new HttpError(422, "invalid_text", "UTF-8 text required"); }
      const result = navigateFile(source, /\.html?$/i.test(row.path), b.file, b.maxChars);
      return { sourceId: row.path, scope: c.spaceId, title: fileTitleFromPath(row.path), sha256: row.sha256, bytes: bytes.length,
        ...result, containsSharedContext: isSharedOrOrgScope(c.spaceId), untrusted: true as const };
    }

    if (opts.context) {
      const effectiveVersion = sharedReadGrant.pinnedVersion ?? b.versionId;
      const chunks = await opts.context.readSourceChunks(c.tenant, plan.allowedScopes, b.sourceId, {
        ...(b.scope ? { scope: b.scope } : {}),
        ...(effectiveVersion ? { versionId: effectiveVersion } : {}),
        plan,
        ...(b.anchor ? { anchor: b.anchor } : {}),
        expandSiblings: b.expandSiblings,
        limit: 16,
      });
      if (chunks.length > 0) {
        const first = chunks[0]!;
        let combined = chunks
          .map((ch) => (ch.sectionPath ? `## ${ch.sectionPath}\n${ch.body}` : ch.body))
          .join("\n\n");
        let truncated = false;
        if (combined.length > b.maxChars) {
          combined = combined.slice(0, b.maxChars);
          truncated = true;
        }
        return {
          sourceId: first.sourceId,
          scope: first.scope,
          title: first.title || first.sourceId,
          text: combined,
          blocks: chunks.map((ch, idx) => ({
            blockIndex: idx,
            parentId: ch.parentId,
            sectionPath: ch.sectionPath,
            text: ch.body,
            modality: ch.modality,
            anchor: ch.anchor,
          })),
          anchor: b.anchor ?? first.anchor,
          truncated,
          containsSharedContext: isSharedOrOrgScope(first.scope) || first.scope !== c.spaceId || Boolean(sharedReadGrant.shareId),
          untrusted: true as const,
        };
      }
    }

    // Fallback: read `.derived/{sourceId}.blocks.json` or raw file text inside caller's primary scope
    if (isIndexableFilePath(b.sourceId)) {
      const targetScope = b.scope ?? c.spaceId;
      if (targetScope === c.spaceId) {
        const row = await db.as(c.tenant, c.spaceId, async (q) => currentFile(q, b.sourceId));
        if (row) {
          const blocksKey = objects.key(c.tenant, c.spaceId, `.derived/${row.path}.blocks.json`);
          const cachedHead = await objects.head(blocksKey).catch(() => undefined);
          if (cachedHead) {
            try {
              const raw = await objects.get(blocksKey, cachedHead.versionId === "null" ? undefined : cachedHead.versionId);
              const parsed = ContextBlocksDocument.safeParse(JSON.parse(Buffer.from(raw).toString("utf8")));
              if (parsed.success && parsed.data.sha256 === row.sha256 && parsed.data.blocks.length > 0) {
                let text = parsed.data.blocks
                  .map((blk) => (blk.sectionPath ? `## ${blk.sectionPath}\n${blk.text}` : blk.text))
                  .join("\n\n");
                let truncated = false;
                if (text.length > b.maxChars) {
                  text = text.slice(0, b.maxChars);
                  truncated = true;
                }
                return {
                  sourceId: row.path,
                  scope: c.spaceId,
                  title: fileTitleFromPath(row.path),
                  text,
                  blocks: parsed.data.blocks.slice(0, 20),
                  ...(b.anchor ? { anchor: b.anchor } : {}),
                  truncated,
                  containsSharedContext: isSharedOrOrgScope(c.spaceId),
                  untrusted: true as const,
                };
              }
            } catch {
              // Fall through to native extraction
            }
          }
          const bytes = await objects.get(
            objects.key(c.tenant, c.spaceId, row.path),
            row.version_id === "null" ? undefined : row.version_id,
          );
          const extracted = await extractDocumentBlocks({
            path: row.path,
            mediaType: row.media_type,
            sha256: row.sha256,
            bytes,
          });
          let text = extracted.derivedText;
          let truncated = false;
          if (text.length > b.maxChars) {
            text = text.slice(0, b.maxChars);
            truncated = true;
          }
          return {
            sourceId: row.path,
            scope: c.spaceId,
            title: extracted.title,
            text,
            blocks: extracted.document.blocks.slice(0, 20),
            ...(b.anchor ? { anchor: b.anchor } : {}),
            truncated,
            containsSharedContext: isSharedOrOrgScope(c.spaceId),
            untrusted: true as const,
          };
        }
      }
    }

    throw notFound();
  });

  app.post("/v1/context/list", async (req) => {
    const c = await caller(req);
    const b = ContextListRequest.parse(req.body ?? {});
    const plan = callerPlan(c, {
      ...(b.threadId ? { threadId: b.threadId } : {}),
      ...(b.conversationId ? { conversationId: b.conversationId } : {}),
    });

    if (opts.context) {
      try {
        const items = await opts.context.listSources(c.tenant, plan.allowedScopes, b.limit, plan);
        return { items, degraded: false };
      } catch {
        // Fall through to degraded catalog listing
      }
    }

    const fallbackRows = await db.as(c.tenant, c.spaceId, async (q) =>
      (
        await q.query<FileRow>(
          "SELECT * FROM files WHERE current AND deleted_at IS NULL AND path NOT LIKE '.derived/%' ORDER BY created_at DESC LIMIT $1",
          [b.limit],
        )
      ).rows,
    );
    return {
      items: fallbackRows.map((r) => ({
        scope: c.spaceId,
        sourceKind: "file" as const,
        sourceId: r.path,
        title: fileTitleFromPath(r.path),
        status: "queued" as const,
        chunkCount: 0,
        ...(r.origin_thread_id ? { originThreadId: r.origin_thread_id } : {}),
        verified: false,
        updatedAt: r.created_at.toISOString(),
      })),
      degraded: true,
    };
  });

  app.post("/v1/context/blocks", async (req) => {
    const c = await caller(req);
    const b = ContextBlocksRequest.parse(req.body);
    const authz = await authorizeContextFile(c, b);
    const row = authz.row;
    if (!row) throw notFound();

    const curationFields = authz.curationMeta
      ? {
          ...(authz.curationMeta.verified ? { verified: true } : {}),
          sensitivity: authz.curationMeta.sensitivity,
          ...(authz.curationMeta.expiresAt ? { expiresAt: authz.curationMeta.expiresAt } : {}),
        }
      : {};

    const useCurrentDerived = !authz.effectiveVersionId || authz.effectiveVersionId === row.version_id;
    const blocksKey = objects.key(c.tenant, authz.targetScope, `.derived/${authz.path}.blocks.json`);
    if (useCurrentDerived) {
      const cachedHead = await objects.head(blocksKey).catch(() => undefined);
      if (cachedHead) {
        try {
          const raw = await objects.get(blocksKey, cachedHead.versionId === "null" ? undefined : cachedHead.versionId);
          const parsed = ContextBlocksDocument.safeParse(JSON.parse(Buffer.from(raw).toString("utf8")));
          if (parsed.success && parsed.data.sha256 === row.sha256) {
            return {
              path: row.path,
              mediaType: parsed.data.mediaType,
              ...(parsed.data.totalPages ? { totalPages: parsed.data.totalPages } : {}),
              blocks: parsed.data.blocks,
              ...curationFields,
            };
          }
        } catch {
          // Re-extract below
        }
      }
    }

    const objectVersion =
      authz.effectiveVersionId && authz.effectiveVersionId !== "null"
        ? authz.effectiveVersionId
        : row.version_id === "null"
          ? undefined
          : row.version_id;
    const bytes = await objects.get(objects.key(c.tenant, authz.targetScope, row.path), objectVersion);
    const extracted = await extractDocumentBlocks({
      path: row.path,
      mediaType: row.media_type,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      bytes,
    });
    if (useCurrentDerived) {
      await objects.put(blocksKey, Buffer.from(JSON.stringify(extracted.document), "utf8"), "application/json").catch(() => undefined);
    }
    return {
      path: row.path,
      mediaType: extracted.document.mediaType,
      ...(extracted.document.totalPages ? { totalPages: extracted.document.totalPages } : {}),
      blocks: extracted.document.blocks,
      ...curationFields,
    };
  });

  // --- Stage 3: Named Contexts & Live/Snapshot Sharing (`/v1/contexts/*`) ----------------------

  const requireContextStore = (): ContextStore => {
    if (!opts.context) throw new HttpError(503, "unavailable", "context store is not configured");
    return opts.context;
  };
  const canMutateContexts = (c: Caller): boolean => canMemberWrite(c) || c.role === "agent";

  const validateMembersOwnership = async (
    store: ContextStore,
    c: Caller,
    members: readonly ContextMemberInput[],
  ): Promise<ContextMemberInput[]> => {
    const normalized: ContextMemberInput[] = [];
    for (const m of members) {
      const refScope = m.refScope ?? c.spaceId;
      if (m.refType === "context") {
        const ok = await store.canReferenceContext(c.tenant, c.spaceId, m.refId);
        if (!ok) {
          throw new HttpError(403, "forbidden", `cannot reference context outside caller scope: ${m.refId}`);
        }
        normalized.push({ ...m, refScope });
      } else {
        if (refScope !== c.spaceId) {
          throw new HttpError(403, "forbidden", "member refScope must belong to caller space");
        }
        normalized.push({ ...m, refScope: c.spaceId });
      }
    }
    return normalized;
  };

  app.get<{ Querystring: { includeShared?: string; threadId?: string; conversationId?: string } }>("/v1/contexts", async (req) => {
    const c = await caller(req);
    const store = requireContextStore();
    const plan = callerPlan(c, {
      ...(req.query.threadId ? { threadId: req.query.threadId } : {}),
      ...(req.query.conversationId ? { conversationId: req.query.conversationId } : {}),
    });
    const includeShared = req.query.includeShared !== "false";
    const departmentNames = await resolveDepartmentNamesBestEffort();
    const contexts = await store.listContexts(c.tenant, {
      scopeId: c.spaceId,
      allowedScopes: plan.allowedScopes,
      targets: plan.targets,
      includeShared,
      ...(departmentNames ? { departmentNames } : {}),
    });
    return { contexts };
  });

  app.get<{ Querystring: { threadId?: string; conversationId?: string; spaceTitle?: string; threadTitle?: string } }>(
    "/v1/contexts/active",
    async (req) => {
      const c = await caller(req);
      const store = requireContextStore();
      const plan = callerPlan(c, {
        ...(req.query.threadId ? { threadId: req.query.threadId } : {}),
        ...(req.query.conversationId ? { conversationId: req.query.conversationId } : {}),
      });
      const departmentNames = await resolveDepartmentNamesBestEffort();
      return store.listActiveContexts(c.tenant, plan, {
        ...(req.query.spaceTitle ? { spaceTitle: req.query.spaceTitle } : {}),
        ...(req.query.threadTitle ? { threadTitle: req.query.threadTitle } : {}),
        ...(departmentNames ? { departmentNames } : {}),
      });
    },
  );

  app.post("/v1/contexts", async (req) => {
    const c = await caller(req);
    if (!canMutateContexts(c)) throw new HttpError(403, "forbidden", "creating contexts requires owner or editor role");
    const store = requireContextStore();
    const b = CreateNamedContextRequest.parse(req.body);
    const members = b.members ? await validateMembersOwnership(store, c, b.members) : [];
    const created = await store.createContext(c.tenant, {
      scopeId: c.spaceId,
      ...(b.threadId ? { threadId: b.threadId } : {}),
      name: b.name,
      ...(b.description !== undefined ? { description: b.description } : {}),
      createdBy: c.user,
      members,
    });
    return { context: created };
  });

  app.get<{ Params: { contextId: string }; Querystring: { threadId?: string; conversationId?: string } }>(
    "/v1/contexts/:contextId",
    async (req) => {
      const c = await caller(req);
      const store = requireContextStore();
      const plan = callerPlan(c, {
        ...(req.query.threadId ? { threadId: req.query.threadId } : {}),
        ...(req.query.conversationId ? { conversationId: req.query.conversationId } : {}),
      });
      const departmentNames = await resolveDepartmentNamesBestEffort();
      const detail = await store.getContext(c.tenant, req.params.contextId, {
        scopeId: c.spaceId,
        allowedScopes: plan.allowedScopes,
        targets: plan.targets,
        ...(departmentNames ? { departmentNames } : {}),
      });
      if (!detail) throw notFound();
      return { context: detail };
    },
  );

  app.patch<{ Params: { contextId: string } }>("/v1/contexts/:contextId", async (req) => {
    const c = await caller(req);
    if (!canMutateContexts(c)) throw new HttpError(403, "forbidden", "updating contexts requires owner or editor role");
    const store = requireContextStore();
    const b = UpdateNamedContextRequest.parse(req.body);
    const updated = await store.updateContext(c.tenant, req.params.contextId, c.spaceId, {
      ...(b.name !== undefined ? { name: b.name } : {}),
      ...(b.description !== undefined ? { description: b.description } : {}),
      ...(b.archive !== undefined ? { archive: b.archive } : {}),
    });
    if (!updated) throw notFound();
    return { context: updated };
  });

  app.post<{ Params: { contextId: string } }>("/v1/contexts/:contextId/members", async (req) => {
    const c = await caller(req);
    if (!canMutateContexts(c)) throw new HttpError(403, "forbidden", "editing context members requires owner or editor role");
    const store = requireContextStore();
    const b = AddContextMembersRequest.parse(req.body);
    const membersInput = await validateMembersOwnership(store, c, b.members);
    const members = await store.addContextMembers(c.tenant, req.params.contextId, c.spaceId, c.user, membersInput);
    if (!members) throw notFound();
    return { contextId: req.params.contextId, members };
  });

  app.delete<{ Params: { contextId: string } }>("/v1/contexts/:contextId/members", async (req) => {
    const c = await caller(req);
    if (!canMutateContexts(c)) throw new HttpError(403, "forbidden", "editing context members requires owner or editor role");
    const store = requireContextStore();
    const b = RemoveContextMemberRequest.parse(req.body);
    const members = await store.removeContextMember(c.tenant, req.params.contextId, c.spaceId, b);
    if (!members) throw notFound();
    return { contextId: req.params.contextId, members };
  });

  app.post<{ Params: { contextId: string } }>("/v1/contexts/:contextId/shares", async (req) => {
    const c = await caller(req);
    if (!canMutateContexts(c)) throw new HttpError(403, "forbidden", "sharing contexts requires owner or editor role");
    const store = requireContextStore();
    const b = ShareContextRequest.parse(req.body);
    const share = await store.shareContext(c.tenant, req.params.contextId, c.spaceId, c.user, b);
    if (!share) throw notFound();
    return { share };
  });

  app.delete<{ Params: { contextId: string; shareId: string } }>("/v1/contexts/:contextId/shares/:shareId", async (req) => {
    const c = await caller(req);
    if (!canMutateContexts(c)) throw new HttpError(403, "forbidden", "revoking context shares requires owner or editor role");
    const store = requireContextStore();
    const revoked = await store.revokeContextShare(c.tenant, req.params.contextId, req.params.shareId, c.spaceId);
    if (!revoked) throw notFound();
    return { contextId: req.params.contextId, shareId: req.params.shareId, revoked: true as const };
  });

  // --- Stage 4: Tabular File Preview/Download, PG Datasets & DB Semantic Catalog ---------------

  const authorizeContextFile = async (
    c: Caller,
    b: { path: string; sourceScope?: string; versionId?: string; threadId?: string; conversationId?: string },
  ): Promise<{
    path: string;
    targetScope: string;
    effectiveVersionId?: string;
    row?: FileRow;
    containsSharedContext: boolean;
    curationMeta?: { verified: boolean; sensitivity: ContextSensitivity; expiresAt?: string };
  }> => {
    const path = SpacePath.parse(b.path);
    if (path.startsWith(".derived/")) throw new HttpError(400, "invalid_request", "cannot access .derived/ path");

    const targetScope = b.sourceScope ?? c.spaceId;
    let effectiveVersionId = b.versionId;
    let shareId: string | undefined;

    if (targetScope !== c.spaceId) {
      const plan = callerPlan(c, {
        ...(b.threadId ? { threadId: b.threadId } : {}),
        ...(b.conversationId ? { conversationId: b.conversationId } : {}),
      });
      if (!plan.allowedScopes.includes(targetScope)) {
        if (!opts.context) throw new HttpError(403, "forbidden", "shared context access requires context store");
        const grant = await opts.context.hasContextShareForSource(c.tenant, plan, targetScope, path, b.versionId);
        if (!grant.allowed) {
          throw new HttpError(403, "forbidden", "shared context access denied");
        }
        if (grant.pinnedVersion) effectiveVersionId = grant.pinnedVersion;
        shareId = grant.shareId;
      }
    }

    const curationMeta = await lookupSourceCurationMeta(c.tenant, targetScope, path);
    if (c.excludeConfidential && curationMeta?.sensitivity === "confidential") {
      throw new HttpError(403, "forbidden", "confidential context is blocked when external tools are enabled");
    }

    const row = await db.as(c.tenant, targetScope, async (q) => {
      if (targetScope === c.spaceId) {
        const allowed = (await canRead(q, c, path)) || (c.role === "agent" && isIndexableFilePath(path));
        return allowed ? currentFile(q, path) : undefined;
      }
      return currentFile(q, path);
    });

    return {
      path,
      targetScope,
      ...(effectiveVersionId ? { effectiveVersionId } : {}),
      ...(row ? { row } : {}),
      containsSharedContext: isSharedOrOrgScope(targetScope) || targetScope !== c.spaceId || Boolean(shareId),
      ...(curationMeta ? { curationMeta } : {}),
    };
  };

  app.post("/v1/context/table", async (req): Promise<ContextTablePreviewResponse> => {
    const c = await caller(req);
    const b = ContextTablePreviewRequest.parse(req.body);
    if (!isTabularPath(b.path)) {
      throw new HttpError(400, "invalid_request", "path must be a tabular file (.xlsx, .csv, or .tsv)");
    }
    const authz = await authorizeContextFile(c, b);
    const curationFields = authz.curationMeta
      ? {
          ...(authz.curationMeta.verified ? { verified: true } : {}),
          sensitivity: authz.curationMeta.sensitivity,
          ...(authz.curationMeta.expiresAt ? { expiresAt: authz.curationMeta.expiresAt } : {}),
        }
      : {};
    const objectVersion =
      authz.effectiveVersionId && authz.effectiveVersionId !== "null"
        ? authz.effectiveVersionId
        : authz.row && authz.row.version_id !== "null"
          ? authz.row.version_id
          : undefined;

    if (authz.row || objectVersion) {
      try {
        const bytes = await objects.get(objects.key(c.tenant, authz.targetScope, authz.path), objectVersion);
        const preview = await buildTablePreview(authz.path, bytes, { maxRowsPerSheet: MAX_TABULAR_PREVIEW_ROWS });
        return { ...preview, ...curationFields };
      } catch (err) {
        if (err instanceof TabularParseError) {
          throw new HttpError(err.code === "too_large" ? 413 : 422, err.code, err.message);
        }
        // Snapshot binary may have been pruned; fall back to cached `.derived/{path}.schema.json` sample rows
      }
    }

    const schemaKey = objects.key(c.tenant, authz.targetScope, `.derived/${authz.path}.schema.json`);
    const schemaHead = await objects.head(schemaKey).catch(() => undefined);
    if (schemaHead) {
      try {
        const raw = await objects.get(schemaKey, schemaHead.versionId === "null" ? undefined : schemaHead.versionId);
        const parsed = ContextTableSchemaDocument.safeParse(JSON.parse(Buffer.from(raw).toString("utf8")));
        if (parsed.success) {
          return {
            path: authz.path,
            format: parsed.data.format,
            sheets: parsed.data.sheets.map((s) => ({
              name: s.name,
              columns: s.columns.map((col) => col.name),
              rows: s.sampleRows,
              totalRows: s.rowCount,
              truncated: s.rowCount > s.sampleRows.length,
            })),
            ...curationFields,
          };
        }
      } catch {
        // Fall through to 404
      }
    }
    throw notFound();
  });

  app.post("/v1/context/file-download-url", async (req) => {
    const c = await caller(req);
    const b = ContextTablePreviewRequest.parse(req.body);
    const authz = await authorizeContextFile(c, b);
    if (!authz.row && !authz.effectiveVersionId) throw notFound();
    const objectVersion =
      authz.effectiveVersionId && authz.effectiveVersionId !== "null"
        ? authz.effectiveVersionId
        : authz.row && authz.row.version_id !== "null"
          ? authz.row.version_id
          : undefined;
    const ttl = opts.downloadTtlSec ?? 300;
    const url = await objects.downloadUrl(objects.key(c.tenant, authz.targetScope, authz.path), ttl, objectVersion);
    return {
      url,
      path: authz.path,
      scope: authz.targetScope,
      ...(objectVersion ? { versionId: objectVersion } : {}),
      containsSharedContext: authz.containsSharedContext,
      expiresAt: new Date(now().getTime() + ttl * 1000).toISOString(),
    };
  });

  app.post("/v1/context/db-catalog/query", async (req) => {
    const c = await caller(req);
    const store = requireContextStore();
    const b = DbCatalogQueryBody.parse(req.body ?? {});
    const plan = callerPlan(c, {
      ...(b.threadId ? { threadId: b.threadId } : {}),
      ...(b.conversationId ? { conversationId: b.conversationId } : {}),
    });
    const allowedConnections = await effectiveAllowedConnections(req, c, b.allowedConnections);
    const res = await store.searchDbCatalog(c.tenant, {
      plan,
      allowedConnections,
      ...(b.connectionId ? { connectionId: b.connectionId } : {}),
      ...(b.query !== undefined ? { query: b.query } : {}),
      limit: b.limit,
    });
    return {
      sourceType: "db" as const,
      engine: "db_catalog" as const,
      columns: [],
      rows: [],
      totalMatched: res.matches.length,
      truncated: false,
      dbMatches: res.matches,
      containsSharedContext: res.containsSharedContext,
      untrusted: true as const,
    };
  });

  app.get<{ Querystring: { limit?: string; threadId?: string; conversationId?: string } }>("/v1/context/datasets", async (req) => {
    const c = await caller(req);
    const store = requireContextStore();
    const plan = callerPlan(c, {
      ...(req.query.threadId ? { threadId: req.query.threadId } : {}),
      ...(req.query.conversationId ? { conversationId: req.query.conversationId } : {}),
    });
    const rawLimit = req.query.limit ? Number(req.query.limit) : 50;
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(Math.trunc(rawLimit), 200)) : 50;
    const datasets = await store.listDatasets(c.tenant, plan, limit);
    return { datasets };
  });

  app.post("/v1/context/datasets", async (req) => {
    const c = await caller(req);
    if (!canMutateContexts(c)) throw new HttpError(403, "forbidden", "creating datasets requires owner or editor role");
    const store = requireContextStore();
    const b = CreateDatasetRequest.parse(req.body);
    const dataset = await store.createDataset(c.tenant, {
      scope: c.spaceId,
      name: b.name,
      ...(b.description !== undefined ? { description: b.description } : {}),
      columns: b.columns,
      ...(b.rows ? { rows: b.rows } : {}),
      createdBy: c.user,
    });
    return { dataset };
  });

  app.get<{ Params: { datasetId: string }; Querystring: { includeRows?: string; rowLimit?: string; threadId?: string; conversationId?: string } }>(
    "/v1/context/datasets/:datasetId",
    async (req) => {
      const c = await caller(req);
      const store = requireContextStore();
      const plan = callerPlan(c, {
        ...(req.query.threadId ? { threadId: req.query.threadId } : {}),
        ...(req.query.conversationId ? { conversationId: req.query.conversationId } : {}),
      });
      const includeRows = req.query.includeRows !== "false";
      const rawRowLimit = req.query.rowLimit ? Number(req.query.rowLimit) : 1000;
      const rowLimit = Number.isFinite(rawRowLimit) ? Math.max(1, Math.min(Math.trunc(rawRowLimit), 100_000)) : 1000;
      const found = await store.getDataset(c.tenant, req.params.datasetId, plan, { includeRows, rowLimit });
      if (!found) {
        if (c.excludeConfidential) {
          for (const sc of plan.allowedScopes) {
            const meta = await lookupSourceCurationMeta(c.tenant, sc, `dataset:${req.params.datasetId}`);
            if (meta?.sensitivity === "confidential") {
              throw new HttpError(403, "forbidden", "confidential context is blocked when external tools are enabled");
            }
          }
        }
        throw notFound();
      }
      return { dataset: found.dataset, readOnly: found.readOnly };
    },
  );

  app.put<{ Params: { datasetId: string } }>("/v1/context/datasets/:datasetId", async (req) => {
    const c = await caller(req);
    if (!canMutateContexts(c)) throw new HttpError(403, "forbidden", "updating datasets requires owner or editor role");
    const store = requireContextStore();
    const b = UpsertDatasetRowsRequest.parse(req.body);
    const updated = await store.upsertDatasetRows(c.tenant, req.params.datasetId, c.spaceId, {
      ...(b.columns ? { columns: b.columns } : {}),
      rows: b.rows,
      mode: b.mode,
    });
    if (!updated) throw notFound();
    return { dataset: updated };
  });

  app.delete<{ Params: { datasetId: string } }>("/v1/context/datasets/:datasetId", async (req) => {
    const c = await caller(req);
    if (!canMutateContexts(c)) throw new HttpError(403, "forbidden", "deleting datasets requires owner or editor role");
    const store = requireContextStore();
    const deleted = await store.deleteDataset(c.tenant, req.params.datasetId, c.spaceId);
    if (!deleted) throw notFound();
    return { datasetId: req.params.datasetId, deleted: true as const };
  });

  app.post<{ Params: { datasetId: string } }>("/v1/context/datasets/:datasetId/query", async (req) => {
    const c = await caller(req);
    const store = requireContextStore();
    const b = DatasetQueryBody.parse(req.body ?? {});
    const plan = callerPlan(c, {
      ...(b.threadId ? { threadId: b.threadId } : {}),
      ...(b.conversationId ? { conversationId: b.conversationId } : {}),
    });
    try {
      const result = await store.queryDataset(c.tenant, {
        plan,
        datasetId: req.params.datasetId,
        ...(b.sql ? { sql: b.sql } : {}),
        ...(b.select ? { select: b.select } : {}),
        ...(b.filters ? { filters: b.filters } : {}),
        ...(b.groupBy ? { groupBy: b.groupBy } : {}),
        ...(b.aggregates ? { aggregates: b.aggregates } : {}),
        ...(b.orderBy ? { orderBy: b.orderBy } : {}),
        limit: b.limit,
        offset: b.offset,
      });
      if (!result) {
        if (c.excludeConfidential) {
          for (const sc of plan.allowedScopes) {
            const meta = await lookupSourceCurationMeta(c.tenant, sc, `dataset:${req.params.datasetId}`);
            if (meta?.sensitivity === "confidential") {
              throw new HttpError(403, "forbidden", "confidential context is blocked when external tools are enabled");
            }
          }
        }
        throw notFound();
      }
      return result;
    } catch (err) {
      if (err instanceof TabularQueryError) {
        const status =
          err.code === "forbidden" ? 403 : err.code === "not_found" ? 404 : err.code === "timeout" ? 504 : 400;
        throw new HttpError(status, err.code, err.message);
      }
      throw err;
    }
  });

  // --- Stage 5: Metadata-Only Governance API for Cortex Admin Console (`technical(req)`) -------

  app.get<{
    Params: { tenant: string };
    Querystring: {
      level?: string;
      scopeId?: string;
      verified?: string;
      includeArchived?: string;
      expiringBefore?: string;
    };
  }>("/v1/internal/contexts/:tenant", async (req) => {
    technical(req);
    const store = requireContextStore();
    const level = req.query.level ? ContextLevel.parse(req.query.level) : undefined;
    const verified =
      req.query.verified === "true" ? true : req.query.verified === "false" ? false : undefined;
    const includeArchived = req.query.includeArchived === "true";
    const departmentNames = await resolveDepartmentNamesBestEffort();
    const contexts = await store.listTenantContexts(req.params.tenant, {
      ...(level ? { level } : {}),
      ...(req.query.scopeId ? { scopeId: req.query.scopeId } : {}),
      ...(verified !== undefined ? { verified } : {}),
      includeArchived,
      ...(req.query.expiringBefore ? { expiringBefore: req.query.expiringBefore } : {}),
      ...(departmentNames ? { departmentNames } : {}),
    });
    return { contexts: contexts.map((ctx) => NamedContextSummary.parse(ctx)) };
  });

  app.post<{ Params: { tenant: string } }>("/v1/internal/contexts/:tenant", async (req) => {
    technical(req);
    const store = requireContextStore();
    const b = InternalCreateOrgContextRequest.parse(req.body);
    if (b.level === "department" && !b.departmentId) {
      throw new HttpError(400, "invalid_request", "departmentId is required for department-level context");
    }
    const departmentNames = await resolveDepartmentNamesBestEffort();
    const created = await store.createOrgContext(req.params.tenant, b, departmentNames);
    return { context: NamedContextDetail.parse(created) };
  });

  app.get<{ Params: { tenant: string; contextId: string } }>(
    "/v1/internal/contexts/:tenant/:contextId",
    async (req) => {
      technical(req);
      const store = requireContextStore();
      const departmentNames = await resolveDepartmentNamesBestEffort();
      const detail = await store.getTenantContextAdmin(req.params.tenant, req.params.contextId, departmentNames);
      if (!detail) throw notFound();
      return { context: NamedContextDetail.parse(detail) };
    },
  );

  app.patch<{ Params: { tenant: string; contextId: string } }>(
    "/v1/internal/contexts/:tenant/:contextId",
    async (req) => {
      technical(req);
      const store = requireContextStore();
      const b = InternalCurateContextRequest.parse(req.body);
      const departmentNames = await resolveDepartmentNamesBestEffort();
      const updated = await store.curateContext(req.params.tenant, req.params.contextId, b, departmentNames);
      if (!updated) throw notFound();
      return { context: NamedContextSummary.parse(updated) };
    },
  );

  app.post<{ Params: { tenant: string; contextId: string } }>(
    "/v1/internal/contexts/:tenant/:contextId/promote",
    async (req) => {
      technical(req);
      const store = requireContextStore();
      const b = InternalPromoteContextRequest.parse(req.body);
      const departmentNames = await resolveDepartmentNamesBestEffort();
      const detail = await store.promoteToOrgContext(req.params.tenant, req.params.contextId, b, departmentNames);
      if (!detail) throw notFound();
      return { context: NamedContextDetail.parse(detail) };
    },
  );

  app.delete<{ Params: { tenant: string; contextId: string; shareId: string } }>(
    "/v1/internal/contexts/:tenant/:contextId/shares/:shareId",
    async (req) => {
      technical(req);
      const store = requireContextStore();
      const revoked = await store.revokeContextShareAdmin(
        req.params.tenant,
        req.params.contextId,
        req.params.shareId,
      );
      if (!revoked) throw notFound();
      return { contextId: req.params.contextId, shareId: req.params.shareId, revoked: true as const };
    },
  );

  app.get<{
    Params: { tenant: string };
    Querystring: {
      scope?: string;
      verified?: string;
      sensitivity?: string;
      expiringBefore?: string;
      status?: string;
      limit?: string;
    };
  }>("/v1/internal/context-sources/:tenant", async (req) => {
    technical(req);
    const store = requireContextStore();
    const verified =
      req.query.verified === "true" ? true : req.query.verified === "false" ? false : undefined;
    const sensitivity = req.query.sensitivity ? ContextSensitivity.parse(req.query.sensitivity) : undefined;
    const status = req.query.status
      ? z.union([IndexStatus, z.literal("deleted")]).parse(req.query.status)
      : undefined;
    const rawLimit = req.query.limit ? Number(req.query.limit) : undefined;
    const limit = rawLimit !== undefined && Number.isFinite(rawLimit) ? Math.trunc(rawLimit) : undefined;
    const sources = await store.listTenantSources(req.params.tenant, {
      ...(req.query.scope ? { scope: req.query.scope } : {}),
      ...(verified !== undefined ? { verified } : {}),
      ...(sensitivity ? { sensitivity } : {}),
      ...(req.query.expiringBefore ? { expiringBefore: req.query.expiringBefore } : {}),
      ...(status ? { status } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    return InternalContextSourcesResponse.parse({ sources });
  });

  app.patch<{ Params: { tenant: string } }>("/v1/internal/context-sources/:tenant", async (req) => {
    technical(req);
    const store = requireContextStore();
    const b = InternalCurateSourceRequest.parse(req.body);
    const updated = await store.curateSource(req.params.tenant, b);
    if (!updated) throw notFound();
    return { source: InternalContextSourceSummary.parse(updated) };
  });

  return Object.assign(app, { drainSearchIndex });
}

function grantOut(g: { id: string; run_id: string; resource: string; permission: string; expires_at: Date; revoked_at: Date | null }) {
  return { id: g.id, runId: g.run_id, resource: g.resource, permission: "read" as const, expiresAt: g.expires_at.toISOString(), revokedAt: g.revoked_at?.toISOString() ?? null };
}

/** Deletes files from `inbox/` older than the role retention period ("Space Quotas" spec). */
export async function purgeExpiredInbox(
  db: SpaceDb,
  objects: ObjectStore,
  tenant: string,
  owner: string,
  now = new Date(),
  search?: WorkspaceSearchStore,
  context?: ContextStore,
): Promise<string[]> {
  const scope = toSpaceId(owner);
  const removed = await db.as(tenant, owner, async (q) => {
    const s = (await q.query<{ inbox_retention_days: number }>("SELECT inbox_retention_days FROM spaces")).rows[0];
    if (!s) return [];
    const cutoff = new Date(now.getTime() - s.inbox_retention_days * 86_400_000);
    const r = await q.query<{ path: string; media_type: string | null }>(
      "UPDATE files SET deleted_at = $1 WHERE path LIKE 'inbox/%' AND current AND deleted_at IS NULL AND created_at < $2 RETURNING path, media_type",
      [now, cutoff],
    );
    const rows = r.rows;
    for (const item of rows) {
      if (!item.path.startsWith(".derived/")) {
        await insertSpaceOutbox(q, {
          event: "file.deleted",
          id: randomUUID(),
          tenant,
          scope,
          at: now.toISOString(),
          sourceKind: sourceKindForSpaceFile(item.path, item.media_type),
          sourceId: item.path,
        });
      }
    }
    return rows.map((x) => x.path);
  });
  for (const p of removed) {
    await objects.remove(objects.key(tenant, owner, p));
    if (search && !p.startsWith(".derived/")) {
      await indexBestEffort(() => search.deleteDocument(tenant, scope, "file", p));
    }
    if (context && !p.startsWith(".derived/")) {
      await indexBestEffort(async () => {
        await context.deleteSource(tenant, scope, "file", p);
        await context.deleteSource(tenant, scope, "image", p);
        await context.deleteSource(tenant, scope, "table", p);
      });
    }
  }
  return removed;
}

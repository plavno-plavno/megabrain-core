/**
 * Dual-topology Context & Vector storage (`space-context-stage-1`, concept §5 & §7).
 *
 * - Default Single-DB mode: `writeUrl = MB_SPACE_DB` (isolated schema `mb_context` + dedicated bounded pool).
 * - Optional Split-DB mode: `writeUrl = MB_CONTEXT_DB`, optional `readUrl = MB_CONTEXT_DB_READ_URL`.
 * - Dynamic `halfvec` (64..4000 dim) with blue/green partial HNSW index per `embed_generation` + `hnsw.iterative_scan`.
 * - Zero cross-schema foreign keys; graceful degradation to lexical / `WorkspaceSearchStore`.
 */
import pg from "pg";
import type {
  ActiveContextChip,
  ActiveContextsResponse,
  ContextAnchor,
  ContextDatasetColumn,
  ContextDatasetRecord,
  ContextDatasetSummary,
  ContextLevel,
  ContextListItem,
  ContextMember,
  ContextMemberInput,
  ContextMemberRefType,
  ContextModality,
  ContextQueryResponse,
  ContextSearchHit,
  ContextSearchResponse,
  ContextSensitivity,
  ContextShareMode,
  ContextShareRecord,
  ContextSnapshotMember,
  ContextSourceKind,
  DbCatalogColumn,
  DbCatalogEntry,
  DbCatalogForeignKey,
  DbCatalogQueryMatch,
  IndexStatus,
  InternalContextSourceSummary,
  InternalCreateOrgContextRequest,
  InternalCurateContextRequest,
  InternalCurateSourceRequest,
  InternalPromoteContextRequest,
  NamedContextDetail,
  NamedContextSummary,
  ShareContextRequest,
  SharedViaInfo,
  TabularAggregate,
  TabularFilter,
  TabularOrderBy,
  TabularRow,
} from "@megabrain/contracts";
import type { WorkspaceSearchStore } from "@megabrain/stream";
import {
  buildCallerShareTargets,
  chunkMatchesGrant,
  connectionIdFromSourceId,
  isShareActive,
  levelForScope,
  MAX_CONTEXT_NESTING_DEPTH,
  newContextShareId,
  newContextSnapshotId,
  newDatasetId,
  newDatasetVersionId,
  newNamedContextId,
  normalizeConnectionId,
  rawSpaceIdFromScope,
  SHARED_CONTEXT_WEIGHT,
  sourceMatchesGrant,
  type ResolvedSourceGrant,
  type ShareTargetPair,
} from "./named-context-helpers.js";
import { runInProcessTabularQuery } from "./tabular-query.js";

export {
  buildCallerShareTargets,
  chunkMatchesGrant,
  connectionIdFromSourceId,
  extractAllowedConnectionsFromTools,
  isShareActive,
  MAX_CONTEXT_NESTING_DEPTH,
  newDatasetId,
  newDatasetVersionId,
  normalizeConnectionId,
  SHARED_CONTEXT_WEIGHT,
  type ResolvedSourceGrant,
  type ShareTargetPair,
} from "./named-context-helpers.js";

export type ContextIndexProfile = "hnsw" | "diskann";

export interface ContextDbOptions {
  readonly writeUrl?: string;
  readonly readUrl?: string;
  /** Optional pre-constructed pools (primarily for unit tests). */
  readonly writePool?: pg.Pool;
  readonly readPool?: pg.Pool;
  readonly poolMax?: number;
  readonly searchTimeoutMs?: number;
  readonly writeTimeoutMs?: number;
  readonly indexProfile?: ContextIndexProfile;
  readonly onWarning?: (message: string) => void;
}

export interface EffectiveContextPlan {
  readonly tenant: string;
  readonly userId: string;
  readonly allowedScopes: readonly string[];
  readonly primaryScope: string;
  readonly threadId?: string;
  readonly conversationId?: string;
  readonly isSharedSpace: boolean;
  readonly targets: readonly ShareTargetPair[];
  readonly contextIds?: readonly string[];
  /** True when `TenantContextPolicy.blockConfidentialWithExternalTools` applies and the run has external tools. */
  readonly excludeConfidential?: boolean;
}

/**
 * Computes the server-authoritative scope cascade from verified JWT claims.
 * Security invariant: inside a shared Space (`shared:*`), `personal:*` and `target_type = 'user'` are STRICTLY excluded.
 */
export function buildEffectiveContextPlan(input: {
  readonly tenant: string;
  readonly userId: string;
  readonly spaceId?: string;
  readonly threadId?: string;
  readonly conversationId?: string;
  readonly deptAncestors?: readonly number[];
  readonly contextIds?: readonly string[];
  readonly excludeConfidential?: boolean;
}): EffectiveContextPlan {
  const deptScopes = (input.deptAncestors ?? [])
    .filter((id) => Number.isInteger(id) && id > 0)
    .map((id) => `dept:${id}`);
  const companyScope = `company:${input.tenant}`;
  const contextIds = input.contextIds?.length ? Array.from(new Set(input.contextIds)) : undefined;
  const excludeConfidential = Boolean(input.excludeConfidential);

  const rawSpace = input.spaceId?.trim();
  const isSharedSpace = Boolean(rawSpace && !rawSpace.startsWith("personal:"));
  if (isSharedSpace && rawSpace) {
    const sharedScope =
      rawSpace.startsWith("shared:") || rawSpace.startsWith("dept:") || rawSpace.startsWith("company:")
        ? rawSpace
        : `shared:${rawSpace}`;
    return {
      tenant: input.tenant,
      userId: input.userId,
      allowedScopes: Array.from(new Set([sharedScope, ...deptScopes, companyScope])),
      primaryScope: sharedScope,
      ...(input.threadId ? { threadId: input.threadId } : {}),
      isSharedSpace: true,
      targets: buildCallerShareTargets({
        userId: input.userId,
        primaryScope: sharedScope,
        isSharedSpace: true,
        ...(input.threadId ? { threadId: input.threadId } : {}),
        ...(input.deptAncestors ? { deptAncestors: input.deptAncestors } : {}),
      }),
      ...(contextIds ? { contextIds } : {}),
      ...(excludeConfidential ? { excludeConfidential: true } : {}),
    };
  }

  const personalScope = rawSpace?.startsWith("personal:")
    ? rawSpace
    : input.userId.startsWith("personal:")
      ? input.userId
      : `personal:${input.userId}`;
  return {
    tenant: input.tenant,
    userId: input.userId,
    allowedScopes: Array.from(new Set([personalScope, ...deptScopes, companyScope])),
    primaryScope: personalScope,
    ...(input.threadId ? { threadId: input.threadId } : {}),
    ...(input.conversationId ? { conversationId: input.conversationId } : {}),
    isSharedSpace: false,
    targets: buildCallerShareTargets({
      userId: input.userId,
      primaryScope: personalScope,
      isSharedSpace: false,
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      ...(input.deptAncestors ? { deptAncestors: input.deptAncestors } : {}),
    }),
    ...(contextIds ? { contextIds } : {}),
    ...(excludeConfidential ? { excludeConfidential: true } : {}),
  };
}

export function isSharedOrOrgScope(scope: string): boolean {
  return scope.startsWith("shared:") || scope.startsWith("dept:") || scope.startsWith("company:");
}

export function isOrgScope(scope: string): boolean {
  return scope.startsWith("dept:") || scope.startsWith("company:");
}

export function levelFromScope(scope: string): ContextLevel {
  if (scope.startsWith("company:")) return "company";
  if (scope.startsWith("dept:")) return "department";
  if (scope.startsWith("shared:")) return "space";
  return "personal";
}

export function departmentIdFromScope(scope: string): number | undefined {
  if (!scope.startsWith("dept:")) return undefined;
  const n = Number(scope.slice("dept:".length));
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

export function isExpiredTimestamp(expiresAt: string | null | undefined, nowMs = Date.now()): boolean {
  if (!expiresAt) return false;
  const parsed = Date.parse(expiresAt);
  return Number.isFinite(parsed) && parsed <= nowMs;
}

export function computeCurationAdjustment(
  verified: boolean,
  expiresAt: string | null | undefined,
  nowMs = Date.now(),
): { bonus: number; expired: boolean } {
  const expired = isExpiredTimestamp(expiresAt, nowMs);
  if (expired) return { bonus: -0.3, expired: true };
  return { bonus: verified ? 0.2 : 0, expired: false };
}

export function scopeLevelWeight(scope: string, originThreadId: string | null | undefined, currentThreadId?: string): number {
  if (currentThreadId && originThreadId && originThreadId === currentThreadId) return 1.25;
  if (scope.startsWith("shared:")) return 1.1;
  if (scope.startsWith("personal:")) return 1.1;
  if (scope.startsWith("dept:")) return 1.05;
  if (scope.startsWith("company:")) return 1.0;
  return 1.0;
}

export function formatHalfvecLiteral(vec: readonly number[]): string {
  for (let i = 0; i < vec.length; i += 1) {
    if (!Number.isFinite(vec[i])) throw new Error(`non-finite embedding value at index ${i}`);
  }
  return `[${vec.join(",")}]`;
}

function buildPrefixTsQuery(norm: string): string | null {
  const words: string[] = [];
  for (const m of norm.matchAll(/[\p{L}\p{N}]+/gu)) {
    const w = m[0].toLowerCase();
    if (w.length >= 2 || norm.length <= 2) {
      words.push(`${w}:*`);
      if (words.length >= 8) break;
    }
  }
  return words.length > 0 ? words.join(" & ") : null;
}

export interface ContextIndexState {
  readonly tenant: string;
  readonly activeGeneration: number;
  readonly activeDims: number | null;
  readonly activeModel: string | null;
  readonly buildingGeneration: number | null;
}

export interface IndexedSourceRecord {
  readonly tenant: string;
  readonly scope: string;
  readonly originThreadId?: string | null;
  readonly sourceKind: ContextSourceKind;
  readonly sourceId: string;
  readonly versionId: string;
  readonly sha256?: string | null;
  readonly title: string;
  readonly mediaType?: string | null;
  readonly status: IndexStatus | "deleted";
  readonly errorMessage?: string | null;
  readonly chunkCount: number;
  readonly verified: boolean;
  readonly sensitivity: ContextSensitivity;
  readonly expiresAt?: string | null;
  readonly embedModel?: string | null;
  readonly embedGeneration: number;
  readonly updatedAt: string;
}

export interface ContextChunkWrite {
  readonly chunkIndex: number;
  readonly parentId: string;
  readonly modality: ContextModality;
  readonly title: string;
  readonly sectionPath: string;
  readonly body: string;
  readonly anchor: ContextAnchor;
  readonly embedding?: readonly number[] | null;
}

export interface ReplaceSourceChunksInput {
  readonly tenant: string;
  readonly scope: string;
  readonly originThreadId?: string | null;
  readonly sourceKind: ContextSourceKind;
  readonly sourceId: string;
  readonly versionId: string;
  readonly sha256?: string | null;
  readonly title: string;
  readonly mediaType?: string | null;
  readonly verified?: boolean;
  readonly sensitivity?: ContextSensitivity;
  readonly expiresAt?: string | null;
  readonly embedModel: string;
  readonly embedDims: number;
  readonly embedGeneration: number;
  readonly chunks: readonly ContextChunkWrite[];
  /** When false (blue/green background build), keeps active generation's chunks untouched. */
  readonly replaceOtherGenerations?: boolean;
}

export interface UpsertSourceStatusInput {
  readonly tenant: string;
  readonly scope: string;
  readonly originThreadId?: string | null;
  readonly sourceKind: ContextSourceKind;
  readonly sourceId: string;
  readonly versionId: string;
  readonly sha256?: string | null;
  readonly title?: string;
  readonly mediaType?: string | null;
  readonly status: IndexStatus | "deleted";
  readonly errorMessage?: string | null;
  readonly chunkCount?: number;
  readonly verified?: boolean;
  readonly sensitivity?: ContextSensitivity;
  readonly expiresAt?: string | null;
  readonly embedModel?: string | null;
  readonly embedGeneration?: number;
}

export interface RerankCandidate {
  readonly index: number;
  readonly text: string;
  readonly title: string;
  readonly sectionPath: string;
}

export type RerankFn = (
  query: string,
  candidates: readonly RerankCandidate[],
  topN: number,
) => Promise<readonly { readonly index: number; readonly score: number }[] | null>;

export interface ContextStoreSearchInput {
  readonly plan: EffectiveContextPlan;
  readonly query: string;
  readonly queryEmbedding?: readonly number[] | null;
  readonly modalities?: readonly ContextModality[];
  /** Verified `mcp:<id>` connections allowed for this run; strictly gates `source_kind = 'connection'` chunks. */
  readonly allowedConnections?: readonly string[];
  readonly limit: number;
  readonly runId?: string;
  readonly turnSeq?: number;
  readonly mode: "ambient" | "tool";
  /** Optional Stage 5 reranker over top-25 RRF candidates; returns null on disabled/error/timeout. */
  readonly rerank?: RerankFn;
  /** Optional department ID -> human-readable name lookup for org-level search hits. */
  readonly departmentNames?: ReadonlyMap<number, string>;
}

export interface StoredChunkRow {
  readonly id: number;
  readonly scope: string;
  readonly originThreadId: string | null;
  readonly sourceKind: ContextSourceKind;
  readonly sourceId: string;
  readonly versionId: string;
  readonly chunkIndex: number;
  readonly parentId: string;
  readonly modality: ContextModality;
  readonly title: string;
  readonly sectionPath: string;
  readonly body: string;
  readonly anchor: ContextAnchor;
  readonly verified: boolean;
  readonly sensitivity: ContextSensitivity;
  readonly expiresAt?: string | null;
}

export interface CreateContextStoreInput {
  readonly scopeId: string;
  readonly level?: ContextLevel;
  readonly threadId?: string;
  readonly name: string;
  readonly description?: string;
  readonly verified?: boolean;
  readonly sensitivity?: ContextSensitivity;
  readonly expiresAt?: string | null;
  readonly isDefault?: boolean;
  readonly rules?: Record<string, unknown>;
  readonly createdBy: string;
  readonly members?: readonly ContextMemberInput[];
}

export interface CreateDatasetStoreInput {
  readonly scope: string;
  readonly name: string;
  readonly description?: string;
  readonly columns: readonly ContextDatasetColumn[];
  readonly rows?: readonly TabularRow[];
  readonly createdBy: string;
}

export interface UpsertDatasetRowsStoreInput {
  readonly columns?: readonly ContextDatasetColumn[];
  readonly rows: readonly TabularRow[];
  readonly mode: "replace" | "append";
}

export interface QueryDatasetStoreInput {
  readonly plan: EffectiveContextPlan;
  readonly datasetId: string;
  readonly sql?: string;
  readonly select?: readonly string[];
  readonly filters?: readonly TabularFilter[];
  readonly groupBy?: readonly string[];
  readonly aggregates?: readonly TabularAggregate[];
  readonly orderBy?: readonly TabularOrderBy[];
  readonly limit?: number;
  readonly offset?: number;
}

export interface UpsertDbCatalogEntryInput {
  readonly connectionId: string;
  readonly scope: string;
  readonly engine: string;
  readonly title: string;
  readonly schemaName: string;
  readonly tableName: string;
  readonly columns: readonly DbCatalogColumn[];
  readonly foreignKeys?: readonly DbCatalogForeignKey[];
  readonly description?: string;
  readonly sampleQueries?: readonly string[];
  readonly allowedTools?: readonly string[];
}

export interface SearchDbCatalogInput {
  readonly plan: EffectiveContextPlan;
  readonly allowedConnections: readonly string[];
  readonly connectionId?: string;
  readonly query?: string;
  readonly limit?: number;
}

export interface ContextSourceCursor {
  readonly scope: string;
  readonly sourceKind: ContextSourceKind;
  readonly sourceId: string;
}

export interface ContextStore {
  getIndexState(tenant: string): Promise<ContextIndexState>;
  setBuildingGeneration(tenant: string, generation: number | null): Promise<void>;
  ensureGenerationIndex(generation: number, dims: number): Promise<void>;
  activateGeneration(tenant: string, next: { generation: number; dims: number; model: string }): Promise<{ previousGeneration: number }>;
  upsertSourceStatus(input: UpsertSourceStatusInput): Promise<void>;
  getSourceStatus(tenant: string, scope: string, sourceKind: ContextSourceKind, sourceId: string): Promise<IndexedSourceRecord | null>;
  listSources(tenant: string, allowedScopes: readonly string[], limit?: number, plan?: EffectiveContextPlan): Promise<ContextListItem[]>;
  listReadySourcesForReindex(tenant: string, limit?: number, offset?: number): Promise<IndexedSourceRecord[]>;
  listReadySourcesCursor(
    tenant: string,
    afterCursor: ContextSourceCursor | null,
    limit?: number,
  ): Promise<{ readonly items: IndexedSourceRecord[]; readonly nextCursor: ContextSourceCursor | null }>;
  replaceSourceChunks(input: ReplaceSourceChunksInput): Promise<{ chunkCount: number }>;
  deleteSource(tenant: string, scope: string, sourceKind: ContextSourceKind, sourceId: string): Promise<void>;
  search(input: ContextStoreSearchInput): Promise<ContextSearchResponse>;
  readSourceChunks(
    tenant: string,
    allowedScopes: readonly string[],
    sourceId: string,
    opts?: {
      scope?: string;
      versionId?: string;
      plan?: EffectiveContextPlan;
      anchor?: ContextAnchor;
      expandSiblings?: boolean;
      limit?: number;
    },
  ): Promise<StoredChunkRow[]>;
  // Stage 3: Named Contexts & Live/Snapshot Sharing
  listContexts(
    tenant: string,
    opts: {
      scopeId: string;
      allowedScopes?: readonly string[];
      targets: readonly ShareTargetPair[];
      includeShared?: boolean;
      includeOrg?: boolean;
      departmentNames?: ReadonlyMap<number, string>;
    },
  ): Promise<NamedContextSummary[]>;
  getContext(
    tenant: string,
    contextId: string,
    opts: {
      scopeId: string;
      allowedScopes?: readonly string[];
      targets: readonly ShareTargetPair[];
      departmentNames?: ReadonlyMap<number, string>;
    },
  ): Promise<NamedContextDetail | null>;
  createContext(tenant: string, input: CreateContextStoreInput): Promise<NamedContextDetail>;
  updateContext(
    tenant: string,
    contextId: string,
    scopeId: string,
    patch: { name?: string; description?: string; archive?: boolean },
  ): Promise<NamedContextSummary | null>;
  addContextMembers(
    tenant: string,
    contextId: string,
    scopeId: string,
    addedBy: string,
    members: readonly ContextMemberInput[],
  ): Promise<ContextMember[] | null>;
  removeContextMember(
    tenant: string,
    contextId: string,
    scopeId: string,
    member: { refType: ContextMemberRefType; refScope: string; refId: string },
  ): Promise<ContextMember[] | null>;
  shareContext(
    tenant: string,
    contextId: string,
    scopeId: string,
    grantedBy: string,
    input: ShareContextRequest,
  ): Promise<ContextShareRecord | null>;
  revokeContextShare(tenant: string, contextId: string, shareId: string, scopeId: string): Promise<boolean>;
  listActiveContexts(
    tenant: string,
    plan: EffectiveContextPlan,
    opts?: { spaceTitle?: string; threadTitle?: string; departmentNames?: ReadonlyMap<number, string> },
  ): Promise<ActiveContextsResponse>;
  hasContextShareForSource(
    tenant: string,
    plan: EffectiveContextPlan,
    sourceScope: string,
    sourceId: string,
    versionId?: string,
  ): Promise<{ allowed: boolean; pinnedVersion?: string; shareId?: string; contextId?: string }>;
  canReferenceContext(tenant: string, callerScopeId: string, targetContextId: string): Promise<boolean>;
  // Stage 4: Editable PG Datasets & DB Semantic Catalog
  listDatasets(tenant: string, plan: EffectiveContextPlan, limit?: number): Promise<ContextDatasetSummary[]>;
  getDataset(
    tenant: string,
    datasetId: string,
    plan: EffectiveContextPlan,
    opts?: { includeRows?: boolean; rowLimit?: number },
  ): Promise<{ dataset: ContextDatasetRecord; readOnly: boolean; sharedVia?: { shareId?: string; contextId?: string } } | null>;
  createDataset(tenant: string, input: CreateDatasetStoreInput): Promise<ContextDatasetRecord>;
  upsertDatasetRows(
    tenant: string,
    datasetId: string,
    scope: string,
    input: UpsertDatasetRowsStoreInput,
  ): Promise<ContextDatasetRecord | null>;
  deleteDataset(tenant: string, datasetId: string, scope: string): Promise<boolean>;
  queryDataset(tenant: string, input: QueryDatasetStoreInput): Promise<ContextQueryResponse | null>;
  replaceDbCatalogForConnection(
    tenant: string,
    connectionId: string,
    entries: readonly UpsertDbCatalogEntryInput[],
  ): Promise<{ count: number }>;
  deleteDbCatalogForConnection(tenant: string, connectionId: string): Promise<void>;
  searchDbCatalog(
    tenant: string,
    input: SearchDbCatalogInput,
  ): Promise<{ matches: DbCatalogQueryMatch[]; containsSharedContext: boolean }>;
  // Stage 5: Org-Level Governance & Metadata-Only Admin Operations
  listTenantContexts(
    tenant: string,
    filter?: {
      level?: ContextLevel;
      scopeId?: string;
      verified?: boolean;
      includeArchived?: boolean;
      expiringBefore?: string;
      departmentNames?: ReadonlyMap<number, string>;
    },
  ): Promise<NamedContextSummary[]>;
  getTenantContextAdmin(
    tenant: string,
    contextId: string,
    departmentNames?: ReadonlyMap<number, string>,
  ): Promise<NamedContextDetail | null>;
  createOrgContext(
    tenant: string,
    input: InternalCreateOrgContextRequest,
    departmentNames?: ReadonlyMap<number, string>,
  ): Promise<NamedContextDetail>;
  curateContext(
    tenant: string,
    contextId: string,
    patch: InternalCurateContextRequest,
    departmentNames?: ReadonlyMap<number, string>,
  ): Promise<NamedContextSummary | null>;
  promoteToOrgContext(
    tenant: string,
    targetContextId: string,
    input: InternalPromoteContextRequest,
    departmentNames?: ReadonlyMap<number, string>,
  ): Promise<NamedContextDetail | null>;
  revokeContextShareAdmin(tenant: string, contextId: string, shareId: string): Promise<boolean>;
  listTenantSources(
    tenant: string,
    filter?: {
      scope?: string;
      verified?: boolean;
      sensitivity?: ContextSensitivity;
      expiringBefore?: string;
      status?: IndexStatus | "deleted";
      limit?: number;
    },
  ): Promise<InternalContextSourceSummary[]>;
  curateSource(tenant: string, input: InternalCurateSourceRequest): Promise<InternalContextSourceSummary | null>;
  close(): Promise<void>;
}

/**
 * Isolated Postgres connection pool pair for `mb_context`.
 * Always maintains its own bounded pool and query timeouts even when pointing to `MB_SPACE_DB`.
 */
export class ContextDb {
  readonly writePool: pg.Pool;
  readonly readPool: pg.Pool;
  readonly hasSeparateReadReplica: boolean;
  private readonly ownsWritePool: boolean;
  private readonly ownsReadPool: boolean;
  readonly searchTimeoutMs: number;
  readonly writeTimeoutMs: number;
  readonly requestedIndexProfile: ContextIndexProfile;
  private resolvedIndexProfile: ContextIndexProfile | null = null;
  private readonly ensuredIndexes = new Set<string>();
  private readonly ensuringIndexes = new Map<string, Promise<void>>();
  private readonly dropEpochs = new Map<number, number>();
  private readonly onWarning?: (message: string) => void;

  constructor(opts: ContextDbOptions) {
    const max = Math.max(2, opts.poolMax ?? 10);
    this.searchTimeoutMs = Math.max(200, opts.searchTimeoutMs ?? 5000);
    this.writeTimeoutMs = Math.max(1000, opts.writeTimeoutMs ?? 30_000);
    this.requestedIndexProfile = opts.indexProfile ?? "hnsw";
    this.onWarning = opts.onWarning;
    this.writePool = opts.writePool ?? new pg.Pool({ connectionString: opts.writeUrl, max });
    this.ownsWritePool = !opts.writePool;
    if (opts.readPool) {
      this.readPool = opts.readPool;
      this.hasSeparateReadReplica = opts.readPool !== this.writePool;
      this.ownsReadPool = false;
    } else if (opts.readUrl && opts.readUrl !== opts.writeUrl) {
      this.readPool = new pg.Pool({ connectionString: opts.readUrl, max });
      this.hasSeparateReadReplica = true;
      this.ownsReadPool = true;
    } else {
      this.readPool = this.writePool;
      this.hasSeparateReadReplica = false;
      this.ownsReadPool = false;
    }
  }

  get activeIndexProfile(): ContextIndexProfile {
    return this.resolvedIndexProfile ?? (this.requestedIndexProfile === "hnsw" ? "hnsw" : "hnsw");
  }

  /** Resolves whether `pgvectorscale` (`diskann`) is installed; safely falls back to `hnsw` with a warning if absent. */
  async resolveIndexProfile(existingClient?: pg.PoolClient): Promise<ContextIndexProfile> {
    if (this.resolvedIndexProfile) return this.resolvedIndexProfile;
    if (this.requestedIndexProfile !== "diskann") {
      this.resolvedIndexProfile = "hnsw";
      return "hnsw";
    }
    const client = existingClient ?? (await this.writePool.connect());
    try {
      const avail = await client.query<{ ok: number }>(
        `SELECT 1 AS ok FROM pg_available_extensions WHERE name = 'vectorscale' LIMIT 1`,
      );
      if (avail.rows.length > 0) {
        await client.query(`CREATE EXTENSION IF NOT EXISTS vectorscale`);
        this.resolvedIndexProfile = "diskann";
        return "diskann";
      }
      this.onWarning?.("MB_CONTEXT_INDEX_PROFILE=diskann requested, but pgvectorscale is not installed; falling back to hnsw");
      this.resolvedIndexProfile = "hnsw";
      return "hnsw";
    } catch (e) {
      this.onWarning?.(
        `MB_CONTEXT_INDEX_PROFILE=diskann probe failed (${e instanceof Error ? e.message : String(e)}); falling back to hnsw`,
      );
      this.resolvedIndexProfile = "hnsw";
      return "hnsw";
    } finally {
      if (!existingClient) client.release();
    }
  }

  async asTenant<T>(
    tenant: string,
    fn: (q: pg.PoolClient) => Promise<T>,
    opts?: { readonly readOnly?: boolean },
  ): Promise<T> {
    const pool = opts?.readOnly ? this.readPool : this.writePool;
    const timeoutMs = opts?.readOnly ? this.searchTimeoutMs : this.writeTimeoutMs;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('mb.tenant', $1, true), set_config('statement_timeout', $2, true)", [
        tenant,
        `${timeoutMs}ms`,
      ]);
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (e) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  /** Creates a blue/green partial HNSW or StreamingDiskANN index outside a transaction (`CREATE INDEX CONCURRENTLY`). */
  async ensureGenerationIndex(generation: number, dims: number): Promise<void> {
    if (!Number.isInteger(generation) || generation <= 0) {
      throw new Error(`invalid embed_generation: ${generation}`);
    }
    if (!Number.isInteger(dims) || dims < 64 || dims > 4000) {
      throw new Error(`unsupported halfvec vector dims (must be 64..4000): ${dims}`);
    }
    if (this.resolvedIndexProfile || this.requestedIndexProfile !== "diskann") {
      const knownProfile: ContextIndexProfile = this.resolvedIndexProfile ?? "hnsw";
      if (this.ensuredIndexes.has(`${generation}:${dims}:${knownProfile}`)) {
        return;
      }
    }
    const inflightKey = `${generation}:${dims}`;
    const existing = this.ensuringIndexes.get(inflightKey);
    if (existing) {
      return existing;
    }
    const startEpoch = this.dropEpochs.get(generation) ?? 0;
    const task = (async () => {
      const client = await this.writePool.connect();
      try {
        const profile = await this.resolveIndexProfile(client);
        const cacheKey = `${generation}:${dims}:${profile}`;
        if (this.ensuredIndexes.has(cacheKey)) return;
        if (profile === "diskann") {
          const idxName = `idx_chunks_diskann_g${generation}`;
          await client.query(
            `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${idxName}
             ON mb_context.context_chunks
             USING diskann ((embedding::halfvec(${dims})) halfvec_cosine_ops)
             WHERE is_current = true AND embed_generation = ${generation}`,
          );
        } else {
          const idxName = `idx_chunks_hnsw_g${generation}`;
          await client.query(
            `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${idxName}
             ON mb_context.context_chunks
             USING hnsw ((embedding::halfvec(${dims})) halfvec_cosine_ops)
             WITH (m = 16, ef_construction = 128)
             WHERE is_current = true AND embed_generation = ${generation}`,
          );
        }
        if ((this.dropEpochs.get(generation) ?? 0) === startEpoch) {
          this.ensuredIndexes.add(cacheKey);
        }
      } finally {
        client.release();
      }
    })();
    this.ensuringIndexes.set(inflightKey, task);
    try {
      await task;
    } finally {
      if (this.ensuringIndexes.get(inflightKey) === task) {
        this.ensuringIndexes.delete(inflightKey);
      }
    }
  }

  /** Drops obsolete generation HNSW/DiskANN indexes outside a transaction. */
  async dropGenerationIndex(generation: number): Promise<void> {
    if (!Number.isInteger(generation) || generation <= 0) return;
    this.dropEpochs.set(generation, (this.dropEpochs.get(generation) ?? 0) + 1);
    for (const key of this.ensuredIndexes) {
      if (key.startsWith(`${generation}:`)) {
        this.ensuredIndexes.delete(key);
      }
    }
    const client = await this.writePool.connect();
    try {
      await client.query(`DROP INDEX CONCURRENTLY IF EXISTS mb_context.idx_chunks_hnsw_g${generation}`);
      await client.query(`DROP INDEX CONCURRENTLY IF EXISTS mb_context.idx_chunks_diskann_g${generation}`);
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    if (this.ownsWritePool) {
      await this.writePool.end();
    }
    if (this.hasSeparateReadReplica && this.ownsReadPool) {
      await this.readPool.end();
    }
  }
}

interface PgChunkRow {
  id: string | number;
  scope: string;
  origin_thread_id: string | null;
  source_kind: ContextSourceKind;
  source_id: string;
  version_id: string;
  chunk_index: number;
  parent_id: string;
  modality: ContextModality;
  title: string;
  section_path: string;
  body: string;
  anchor: ContextAnchor;
  verified: boolean;
  sensitivity?: ContextSensitivity;
  expires_at?: Date | string | null;
}

function mapPgChunk(r: PgChunkRow): StoredChunkRow {
  return {
    id: Number(r.id),
    scope: r.scope,
    originThreadId: r.origin_thread_id,
    sourceKind: r.source_kind,
    sourceId: r.source_id,
    versionId: r.version_id,
    chunkIndex: Number(r.chunk_index),
    parentId: r.parent_id,
    modality: r.modality,
    title: r.title,
    sectionPath: r.section_path,
    body: r.body,
    anchor: r.anchor,
    verified: Boolean(r.verified),
    sensitivity: r.sensitivity ?? "internal",
    ...(r.expires_at ? { expiresAt: isoStr(r.expires_at) } : {}),
  };
}

function extractSpaceId(scope: string): string | undefined {
  return scope.startsWith("shared:") ? scope.slice("shared:".length) : undefined;
}

function toSearchHit(
  row: StoredChunkRow,
  index: number,
  score: number,
  extra?: { contextId?: string; shareId?: string; departmentNames?: ReadonlyMap<number, string>; nowMs?: number },
): ContextSearchHit {
  const spaceId = extractSpaceId(row.scope);
  const deptId = departmentIdFromScope(row.scope);
  const departmentName = deptId !== undefined ? extra?.departmentNames?.get(deptId) : undefined;
  const expired = isExpiredTimestamp(row.expiresAt, extra?.nowMs);
  const isFileBacked =
    row.sourceKind === "file" ||
    row.sourceKind === "image" ||
    (row.sourceKind === "table" && !row.sourceId.startsWith("dataset:"));
  return {
    chunkId: row.id,
    citationId: `S${index + 1}`,
    sourceKind: row.sourceKind,
    sourceId: row.sourceId,
    scope: row.scope,
    level: levelFromScope(row.scope),
    ...(spaceId ? { spaceId } : {}),
    ...(departmentName ? { departmentName } : {}),
    ...(isFileBacked ? { filePath: row.sourceId } : {}),
    ...(row.originThreadId ? { originThreadId: row.originThreadId } : {}),
    ...(row.versionId ? { versionId: row.versionId } : {}),
    ...(extra?.contextId ? { contextId: extra.contextId } : {}),
    ...(extra?.shareId ? { shareId: extra.shareId } : {}),
    modality: row.modality,
    title: row.title || row.sourceId,
    sectionPath: row.sectionPath,
    snippet: row.body.length > 3500 ? `${row.body.slice(0, 3499)}…` : row.body,
    anchor: row.anchor,
    score,
    verified: row.verified && !expired,
    sensitivity: row.sensitivity,
    ...(row.expiresAt ? { expiresAt: row.expiresAt } : {}),
    ...(expired ? { expired: true } : {}),
    untrusted: true,
  };
}

interface RankedSearchCandidate {
  readonly row: StoredChunkRow;
  readonly score: number;
  readonly weight: number;
  readonly bonus: number;
  readonly contextId?: string;
  readonly shareId?: string;
}

export const RERANK_CANDIDATE_LIMIT = 25;

export async function applyOptionalRerank(
  query: string,
  candidates: readonly RankedSearchCandidate[],
  safeLimit: number,
  rerank?: RerankFn,
): Promise<{ items: RankedSearchCandidate[]; reranked: boolean }> {
  if (!rerank || candidates.length <= 1) {
    return { items: candidates.slice(0, safeLimit), reranked: false };
  }
  const pool = candidates.slice(0, Math.max(25, safeLimit));
  try {
    const res = await rerank(
      query,
      pool.map((c, index) => ({
        index,
        text: c.row.body,
        title: c.row.title || c.row.sourceId,
        sectionPath: c.row.sectionPath,
      })),
      pool.length,
    );
    if (!res || res.length === 0) {
      return { items: candidates.slice(0, safeLimit), reranked: false };
    }
    const scoreByIdx = new Map<number, number>();
    for (const r of res) {
      if (Number.isInteger(r.index) && r.index >= 0 && r.index < pool.length && Number.isFinite(r.score)) {
        scoreByIdx.set(r.index, r.score);
      }
    }
    if (scoreByIdx.size === 0) {
      return { items: candidates.slice(0, safeLimit), reranked: false };
    }
    const rescored = pool
      .map((c, idx) => {
        const rr = scoreByIdx.get(idx);
        const combined = rr !== undefined ? rr * c.weight + c.bonus : c.score * 0.01;
        return { ...c, score: combined };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, safeLimit);
    return { items: rescored, reranked: true };
  } catch {
    return { items: candidates.slice(0, safeLimit), reranked: false };
  }
}

function buildDatasetSchemaChunk(dataset: ContextDatasetRecord): ContextChunkWrite {
  const colSummary = dataset.columns
    .map((col) => (col.description ? `${col.name} (${col.type}: ${col.description})` : `${col.name} (${col.type})`))
    .join(", ");
  const sampleLines = dataset.rows.slice(0, 5).map((row, idx) => {
    const pairs = dataset.columns
      .slice(0, 12)
      .map((c) => `${c.name}=${row[c.name] === null || row[c.name] === undefined ? "null" : String(row[c.name])}`)
      .join(", ");
    return `Row ${idx + 1}: ${pairs}`;
  });
  const parts = [
    `Dataset: ${dataset.name} (${dataset.id})`,
    ...(dataset.description ? [`Description: ${dataset.description}`] : []),
    `Rows: ${dataset.rowCount}`,
    `Columns: ${colSummary || "(none)"}`,
    ...(sampleLines.length ? ["Sample rows:", ...sampleLines] : []),
  ];
  return {
    chunkIndex: 0,
    parentId: `dataset:${dataset.id}`,
    modality: "table_schema",
    title: dataset.name,
    sectionPath: `Dataset ${dataset.name}`,
    body: parts.join("\n"),
    anchor: {
      kind: "table",
      sheet: dataset.name,
      rowStart: 1,
      rowEnd: Math.max(1, dataset.rowCount),
    },
  };
}

function pickSqlTool(allowedTools: readonly string[]): string | undefined {
  return allowedTools.find((t) => /_sql$/i.test(t) || /sql/i.test(t)) ?? allowedTools[0];
}

function toDbCatalogQueryMatch(entry: DbCatalogEntry): DbCatalogQueryMatch {
  const sqlTool = pickSqlTool(entry.allowedTools);
  const qualifiedTable =
    entry.schemaName && entry.schemaName !== "public"
      ? `${entry.schemaName}.${entry.tableName}`
      : entry.tableName;
  return {
    connectionId: entry.connectionId,
    engine: entry.engine,
    title: entry.title,
    schemaName: entry.schemaName,
    tableName: entry.tableName,
    columns: entry.columns,
    foreignKeys: entry.foreignKeys,
    description: entry.description,
    sampleQueries: entry.sampleQueries,
    ...(sqlTool ? { sqlTool } : {}),
    anchor: {
      kind: "db",
      connectionId: entry.connectionId,
      table: qualifiedTable,
    },
  };
}

function scoreDbCatalogEntry(entry: DbCatalogEntry, query: string): number {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return 1;
  const tokens = Array.from(trimmed.matchAll(/[\p{L}\p{N}_]+/gu)).map((m) => m[0]);
  if (!tokens.length) return 1;
  const tableText = `${entry.schemaName}.${entry.tableName} ${entry.tableName}`.toLowerCase();
  const titleDesc = `${entry.title} ${entry.description}`.toLowerCase();
  const colsText = entry.columns.map((c) => `${c.name} ${c.type} ${c.description ?? ""}`).join(" ").toLowerCase();
  const fksText = entry.foreignKeys.map((fk) => `${fk.column} ${fk.referencesTable} ${fk.referencesColumn}`).join(" ").toLowerCase();
  let score = 0;
  for (const t of tokens) {
    if (entry.tableName.toLowerCase() === t) score += 5;
    else if (tableText.includes(t)) score += 3;
    if (titleDesc.includes(t)) score += 2;
    if (colsText.includes(t)) score += 1.5;
    if (fksText.includes(t)) score += 1;
  }
  return score;
}

function isoStr(v: Date | string): string {
  return v instanceof Date ? v.toISOString() : String(v);
}

interface PgContextRow {
  id: string;
  level: ContextLevel;
  scope_id: string;
  thread_id: string | null;
  name: string;
  description: string;
  rules?: Record<string, unknown> | null;
  is_default: boolean;
  verified: boolean;
  sensitivity?: ContextSensitivity;
  expires_at?: Date | string | null;
  created_by: string;
  updated_at: Date | string;
  archived_at: Date | string | null;
  member_count?: string | number;
  share_count?: string | number;
}

interface PgMemberRow {
  ref_type: ContextMemberRefType;
  ref_scope: string;
  ref_id: string;
  pinned_version: string | null;
  label: string | null;
  added_by: string;
  added_at: Date | string;
}

interface PgShareRow {
  id: string;
  context_id: string;
  mode: ContextShareMode;
  snapshot_id: string | null;
  snapshot_at?: Date | string | null;
  target_type: ContextShareRecord["targetType"];
  target_id: string;
  permissions: string[];
  can_reshare: boolean;
  granted_by: string;
  expires_at: Date | string | null;
  revoked_at: Date | string | null;
  created_at: Date | string;
}

function mapPgMember(r: PgMemberRow): ContextMember {
  return {
    refType: r.ref_type,
    refScope: r.ref_scope,
    refId: r.ref_id,
    ...(r.pinned_version ? { pinnedVersion: r.pinned_version } : {}),
    ...(r.label ? { label: r.label } : {}),
    addedBy: r.added_by,
    addedAt: isoStr(r.added_at),
  };
}

function mapPgShare(r: PgShareRow): ContextShareRecord {
  const perms = (r.permissions ?? ["search", "read"]).filter((p): p is "search" | "read" => p === "search" || p === "read");
  return {
    id: r.id,
    contextId: r.context_id,
    mode: r.mode,
    ...(r.snapshot_id ? { snapshotId: r.snapshot_id } : {}),
    ...(r.snapshot_at ? { snapshotAt: isoStr(r.snapshot_at) } : {}),
    targetType: r.target_type,
    targetId: r.target_id,
    permissions: perms.length ? perms : ["search", "read"],
    canReshare: Boolean(r.can_reshare),
    grantedBy: r.granted_by,
    ...(r.expires_at ? { expiresAt: isoStr(r.expires_at) } : {}),
    ...(r.revoked_at ? { revokedAt: isoStr(r.revoked_at) } : {}),
    createdAt: isoStr(r.created_at),
  };
}

function mapPgContextSummary(
  r: PgContextRow,
  sharedVia?: SharedViaInfo,
  departmentNames?: ReadonlyMap<number, string>,
): NamedContextSummary {
  const spaceId = rawSpaceIdFromScope(r.scope_id);
  const deptId = departmentIdFromScope(r.scope_id);
  const departmentName = deptId !== undefined ? departmentNames?.get(deptId) : undefined;
  return {
    id: r.id,
    level: r.level,
    scopeId: r.scope_id,
    ...(spaceId ? { spaceId } : {}),
    ...(r.thread_id ? { threadId: r.thread_id } : {}),
    name: r.name,
    description: r.description ?? "",
    isDefault: Boolean(r.is_default),
    verified: Boolean(r.verified),
    sensitivity: r.sensitivity ?? "internal",
    ...(r.expires_at ? { expiresAt: isoStr(r.expires_at) } : {}),
    ...(r.rules && Object.keys(r.rules).length > 0 ? { rules: r.rules } : {}),
    ...(departmentName ? { departmentName } : {}),
    memberCount: Number(r.member_count ?? 0),
    shareCount: Number(r.share_count ?? 0),
    ...(sharedVia ? { sharedVia } : {}),
    createdBy: r.created_by,
    updatedAt: isoStr(r.updated_at),
    ...(r.archived_at ? { archivedAt: isoStr(r.archived_at) } : {}),
  };
}

/**
 * PostgreSQL 17 + `pgvector 0.8+` implementation of `ContextStore`.
 * Supports optional fallback to `WorkspaceSearchStore` (`search_documents` on `MB_SPACE_DB`) on DB outages.
 */
export class PostgresContextStore implements ContextStore {
  constructor(
    readonly db: ContextDb,
    private readonly fallbackSearch?: WorkspaceSearchStore,
  ) {}

  async getIndexState(tenant: string): Promise<ContextIndexState> {
    return this.db.asTenant(
      tenant,
      async (q) => {
        const res = await q.query<{
          active_generation: number;
          active_dims: number | null;
          active_model: string | null;
          building_generation: number | null;
        }>(
          `SELECT active_generation, active_dims, active_model, building_generation
           FROM mb_context.context_index_state
           WHERE tenant = $1`,
          [tenant],
        );
        const row = res.rows[0];
        if (!row) {
          return { tenant, activeGeneration: 0, activeDims: null, activeModel: null, buildingGeneration: null };
        }
        return {
          tenant,
          activeGeneration: Number(row.active_generation),
          activeDims: row.active_dims === null ? null : Number(row.active_dims),
          activeModel: row.active_model,
          buildingGeneration: row.building_generation === null ? null : Number(row.building_generation),
        };
      },
      { readOnly: true },
    );
  }

  async setBuildingGeneration(tenant: string, generation: number | null): Promise<void> {
    await this.db.asTenant(tenant, async (q) => {
      await q.query(
        `INSERT INTO mb_context.context_index_state (tenant, building_generation, updated_at)
         VALUES ($1, $2, now())
         ON CONFLICT (tenant) DO UPDATE
         SET building_generation = EXCLUDED.building_generation, updated_at = now()`,
        [tenant, generation],
      );
    });
  }

  async ensureGenerationIndex(generation: number, dims: number): Promise<void> {
    await this.db.ensureGenerationIndex(generation, dims);
  }

  async activateGeneration(
    tenant: string,
    next: { generation: number; dims: number; model: string },
  ): Promise<{ previousGeneration: number }> {
    await this.ensureGenerationIndex(next.generation, next.dims);
    const previousGeneration = await this.db.asTenant(tenant, async (q) => {
      const cur = await q.query<{ active_generation: number }>(
        `SELECT active_generation FROM mb_context.context_index_state WHERE tenant = $1 FOR UPDATE`,
        [tenant],
      );
      const prev = cur.rows[0] ? Number(cur.rows[0].active_generation) : 0;
      await q.query(
        `INSERT INTO mb_context.context_index_state
           (tenant, active_generation, active_dims, active_model, building_generation, updated_at)
         VALUES ($1, $2, $3, $4, NULL, now())
         ON CONFLICT (tenant) DO UPDATE SET
           active_generation = EXCLUDED.active_generation,
           active_dims = EXCLUDED.active_dims,
           active_model = EXCLUDED.active_model,
           building_generation = NULL,
           updated_at = now()`,
        [tenant, next.generation, next.dims, next.model],
      );
      if (prev > 0 && prev !== next.generation) {
        await q.query(
          `DELETE FROM mb_context.context_chunks WHERE tenant = $1 AND embed_generation = $2`,
          [tenant, prev],
        );
      }
      return prev;
    });
    if (previousGeneration > 0 && previousGeneration !== next.generation) {
      await this.db.dropGenerationIndex(previousGeneration).catch(() => undefined);
    }
    return { previousGeneration };
  }

  async upsertSourceStatus(input: UpsertSourceStatusInput): Promise<void> {
    await this.db.asTenant(input.tenant, async (q) => {
      await q.query(
        `INSERT INTO mb_context.indexed_sources
           (tenant, scope, origin_thread_id, source_kind, source_id, version_id, sha256, title, media_type,
            status, error_message, chunk_count, embed_model, embed_generation, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, now())
         ON CONFLICT (tenant, scope, source_kind, source_id) DO UPDATE SET
           origin_thread_id = COALESCE(EXCLUDED.origin_thread_id, mb_context.indexed_sources.origin_thread_id),
           version_id       = EXCLUDED.version_id,
           sha256           = COALESCE(EXCLUDED.sha256, mb_context.indexed_sources.sha256),
           title            = CASE WHEN EXCLUDED.title <> '' THEN EXCLUDED.title ELSE mb_context.indexed_sources.title END,
           media_type       = COALESCE(EXCLUDED.media_type, mb_context.indexed_sources.media_type),
           status           = EXCLUDED.status,
           error_message    = EXCLUDED.error_message,
           chunk_count      = COALESCE(EXCLUDED.chunk_count, mb_context.indexed_sources.chunk_count),
           embed_model      = COALESCE(EXCLUDED.embed_model, mb_context.indexed_sources.embed_model),
           embed_generation = GREATEST(mb_context.indexed_sources.embed_generation, EXCLUDED.embed_generation),
           updated_at       = now()`,
        [
          input.tenant,
          input.scope,
          input.originThreadId ?? null,
          input.sourceKind,
          input.sourceId,
          input.versionId,
          input.sha256 ?? null,
          input.title ?? "",
          input.mediaType ?? null,
          input.status,
          input.errorMessage ?? null,
          input.chunkCount ?? 0,
          input.embedModel ?? null,
          input.embedGeneration ?? 0,
        ],
      );
    });
  }

  async getSourceStatus(
    tenant: string,
    scope: string,
    sourceKind: ContextSourceKind,
    sourceId: string,
  ): Promise<IndexedSourceRecord | null> {
    return this.db.asTenant(
      tenant,
      async (q) => {
        const res = await q.query<{
          tenant: string;
          scope: string;
          origin_thread_id: string | null;
          source_kind: ContextSourceKind;
          source_id: string;
          version_id: string;
          sha256: string | null;
          title: string;
          media_type: string | null;
          status: IndexStatus | "deleted";
          error_message: string | null;
          chunk_count: number;
          verified: boolean;
          sensitivity: ContextSensitivity;
          expires_at: Date | string | null;
          embed_model: string | null;
          embed_generation: number;
          updated_at: Date | string;
        }>(
          `SELECT tenant, scope, origin_thread_id, source_kind, source_id, version_id, sha256, title,
                  media_type, status, error_message, chunk_count, verified, sensitivity, expires_at,
                  embed_model, embed_generation, updated_at
           FROM mb_context.indexed_sources
           WHERE tenant = $1 AND scope = $2 AND source_kind = $3 AND source_id = $4`,
          [tenant, scope, sourceKind, sourceId],
        );
        const r = res.rows[0];
        if (!r) return null;
        return {
          tenant: r.tenant,
          scope: r.scope,
          originThreadId: r.origin_thread_id,
          sourceKind: r.source_kind,
          sourceId: r.source_id,
          versionId: r.version_id,
          sha256: r.sha256,
          title: r.title,
          mediaType: r.media_type,
          status: r.status,
          errorMessage: r.error_message,
          chunkCount: Number(r.chunk_count),
          verified: Boolean(r.verified),
          sensitivity: r.sensitivity ?? "internal",
          expiresAt: r.expires_at ? isoStr(r.expires_at) : null,
          embedModel: r.embed_model,
          embedGeneration: Number(r.embed_generation),
          updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at),
        };
      },
      { readOnly: true },
    );
  }

  async listSources(
    tenant: string,
    allowedScopes: readonly string[],
    limit = 50,
    plan?: EffectiveContextPlan,
  ): Promise<ContextListItem[]> {
    if (!allowedScopes.length && !plan?.targets.length) return [];
    const safeLimit = Math.max(1, Math.min(limit, 200));
    const excludeConfidential = Boolean(plan?.excludeConfidential);
    const nowMs = Date.now();
    return this.db.asTenant(
      tenant,
      async (q) => {
        const res = await q.query<{
          scope: string;
          source_kind: ContextSourceKind;
          source_id: string;
          title: string;
          status: IndexStatus;
          chunk_count: number;
          origin_thread_id: string | null;
          verified: boolean;
          sensitivity: ContextSensitivity;
          expires_at: Date | string | null;
          updated_at: Date | string;
        }>(
          `SELECT scope, source_kind, source_id, title, status, chunk_count, origin_thread_id,
                  verified, sensitivity, expires_at, updated_at
           FROM mb_context.indexed_sources
           WHERE tenant = $1 AND scope = ANY($2::text[]) AND status <> 'deleted'
             AND ($4::boolean = false OR sensitivity <> 'confidential')
           ORDER BY updated_at DESC
           LIMIT $3`,
          [tenant, [...allowedScopes], safeLimit, excludeConfidential],
        );
        const byKey = new Map<string, ContextListItem>();
        for (const r of res.rows) {
          const expiresAt = r.expires_at ? isoStr(r.expires_at) : undefined;
          const expired = isExpiredTimestamp(expiresAt, nowMs);
          byKey.set(`${r.scope}\0${r.source_kind}\0${r.source_id}`, {
            scope: r.scope,
            sourceKind: r.source_kind,
            sourceId: r.source_id,
            title: r.title || r.source_id,
            status: r.status,
            chunkCount: Number(r.chunk_count),
            ...(r.origin_thread_id ? { originThreadId: r.origin_thread_id } : {}),
            verified: Boolean(r.verified) && !expired,
            sensitivity: r.sensitivity ?? "internal",
            ...(expiresAt ? { expiresAt } : {}),
            ...(expired ? { expired: true } : {}),
            updatedAt: isoStr(r.updated_at),
          });
        }
        if (plan?.targets.length) {
          const grants = await this.resolveSharedGrantsPg(q, tenant, plan.targets);
          if (grants.length > 0) {
            const grantJson = JSON.stringify(
              grants.map((g) => ({
                ref_type: g.refType,
                ref_scope: g.refScope,
                ref_id: g.refId,
              })),
            );
            const sharedRes = await q.query<{
              scope: string;
              source_kind: ContextSourceKind;
              source_id: string;
              title: string;
              status: IndexStatus;
              chunk_count: number;
              origin_thread_id: string | null;
              verified: boolean;
              sensitivity: ContextSensitivity;
              expires_at: Date | string | null;
              updated_at: Date | string;
            }>(
              `SELECT DISTINCT s.scope, s.source_kind, s.source_id, s.title, s.status, s.chunk_count,
                      s.origin_thread_id, s.verified, s.sensitivity, s.expires_at, s.updated_at
               FROM mb_context.indexed_sources s
               JOIN jsonb_to_recordset($2::jsonb) AS g(ref_type text, ref_scope text, ref_id text)
                 ON s.scope = g.ref_scope
                AND (
                  (g.ref_type = 'file' AND s.source_id = g.ref_id)
                  OR (g.ref_type = 'prefix' AND s.source_id LIKE g.ref_id || '%')
                  OR (g.ref_type = 'thread' AND (s.source_id = 'thread:' || g.ref_id OR s.origin_thread_id = g.ref_id))
                  OR (g.ref_type = 'dataset' AND (s.source_id = 'dataset:' || g.ref_id OR s.source_id = g.ref_id))
                )
               WHERE s.tenant = $1 AND s.status <> 'deleted'
                 AND ($4::boolean = false OR s.sensitivity <> 'confidential')
               ORDER BY s.updated_at DESC
               LIMIT $3`,
              [tenant, grantJson, safeLimit, excludeConfidential],
            );
            for (const r of sharedRes.rows) {
              const key = `${r.scope}\0${r.source_kind}\0${r.source_id}`;
              if (!byKey.has(key)) {
                const expiresAt = r.expires_at ? isoStr(r.expires_at) : undefined;
                const expired = isExpiredTimestamp(expiresAt, nowMs);
                byKey.set(key, {
                  scope: r.scope,
                  sourceKind: r.source_kind,
                  sourceId: r.source_id,
                  title: r.title || r.source_id,
                  status: r.status,
                  chunkCount: Number(r.chunk_count),
                  ...(r.origin_thread_id ? { originThreadId: r.origin_thread_id } : {}),
                  verified: Boolean(r.verified) && !expired,
                  sensitivity: r.sensitivity ?? "internal",
                  ...(expiresAt ? { expiresAt } : {}),
                  ...(expired ? { expired: true } : {}),
                  updatedAt: isoStr(r.updated_at),
                });
              }
            }
          }
        }
        return Array.from(byKey.values())
          .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
          .slice(0, safeLimit);
      },
      { readOnly: true },
    );
  }

  async listReadySourcesForReindex(tenant: string, limit = 500, offset = 0): Promise<IndexedSourceRecord[]> {
    return this.db.asTenant(
      tenant,
      async (q) => {
        const res = await q.query<{
          tenant: string;
          scope: string;
          origin_thread_id: string | null;
          source_kind: ContextSourceKind;
          source_id: string;
          version_id: string;
          sha256: string | null;
          title: string;
          media_type: string | null;
          status: IndexStatus;
          error_message: string | null;
          chunk_count: number;
          verified: boolean;
          sensitivity: ContextSensitivity;
          expires_at: Date | string | null;
          embed_model: string | null;
          embed_generation: number;
          updated_at: Date | string;
        }>(
          `SELECT tenant, scope, origin_thread_id, source_kind, source_id, version_id, sha256, title,
                  media_type, status, error_message, chunk_count, verified, sensitivity, expires_at,
                  embed_model, embed_generation, updated_at
           FROM mb_context.indexed_sources
           WHERE tenant = $1 AND status IN ('ready', 'queued', 'failed')
           ORDER BY updated_at ASC
           LIMIT $2 OFFSET $3`,
          [tenant, Math.max(1, Math.min(limit, 1000)), Math.max(0, offset)],
        );
        return res.rows.map((r) => ({
          tenant: r.tenant,
          scope: r.scope,
          originThreadId: r.origin_thread_id,
          sourceKind: r.source_kind,
          sourceId: r.source_id,
          versionId: r.version_id,
          sha256: r.sha256,
          title: r.title,
          mediaType: r.media_type,
          status: r.status,
          errorMessage: r.error_message,
          chunkCount: Number(r.chunk_count),
          verified: Boolean(r.verified),
          sensitivity: r.sensitivity ?? "internal",
          expiresAt: r.expires_at ? isoStr(r.expires_at) : null,
          embedModel: r.embed_model,
          embedGeneration: Number(r.embed_generation),
          updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at),
        }));
      },
      { readOnly: true },
    );
  }

  async listReadySourcesCursor(
    tenant: string,
    afterCursor: ContextSourceCursor | null,
    limit = 200,
  ): Promise<{ readonly items: IndexedSourceRecord[]; readonly nextCursor: ContextSourceCursor | null }> {
    const safeLimit = Math.max(1, Math.min(limit, 1000));
    return this.db.asTenant(
      tenant,
      async (q) => {
        type Row = {
          tenant: string;
          scope: string;
          origin_thread_id: string | null;
          source_kind: ContextSourceKind;
          source_id: string;
          version_id: string;
          sha256: string | null;
          title: string;
          media_type: string | null;
          status: IndexedSourceRecord["status"];
          error_message: string | null;
          chunk_count: number;
          verified: boolean;
          sensitivity: ContextSensitivity;
          expires_at: Date | string | null;
          embed_model: string | null;
          embed_generation: number;
          updated_at: Date | string;
        };
        const res = afterCursor
          ? await q.query<Row>(
              `SELECT tenant, scope, origin_thread_id, source_kind, source_id, version_id, sha256, title,
                      media_type, status, error_message, chunk_count, verified, sensitivity, expires_at,
                      embed_model, embed_generation, updated_at
               FROM mb_context.indexed_sources
               WHERE tenant = $1
                 AND status <> 'deleted'
                 AND (scope, source_kind, source_id) > ($2, $3, $4)
               ORDER BY scope ASC, source_kind ASC, source_id ASC
               LIMIT $5`,
              [tenant, afterCursor.scope, afterCursor.sourceKind, afterCursor.sourceId, safeLimit + 1],
            )
          : await q.query<Row>(
              `SELECT tenant, scope, origin_thread_id, source_kind, source_id, version_id, sha256, title,
                      media_type, status, error_message, chunk_count, verified, sensitivity, expires_at,
                      embed_model, embed_generation, updated_at
               FROM mb_context.indexed_sources
               WHERE tenant = $1
                 AND status <> 'deleted'
               ORDER BY scope ASC, source_kind ASC, source_id ASC
               LIMIT $2`,
              [tenant, safeLimit + 1],
            );
        const hasMore = res.rows.length > safeLimit;
        const pageRows = hasMore ? res.rows.slice(0, safeLimit) : res.rows;
        const items: IndexedSourceRecord[] = pageRows.map((r) => ({
          tenant: r.tenant,
          scope: r.scope,
          originThreadId: r.origin_thread_id,
          sourceKind: r.source_kind,
          sourceId: r.source_id,
          versionId: r.version_id,
          sha256: r.sha256,
          title: r.title,
          mediaType: r.media_type,
          status: r.status,
          errorMessage: r.error_message,
          chunkCount: Number(r.chunk_count),
          verified: Boolean(r.verified),
          sensitivity: r.sensitivity ?? "internal",
          expiresAt: r.expires_at ? isoStr(r.expires_at) : null,
          embedModel: r.embed_model,
          embedGeneration: Number(r.embed_generation),
          updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at),
        }));
        const last = items[items.length - 1];
        const nextCursor: ContextSourceCursor | null =
          hasMore && last ? { scope: last.scope, sourceKind: last.sourceKind, sourceId: last.sourceId } : null;
        return { items, nextCursor };
      },
      { readOnly: true },
    );
  }

  async replaceSourceChunks(input: ReplaceSourceChunksInput): Promise<{ chunkCount: number }> {
    const replaceOthers = input.replaceOtherGenerations ?? true;
    return this.db.asTenant(input.tenant, async (q) => {
      // Preserve existing curation metadata (verified, sensitivity, expires_at) across re-ingest unless explicitly overridden.
      const existingCur = await q.query<{
        verified: boolean;
        sensitivity: ContextSensitivity;
        expires_at: Date | string | null;
      }>(
        `SELECT verified, sensitivity, expires_at
         FROM mb_context.indexed_sources
         WHERE tenant = $1 AND scope = $2 AND source_kind = $3 AND source_id = $4`,
        [input.tenant, input.scope, input.sourceKind, input.sourceId],
      );
      const prevCur = existingCur.rows[0];
      const effectiveVerified = input.verified ?? prevCur?.verified ?? false;
      const effectiveSensitivity: ContextSensitivity = input.sensitivity ?? prevCur?.sensitivity ?? "internal";
      const effectiveExpiresAt: string | null =
        input.expiresAt !== undefined ? input.expiresAt : prevCur?.expires_at ? isoStr(prevCur.expires_at) : null;

      if (replaceOthers) {
        // Preserve previous version chunks (`is_current = false`) if pinned by an active snapshot or context_member.
        const oldVersRes = await q.query<{ version_id: string }>(
          `SELECT DISTINCT version_id FROM mb_context.context_chunks
           WHERE tenant = $1 AND scope = $2 AND source_kind = $3 AND source_id = $4 AND version_id <> $5`,
          [input.tenant, input.scope, input.sourceKind, input.sourceId, input.versionId],
        );
        const pinnedVersions: string[] = [];
        for (const { version_id } of oldVersRes.rows) {
          const isPinned = await this.isVersionPinnedPg(q, input.tenant, input.scope, input.sourceId, version_id);
          if (isPinned) pinnedVersions.push(version_id);
        }
        if (pinnedVersions.length > 0) {
          await q.query(
            `UPDATE mb_context.context_chunks
             SET is_current = false
             WHERE tenant = $1 AND scope = $2 AND source_kind = $3 AND source_id = $4 AND version_id = ANY($5::text[])`,
            [input.tenant, input.scope, input.sourceKind, input.sourceId, pinnedVersions],
          );
          await q.query(
            `DELETE FROM mb_context.context_chunks
             WHERE tenant = $1 AND scope = $2 AND source_kind = $3 AND source_id = $4
               AND (version_id = $5 OR NOT (version_id = ANY($6::text[])))`,
            [input.tenant, input.scope, input.sourceKind, input.sourceId, input.versionId, pinnedVersions],
          );
        } else {
          await q.query(
            `DELETE FROM mb_context.context_chunks
             WHERE tenant = $1 AND scope = $2 AND source_kind = $3 AND source_id = $4`,
            [input.tenant, input.scope, input.sourceKind, input.sourceId],
          );
        }
      } else {
        await q.query(
          `DELETE FROM mb_context.context_chunks
           WHERE tenant = $1 AND scope = $2 AND source_kind = $3 AND source_id = $4 AND embed_generation = $5 AND is_current = true`,
          [input.tenant, input.scope, input.sourceKind, input.sourceId, input.embedGeneration],
        );
      }

      const CHUNK_INSERT_BATCH_SIZE = 500;
      for (let offset = 0; offset < input.chunks.length; offset += CHUNK_INSERT_BATCH_SIZE) {
        const batch = input.chunks.slice(offset, offset + CHUNK_INSERT_BATCH_SIZE);
        const chunkIndices: number[] = [];
        const parentIds: string[] = [];
        const modalities: string[] = [];
        const titles: string[] = [];
        const sectionPaths: string[] = [];
        const bodies: string[] = [];
        const anchors: string[] = [];
        const embeddings: (string | null)[] = [];
        const embedDimsArr: number[] = [];

        for (const ch of batch) {
          const vecLiteral = ch.embedding?.length ? formatHalfvecLiteral(ch.embedding) : null;
          chunkIndices.push(ch.chunkIndex);
          parentIds.push(ch.parentId);
          modalities.push(ch.modality);
          titles.push(ch.title);
          sectionPaths.push(ch.sectionPath);
          bodies.push(ch.body);
          anchors.push(JSON.stringify(ch.anchor));
          embeddings.push(vecLiteral);
          embedDimsArr.push(vecLiteral ? input.embedDims : 0);
        }

        await q.query(
          `INSERT INTO mb_context.context_chunks
             (tenant, scope, origin_thread_id, source_kind, source_id, version_id, is_current,
              chunk_index, parent_id, modality, title, section_path, body, anchor, verified,
              sensitivity, expires_at, embedding, embed_model, embed_dims, embed_generation)
           SELECT
             $1, $2, $3, $4, $5, $6, true,
             u.chunk_index, u.parent_id, u.modality, u.title, u.section_path, u.body,
             u.anchor, $7, $8, $9::timestamptz,
             u.embedding::halfvec, $10, u.embed_dims, $11
           FROM UNNEST(
             $12::int4[], $13::text[], $14::text[], $15::text[], $16::text[], $17::text[],
             $18::jsonb[], $19::text[], $20::int4[]
           ) AS u(chunk_index, parent_id, modality, title, section_path, body, anchor, embedding, embed_dims)`,
          [
            input.tenant,
            input.scope,
            input.originThreadId ?? null,
            input.sourceKind,
            input.sourceId,
            input.versionId,
            effectiveVerified,
            effectiveSensitivity,
            effectiveExpiresAt,
            input.embedModel,
            input.embedGeneration,
            chunkIndices,
            parentIds,
            modalities,
            titles,
            sectionPaths,
            bodies,
            anchors,
            embeddings,
            embedDimsArr,
          ],
        );
      }

      await q.query(
        `INSERT INTO mb_context.indexed_sources
           (tenant, scope, origin_thread_id, source_kind, source_id, version_id, sha256, title, media_type,
            status, error_message, chunk_count, verified, sensitivity, expires_at, embed_model, embed_generation, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'ready', NULL, $10, $11, $12, $13::timestamptz, $14, $15, now())
         ON CONFLICT (tenant, scope, source_kind, source_id) DO UPDATE SET
           origin_thread_id = COALESCE(EXCLUDED.origin_thread_id, mb_context.indexed_sources.origin_thread_id),
           version_id       = EXCLUDED.version_id,
           sha256           = COALESCE(EXCLUDED.sha256, mb_context.indexed_sources.sha256),
           title            = EXCLUDED.title,
           media_type       = COALESCE(EXCLUDED.media_type, mb_context.indexed_sources.media_type),
           status           = 'ready',
           error_message    = NULL,
           chunk_count      = EXCLUDED.chunk_count,
           verified         = EXCLUDED.verified,
           sensitivity      = EXCLUDED.sensitivity,
           expires_at       = EXCLUDED.expires_at,
           embed_model      = EXCLUDED.embed_model,
           embed_generation = GREATEST(mb_context.indexed_sources.embed_generation, EXCLUDED.embed_generation),
           updated_at       = now()`,
        [
          input.tenant,
          input.scope,
          input.originThreadId ?? null,
          input.sourceKind,
          input.sourceId,
          input.versionId,
          input.sha256 ?? null,
          input.title,
          input.mediaType ?? null,
          input.chunks.length,
          effectiveVerified,
          effectiveSensitivity,
          effectiveExpiresAt,
          input.embedModel,
          input.embedGeneration,
        ],
      );

      // Ensure active_generation is bootstrapped if this is the first vector generation written.
      if (input.embedGeneration > 0 && input.embedDims >= 64) {
        await q.query(
          `INSERT INTO mb_context.context_index_state
             (tenant, active_generation, active_dims, active_model, updated_at)
           VALUES ($1, $2, $3, $4, now())
           ON CONFLICT (tenant) DO UPDATE SET
             active_generation = CASE WHEN mb_context.context_index_state.active_generation = 0 THEN EXCLUDED.active_generation ELSE mb_context.context_index_state.active_generation END,
             active_dims = CASE WHEN mb_context.context_index_state.active_generation = 0 THEN EXCLUDED.active_dims ELSE mb_context.context_index_state.active_dims END,
             active_model = CASE WHEN mb_context.context_index_state.active_generation = 0 THEN EXCLUDED.active_model ELSE mb_context.context_index_state.active_model END,
             updated_at = now()`,
          [input.tenant, input.embedGeneration, input.embedDims, input.embedModel],
        );
      }

      return { chunkCount: input.chunks.length };
    });
  }

  async deleteSource(tenant: string, scope: string, sourceKind: ContextSourceKind, sourceId: string): Promise<void> {
    await this.db.asTenant(tenant, async (q) => {
      await q.query(
        `DELETE FROM mb_context.context_chunks
         WHERE tenant = $1 AND scope = $2 AND source_kind = $3 AND source_id = $4`,
        [tenant, scope, sourceKind, sourceId],
      );
      await q.query(
        `UPDATE mb_context.indexed_sources
         SET status = 'deleted', chunk_count = 0, updated_at = now()
         WHERE tenant = $1 AND scope = $2 AND source_kind = $3 AND source_id = $4`,
        [tenant, scope, sourceKind, sourceId],
      );
    });
  }

  async search(input: ContextStoreSearchInput): Promise<ContextSearchResponse> {
    const { plan, query, queryEmbedding, modalities, allowedConnections, limit, mode, runId, turnSeq, rerank, departmentNames } = input;
    if (!plan.allowedScopes.length || !query.trim()) {
      return { hits: [], degraded: false, containsSharedContext: false };
    }
    const safeLimit = Math.max(1, Math.min(limit, 30));
    const excludeConfidential = Boolean(plan.excludeConfidential);
    const nowMs = Date.now();
    const normalizedAllowedConns = Array.from(
      new Set((allowedConnections ?? []).map(normalizeConnectionId).filter(Boolean)),
    );

    try {
      const state = await this.getIndexState(plan.tenant);
      const canVector = Boolean(
        queryEmbedding &&
          queryEmbedding.length >= 64 &&
          queryEmbedding.length <= 4000 &&
          state.activeGeneration > 0 &&
          state.activeDims === queryEmbedding.length,
      );

      const { candidates, degraded, degradedReason } = await this.db.asTenant(
        plan.tenant,
        async (q) => {
          const scopes = [...plan.allowedScopes];
          const modalityFilter = modalities?.length ? [...modalities] : null;
          const trimmedQuery = query.trim();
          const prefixQ = buildPrefixTsQuery(query);
          const ftsGenFilter = state.activeGeneration > 0 ? state.activeGeneration : null;

          // Resolve active shared grants + optional contextIds filter server-side
          const sharedGrants = await this.resolveSharedGrantsPg(q, plan.tenant, plan.targets);
          let filterGrants: ResolvedSourceGrant[] | null = null;
          if (plan.contextIds?.length) {
            filterGrants = await this.resolveFilteredContextGrantsPg(
              q,
              plan.tenant,
              plan.allowedScopes,
              sharedGrants,
              plan.contextIds,
            );
            if (!filterGrants.length) {
              const isDegraded = !canVector;
              return {
                candidates: [] as RankedSearchCandidate[],
                degraded: isDegraded,
                ...(isDegraded ? { degradedReason: state.activeGeneration === 0 ? "embeddings_disabled" : "lexical_only" } : {}),
              };
            }
          }

          type RankedRow = {
            row: StoredChunkRow;
            rankFts?: number;
            rankVec?: number;
            contextId?: string;
            shareId?: string;
          };
          const byId = new Map<number, RankedRow>();

          const runGrantQueries = async (grants: readonly ResolvedSourceGrant[]): Promise<void> => {
            if (!grants.length) return;
            const grantJson = JSON.stringify(
              grants.map((g) => ({
                ref_type: g.refType,
                ref_scope: g.refScope,
                ref_id: g.refId,
                version_id: g.versionId ?? null,
                context_id: g.contextId,
                share_id: g.shareId ?? null,
              })),
            );
            const gFts = await q.query<
              PgChunkRow & { fts_score: number; grant_context_id: string; grant_share_id: string | null }
            >(
              `SELECT c.id, c.scope, c.origin_thread_id, c.source_kind, c.source_id, c.version_id,
                      c.chunk_index, c.parent_id, c.modality, c.title, c.section_path, c.body, c.anchor,
                      c.verified, c.sensitivity, c.expires_at,
                      g.context_id AS grant_context_id, g.share_id AS grant_share_id,
                      (
                        2.0 * GREATEST(
                          ts_rank_cd(c.tsv_ru, websearch_to_tsquery('russian', $2)),
                          ts_rank_cd(c.tsv_en, websearch_to_tsquery('english', $2)),
                          ts_rank_cd(c.tsv_simple, websearch_to_tsquery('simple', $2)),
                          CASE WHEN $3::text IS NOT NULL THEN ts_rank_cd(c.tsv_simple, to_tsquery('simple', $3)) ELSE 0 END
                        )
                        + CASE WHEN c.title ILIKE '%' || $2 || '%' THEN 1.0 ELSE 0 END
                      ) AS fts_score
               FROM mb_context.context_chunks c
               JOIN jsonb_to_recordset($4::jsonb)
                 AS g(ref_type text, ref_scope text, ref_id text, version_id text, context_id text, share_id text)
                 ON c.scope = g.ref_scope
                AND ((g.version_id IS NOT NULL AND c.version_id = g.version_id) OR (g.version_id IS NULL AND c.is_current = true))
                AND (
                  (g.ref_type = 'file' AND c.source_id = g.ref_id)
                  OR (g.ref_type = 'prefix' AND c.source_id LIKE g.ref_id || '%')
                  OR (g.ref_type = 'thread' AND (c.source_id = 'thread:' || g.ref_id OR c.origin_thread_id = g.ref_id))
                  OR (g.ref_type = 'dataset' AND (c.source_id = 'dataset:' || g.ref_id OR c.source_id = g.ref_id))
                )
               WHERE c.tenant = $1
                 AND ($5::text[] IS NULL OR c.modality = ANY($5::text[]))
                 AND (g.version_id IS NOT NULL OR $6::int IS NULL OR c.embed_generation = $6 OR c.embed_generation = 0)
                 AND (c.source_kind <> 'connection' OR split_part(c.source_id, '/', 1) = ANY($7::text[]))
                 AND ($8::boolean = false OR c.sensitivity <> 'confidential')
                 AND (
                   c.tsv_ru @@ websearch_to_tsquery('russian', $2)
                   OR c.tsv_en @@ websearch_to_tsquery('english', $2)
                   OR c.tsv_simple @@ websearch_to_tsquery('simple', $2)
                   OR ($3::text IS NOT NULL AND c.tsv_simple @@ to_tsquery('simple', $3))
                   OR c.title ILIKE '%' || $2 || '%'
                 )
               ORDER BY fts_score DESC, c.id DESC
               LIMIT 40`,
              [plan.tenant, trimmedQuery, prefixQ, grantJson, modalityFilter, ftsGenFilter, normalizedAllowedConns, excludeConfidential],
            );
            gFts.rows.forEach((r, idx) => {
              const mapped = mapPgChunk(r);
              const existing = byId.get(mapped.id);
              if (existing) {
                existing.rankFts = existing.rankFts ? Math.min(existing.rankFts, idx + 1) : idx + 1;
                if (!existing.contextId) existing.contextId = r.grant_context_id;
                if (!existing.shareId && r.grant_share_id) existing.shareId = r.grant_share_id;
              } else {
                byId.set(mapped.id, {
                  row: mapped,
                  rankFts: idx + 1,
                  contextId: r.grant_context_id,
                  ...(r.grant_share_id ? { shareId: r.grant_share_id } : {}),
                });
              }
            });

            if (gFts.rows.length < safeLimit && trimmedQuery.length >= 3) {
              const remaining = safeLimit - gFts.rows.length;
              const excludeIds = Array.from(byId.keys());
              const gFallback = await q.query<
                PgChunkRow & { grant_context_id: string; grant_share_id: string | null }
              >(
                `SELECT c.id, c.scope, c.origin_thread_id, c.source_kind, c.source_id, c.version_id,
                        c.chunk_index, c.parent_id, c.modality, c.title, c.section_path, c.body, c.anchor,
                        c.verified, c.sensitivity, c.expires_at,
                        g.context_id AS grant_context_id, g.share_id AS grant_share_id
                 FROM mb_context.context_chunks c
                 JOIN jsonb_to_recordset($3::jsonb)
                   AS g(ref_type text, ref_scope text, ref_id text, version_id text, context_id text, share_id text)
                   ON c.scope = g.ref_scope
                  AND ((g.version_id IS NOT NULL AND c.version_id = g.version_id) OR (g.version_id IS NULL AND c.is_current = true))
                  AND (
                    (g.ref_type = 'file' AND c.source_id = g.ref_id)
                    OR (g.ref_type = 'prefix' AND c.source_id LIKE g.ref_id || '%')
                    OR (g.ref_type = 'thread' AND (c.source_id = 'thread:' || g.ref_id OR c.origin_thread_id = g.ref_id))
                    OR (g.ref_type = 'dataset' AND (c.source_id = 'dataset:' || g.ref_id OR c.source_id = g.ref_id))
                  )
                 WHERE c.tenant = $1
                   AND ($4::text[] IS NULL OR c.modality = ANY($4::text[]))
                   AND (g.version_id IS NOT NULL OR $5::int IS NULL OR c.embed_generation = $5 OR c.embed_generation = 0)
                   AND (c.source_kind <> 'connection' OR split_part(c.source_id, '/', 1) = ANY($6::text[]))
                   AND ($7::boolean = false OR c.sensitivity <> 'confidential')
                   AND c.id <> ALL($8::bigint[])
                   AND c.body ILIKE '%' || $2 || '%'
                 ORDER BY c.id DESC
                 LIMIT $9`,
                [
                  plan.tenant,
                  trimmedQuery,
                  grantJson,
                  modalityFilter,
                  ftsGenFilter,
                  normalizedAllowedConns,
                  excludeConfidential,
                  excludeIds,
                  remaining,
                ],
              );
              gFallback.rows.forEach((r, idx) => {
                const mapped = mapPgChunk(r);
                const rank = gFts.rows.length + idx + 1;
                const existing = byId.get(mapped.id);
                if (existing) {
                  existing.rankFts = existing.rankFts ? Math.min(existing.rankFts, rank) : rank;
                  if (!existing.contextId) existing.contextId = r.grant_context_id;
                  if (!existing.shareId && r.grant_share_id) existing.shareId = r.grant_share_id;
                } else {
                  byId.set(mapped.id, {
                    row: mapped,
                    rankFts: rank,
                    contextId: r.grant_context_id,
                    ...(r.grant_share_id ? { shareId: r.grant_share_id } : {}),
                  });
                }
              });
            }

            if (canVector && queryEmbedding && state.activeDims) {
              const dims = state.activeDims;
              const vecLit = formatHalfvecLiteral(queryEmbedding);
              const gVec = await q.query<
                PgChunkRow & { vec_dist: number; grant_context_id: string; grant_share_id: string | null }
              >(
                `SELECT c.id, c.scope, c.origin_thread_id, c.source_kind, c.source_id, c.version_id,
                        c.chunk_index, c.parent_id, c.modality, c.title, c.section_path, c.body, c.anchor,
                        c.verified, c.sensitivity, c.expires_at,
                        g.context_id AS grant_context_id, g.share_id AS grant_share_id,
                        ((c.embedding::halfvec(${dims})) <=> ($2::halfvec(${dims}))) AS vec_dist
                 FROM mb_context.context_chunks c
                 JOIN jsonb_to_recordset($3::jsonb)
                   AS g(ref_type text, ref_scope text, ref_id text, version_id text, context_id text, share_id text)
                   ON c.scope = g.ref_scope
                  AND ((g.version_id IS NOT NULL AND c.version_id = g.version_id) OR (g.version_id IS NULL AND c.is_current = true))
                  AND (
                    (g.ref_type = 'file' AND c.source_id = g.ref_id)
                    OR (g.ref_type = 'prefix' AND c.source_id LIKE g.ref_id || '%')
                    OR (g.ref_type = 'thread' AND (c.source_id = 'thread:' || g.ref_id OR c.origin_thread_id = g.ref_id))
                    OR (g.ref_type = 'dataset' AND (c.source_id = 'dataset:' || g.ref_id OR c.source_id = g.ref_id))
                  )
                 WHERE c.tenant = $1
                   AND c.embed_generation = $4
                   AND c.embedding IS NOT NULL
                   AND ($5::text[] IS NULL OR c.modality = ANY($5::text[]))
                   AND (c.source_kind <> 'connection' OR split_part(c.source_id, '/', 1) = ANY($6::text[]))
                   AND ($7::boolean = false OR c.sensitivity <> 'confidential')
                 ORDER BY (c.embedding::halfvec(${dims})) <=> ($2::halfvec(${dims})) ASC
                 LIMIT 40`,
                [plan.tenant, vecLit, grantJson, state.activeGeneration, modalityFilter, normalizedAllowedConns, excludeConfidential],
              );
              gVec.rows.forEach((r, idx) => {
                const mapped = mapPgChunk(r);
                const existing = byId.get(mapped.id);
                if (existing) {
                  existing.rankVec = existing.rankVec ? Math.min(existing.rankVec, idx + 1) : idx + 1;
                  if (!existing.contextId) existing.contextId = r.grant_context_id;
                  if (!existing.shareId && r.grant_share_id) existing.shareId = r.grant_share_id;
                } else {
                  byId.set(mapped.id, {
                    row: mapped,
                    rankVec: idx + 1,
                    contextId: r.grant_context_id,
                    ...(r.grant_share_id ? { shareId: r.grant_share_id } : {}),
                  });
                }
              });
            }
          };

          if (filterGrants) {
            await runGrantQueries(filterGrants);
          } else {
            // 1. Primary lexical retrieval (indexed tsvector ru/en/simple + pg_trgm title) across native scopes
            const ftsRows = await q.query<PgChunkRow & { fts_score: number }>(
              `SELECT id, scope, origin_thread_id, source_kind, source_id, version_id,
                      chunk_index, parent_id, modality, title, section_path, body, anchor,
                      verified, sensitivity, expires_at,
                      (
                        2.0 * GREATEST(
                          ts_rank_cd(tsv_ru, websearch_to_tsquery('russian', $2)),
                          ts_rank_cd(tsv_en, websearch_to_tsquery('english', $2)),
                          ts_rank_cd(tsv_simple, websearch_to_tsquery('simple', $2)),
                          CASE WHEN $3::text IS NOT NULL THEN ts_rank_cd(tsv_simple, to_tsquery('simple', $3)) ELSE 0 END
                        )
                        + CASE WHEN title ILIKE '%' || $2 || '%' THEN 1.0 ELSE 0 END
                      ) AS fts_score
               FROM mb_context.context_chunks
               WHERE tenant = $1
                 AND scope = ANY($4::text[])
                 AND is_current = true
                 AND ($5::text[] IS NULL OR modality = ANY($5::text[]))
                 AND ($6::int IS NULL OR embed_generation = $6 OR embed_generation = 0)
                 AND (source_kind <> 'connection' OR split_part(source_id, '/', 1) = ANY($7::text[]))
                 AND ($8::boolean = false OR sensitivity <> 'confidential')
                 AND (
                   tsv_ru @@ websearch_to_tsquery('russian', $2)
                   OR tsv_en @@ websearch_to_tsquery('english', $2)
                   OR tsv_simple @@ websearch_to_tsquery('simple', $2)
                   OR ($3::text IS NOT NULL AND tsv_simple @@ to_tsquery('simple', $3))
                   OR title ILIKE '%' || $2 || '%'
                 )
               ORDER BY fts_score DESC, id DESC
               LIMIT 40`,
              [plan.tenant, trimmedQuery, prefixQ, scopes, modalityFilter, ftsGenFilter, normalizedAllowedConns, excludeConfidential],
            );

            ftsRows.rows.forEach((r, idx) => {
              const mapped = mapPgChunk(r);
              byId.set(mapped.id, { row: mapped, rankFts: idx + 1 });
            });

            // 1b. Bounded body ILIKE fallback only when indexed FTS returned fewer than safeLimit hits
            if (ftsRows.rows.length < safeLimit && trimmedQuery.length >= 3) {
              const remaining = safeLimit - ftsRows.rows.length;
              const excludeIds = Array.from(byId.keys());
              const fbRows = await q.query<PgChunkRow>(
                `SELECT id, scope, origin_thread_id, source_kind, source_id, version_id,
                        chunk_index, parent_id, modality, title, section_path, body, anchor,
                        verified, sensitivity, expires_at
                 FROM mb_context.context_chunks
                 WHERE tenant = $1
                   AND scope = ANY($3::text[])
                   AND is_current = true
                   AND ($4::text[] IS NULL OR modality = ANY($4::text[]))
                   AND ($5::int IS NULL OR embed_generation = $5 OR embed_generation = 0)
                   AND (source_kind <> 'connection' OR split_part(source_id, '/', 1) = ANY($6::text[]))
                   AND ($7::boolean = false OR sensitivity <> 'confidential')
                   AND id <> ALL($8::bigint[])
                   AND body ILIKE '%' || $2 || '%'
                 ORDER BY id DESC
                 LIMIT $9`,
                [
                  plan.tenant,
                  trimmedQuery,
                  scopes,
                  modalityFilter,
                  ftsGenFilter,
                  normalizedAllowedConns,
                  excludeConfidential,
                  excludeIds,
                  remaining,
                ],
              );
              fbRows.rows.forEach((r, idx) => {
                const mapped = mapPgChunk(r);
                if (!byId.has(mapped.id)) {
                  byId.set(mapped.id, { row: mapped, rankFts: ftsRows.rows.length + idx + 1 });
                }
              });
            }

            // 2. Vector retrieval via pgvector halfvec (`hnsw` iterative_scan or `diskann` rescore) across native scopes
            let vecRows: (PgChunkRow & { vec_dist: number })[] = [];
            if (canVector && queryEmbedding && state.activeDims) {
              if (this.db.activeIndexProfile === "diskann") {
                await q.query("SET LOCAL diskann.query_rescore = 50");
              } else {
                await q.query("SET LOCAL hnsw.iterative_scan = relaxed_order");
              }
              const dims = state.activeDims;
              const vecLit = formatHalfvecLiteral(queryEmbedding);
              const vRes = await q.query<PgChunkRow & { vec_dist: number }>(
                `SELECT id, scope, origin_thread_id, source_kind, source_id, version_id,
                        chunk_index, parent_id, modality, title, section_path, body, anchor,
                        verified, sensitivity, expires_at,
                        ((embedding::halfvec(${dims})) <=> ($2::halfvec(${dims}))) AS vec_dist
                 FROM mb_context.context_chunks
                 WHERE tenant = $1
                   AND scope = ANY($3::text[])
                   AND is_current = true
                   AND embed_generation = $4
                   AND embedding IS NOT NULL
                   AND ($5::text[] IS NULL OR modality = ANY($5::text[]))
                   AND (source_kind <> 'connection' OR split_part(source_id, '/', 1) = ANY($6::text[]))
                   AND ($7::boolean = false OR sensitivity <> 'confidential')
                 ORDER BY (embedding::halfvec(${dims})) <=> ($2::halfvec(${dims})) ASC
                 LIMIT 40`,
                [plan.tenant, vecLit, scopes, state.activeGeneration, modalityFilter, normalizedAllowedConns, excludeConfidential],
              );
              vecRows = vRes.rows;
            }

            vecRows.forEach((r, idx) => {
              const mapped = mapPgChunk(r);
              const existing = byId.get(mapped.id);
              if (existing) existing.rankVec = idx + 1;
              else byId.set(mapped.id, { row: mapped, rankVec: idx + 1 });
            });

            // 3. Also query active shared grants (`live` + `snapshot`)
            if (sharedGrants.length > 0) {
              await runGrantQueries(sharedGrants);
            }
          }

          // 4. Reciprocal Rank Fusion (RRF) + level weights + verified (+0.20) / expired (-0.30)
          const sortedCandidates: RankedSearchCandidate[] = Array.from(byId.values())
            .map(({ row, rankFts, rankVec, contextId, shareId }) => {
              const rrf = (rankFts ? 1 / (60 + rankFts) : 0) + (rankVec ? 1 / (60 + rankVec) : 0);
              const baseWeight = scopeLevelWeight(row.scope, row.originThreadId, plan.threadId);
              const weight = shareId ? Math.max(baseWeight, SHARED_CONTEXT_WEIGHT) : baseWeight;
              const { bonus } = computeCurationAdjustment(row.verified, row.expiresAt, nowMs);
              return { row, score: rrf * weight + bonus, weight, bonus, contextId, shareId };
            })
            .sort((a, b) => b.score - a.score);

          const isDegraded = !canVector;
          return {
            candidates: sortedCandidates,
            degraded: isDegraded,
            ...(isDegraded ? { degradedReason: state.activeGeneration === 0 ? "embeddings_disabled" : "lexical_only" } : {}),
          };
        },
        { readOnly: true },
      );

      // 5. Optional reranker outside the PG transaction (over top-25 RRF candidates)
      const { items: finalRanked, reranked } = await applyOptionalRerank(query, candidates, safeLimit, rerank);
      const hits = finalRanked.map((item, idx) =>
        toSearchHit(item.row, idx, item.score, {
          ...(item.contextId ? { contextId: item.contextId } : {}),
          ...(item.shareId ? { shareId: item.shareId } : {}),
          ...(departmentNames ? { departmentNames } : {}),
          nowMs,
        }),
      );

      // Best-effort retrieval audit log (IDs only, no text)
      if (runId) {
        await this.db
          .asTenant(plan.tenant, async (q) => {
            await q.query(
              `INSERT INTO mb_context.retrieval_log (tenant, run_id, turn_seq, mode, scopes, chunk_ids, degraded)
               VALUES ($1, $2, $3, $4, $5::text[], $6::bigint[], $7)`,
              [
                plan.tenant,
                runId,
                turnSeq ?? 0,
                mode,
                [...plan.allowedScopes],
                hits.map((h) => h.chunkId),
                degraded,
              ],
            );
          })
          .catch(() => undefined);
      }

      return {
        hits,
        degraded,
        ...(degradedReason ? { degradedReason } : {}),
        ...(state.activeGeneration > 0 ? { generation: state.activeGeneration } : {}),
        ...(rerank ? { reranked } : {}),
        containsSharedContext: hits.some((h) => Boolean(h.shareId) || isSharedOrOrgScope(h.scope)),
      };
    } catch {
      // Graceful degradation to `search_documents` on MB_SPACE_DB if Context DB is unreachable or timed out
      if (this.fallbackSearch) {
        const fb = await this.fallbackSearch.search({
          tenant: plan.tenant,
          allowedScopes: plan.allowedScopes,
          query,
          limit: safeLimit,
          offset: 0,
        });
        const hits: ContextSearchHit[] = fb.hits.map((h, idx) => {
          const scope = h.scope === "space" && h.spaceId ? `shared:${h.spaceId}` : plan.primaryScope;
          const anchor: ContextAnchor = h.filePath
            ? { kind: "doc", quote: h.snippet.slice(0, 200) }
            : {
                kind: "message",
                messageId: h.messageId ?? h.id,
                ...(h.threadId ? { threadId: h.threadId } : {}),
                ...(h.conversationId ? { conversationId: h.conversationId } : {}),
                ...(h.seq ? { seq: h.seq } : {}),
              };
          return {
            chunkId: 0,
            citationId: `S${idx + 1}`,
            sourceKind: h.filePath ? "file" : "thread",
            sourceId: h.filePath ?? h.messageId ?? h.id,
            scope,
            ...(h.spaceId ? { spaceId: h.spaceId } : {}),
            ...(h.filePath ? { filePath: h.filePath } : {}),
            modality: "text",
            title: h.title,
            sectionPath: "",
            snippet: h.snippet,
            anchor,
            score: h.score,
            verified: false,
            untrusted: true,
          };
        });
        return {
          hits,
          degraded: true,
          degradedReason: "context_db_unavailable",
          containsSharedContext: hits.some((h) => isSharedOrOrgScope(h.scope)),
        };
      }
      return {
        hits: [],
        degraded: true,
        degradedReason: "context_db_unavailable",
        containsSharedContext: false,
      };
    }
  }

  async readSourceChunks(
    tenant: string,
    allowedScopes: readonly string[],
    sourceId: string,
    opts?: {
      scope?: string;
      versionId?: string;
      plan?: EffectiveContextPlan;
      anchor?: ContextAnchor;
      expandSiblings?: boolean;
      limit?: number;
    },
  ): Promise<StoredChunkRow[]> {
    const limit = Math.max(1, Math.min(opts?.limit ?? 12, 40));
    const state = await this.getIndexState(tenant);

    return this.db.asTenant(
      tenant,
      async (q) => {
        const directAllowed = opts?.scope ? allowedScopes.includes(opts.scope) : allowedScopes.length > 0;
        let queryScopes: string[] = [];
        let pinnedVersion: string | undefined = opts?.versionId;

        if (directAllowed && (!opts?.scope || allowedScopes.includes(opts.scope))) {
          queryScopes = opts?.scope ? [opts.scope] : [...allowedScopes];
        }

        // Also check active shared grants (handles both cross-scope reads and snapshot-pinned versions)
        if (opts?.plan?.targets.length) {
          const grants = await this.resolveSharedGrantsPg(q, tenant, opts.plan.targets);
          const matching = grants.filter((g) => {
            if (opts.scope && g.refScope !== opts.scope) return false;
            if (opts.versionId && g.versionId && g.versionId !== opts.versionId) return false;
            return (
              (g.refType === "file" && g.refId === sourceId) ||
              (g.refType === "prefix" && sourceId.startsWith(g.refId)) ||
              (g.refType === "thread" && (sourceId === `thread:${g.refId}` || sourceId === g.refId)) ||
              (g.refType === "dataset" && (sourceId === `dataset:${g.refId}` || sourceId === g.refId))
            );
          });
          if (matching.length > 0) {
            const first = matching[0]!;
            if (!queryScopes.includes(first.refScope)) {
              queryScopes.push(first.refScope);
            }
            if (!directAllowed && first.versionId) {
              pinnedVersion = first.versionId;
            } else if (!pinnedVersion && first.versionId) {
              pinnedVersion = first.versionId;
            }
          }
        }

        if (!queryScopes.length) return [];

        const excludeConfidential = Boolean(opts?.plan?.excludeConfidential);
        const res = pinnedVersion
          ? await q.query<PgChunkRow>(
              `SELECT id, scope, origin_thread_id, source_kind, source_id, version_id,
                      chunk_index, parent_id, modality, title, section_path, body, anchor,
                      verified, sensitivity, expires_at
               FROM mb_context.context_chunks
               WHERE tenant = $1
                 AND scope = ANY($2::text[])
                 AND source_id = $3
                 AND version_id = $4
                 AND ($5::boolean = false OR sensitivity <> 'confidential')
               ORDER BY chunk_index ASC`,
              [tenant, queryScopes, sourceId, pinnedVersion, excludeConfidential],
            )
          : await q.query<PgChunkRow>(
              `SELECT id, scope, origin_thread_id, source_kind, source_id, version_id,
                      chunk_index, parent_id, modality, title, section_path, body, anchor,
                      verified, sensitivity, expires_at
               FROM mb_context.context_chunks
               WHERE tenant = $1
                 AND scope = ANY($2::text[])
                 AND source_id = $3
                 AND is_current = true
                 AND ($4::int = 0 OR embed_generation = $4 OR embed_generation = 0)
                 AND ($5::boolean = false OR sensitivity <> 'confidential')
               ORDER BY chunk_index ASC`,
              [tenant, queryScopes, sourceId, state.activeGeneration, excludeConfidential],
            );
        const all = res.rows.map(mapPgChunk);
        return filterChunksByAnchor(all, opts?.anchor, opts?.expandSiblings ?? true, limit);
      },
      { readOnly: true },
    );
  }

  // --- Stage 3: Named Contexts & Live/Snapshot Sharing (PostgreSQL) --------------------------

  private async isVersionPinnedPg(
    q: pg.PoolClient,
    tenant: string,
    scope: string,
    sourceId: string,
    versionId: string,
  ): Promise<boolean> {
    const mem = await q.query(
      `SELECT 1 FROM mb_context.context_members m
       JOIN mb_context.contexts c ON c.tenant = m.tenant AND c.id = m.context_id AND c.archived_at IS NULL
       WHERE m.tenant = $1 AND m.ref_scope = $2 AND m.ref_id = $3 AND m.pinned_version = $4
       LIMIT 1`,
      [tenant, scope, sourceId, versionId],
    );
    if (mem.rows.length > 0) return true;
    const snap = await q.query(
      `SELECT 1
       FROM mb_context.context_shares sh
       JOIN mb_context.context_snapshots sn ON sn.tenant = sh.tenant AND sn.id = sh.snapshot_id
       WHERE sh.tenant = $1
         AND sh.mode = 'snapshot'
         AND sh.revoked_at IS NULL
         AND (sh.expires_at IS NULL OR sh.expires_at > now())
         AND sn.members_json @> $2::jsonb
       LIMIT 1`,
      [tenant, JSON.stringify([{ refScope: scope, refId: sourceId, versionId }])],
    );
    return snap.rows.length > 0;
  }

  private async expandContextMembersBatchPg(
    q: pg.PoolClient,
    tenant: string,
    roots: readonly { readonly contextId: string; readonly shareId?: string }[],
  ): Promise<ResolvedSourceGrant[]> {
    if (!roots.length) return [];
    const rootsJson = JSON.stringify(
      roots.map((r) => ({ context_id: r.contextId, share_id: r.shareId ?? null })),
    );
    const res = await q.query<{
      root_context_id: string;
      share_id: string | null;
      ref_type: "file" | "prefix" | "thread" | "dataset";
      ref_scope: string;
      ref_id: string;
      pinned_version: string | null;
    }>(
      `WITH RECURSIVE roots AS (
         SELECT DISTINCT r.context_id AS root_context_id, r.share_id
         FROM jsonb_to_recordset($2::jsonb) AS r(context_id text, share_id text)
       ),
       tree AS (
         SELECT r.root_context_id, r.share_id, m.context_id, m.ref_type, m.ref_scope, m.ref_id, m.pinned_version,
                0 AS depth, ARRAY[m.context_id]::text[] AS path
         FROM roots r
         JOIN mb_context.contexts ctx ON ctx.tenant = $1 AND ctx.id = r.root_context_id AND ctx.archived_at IS NULL
         JOIN mb_context.context_members m ON m.tenant = $1 AND m.context_id = ctx.id
         UNION ALL
         SELECT t.root_context_id, t.share_id, m2.context_id, m2.ref_type, m2.ref_scope, m2.ref_id,
                COALESCE(m2.pinned_version, t.pinned_version),
                t.depth + 1, t.path || m2.context_id
         FROM tree t
         JOIN mb_context.contexts c2 ON c2.tenant = $1 AND c2.id = t.ref_id AND c2.archived_at IS NULL
         JOIN mb_context.context_members m2 ON m2.tenant = $1 AND m2.context_id = c2.id
         WHERE t.ref_type = 'context'
           AND t.depth < ${MAX_CONTEXT_NESTING_DEPTH}
           AND NOT (m2.context_id = ANY(t.path))
       )
       SELECT DISTINCT root_context_id, share_id, ref_type, ref_scope, ref_id, pinned_version
       FROM tree
       WHERE ref_type IN ('file', 'prefix', 'thread', 'dataset')`,
      [tenant, rootsJson],
    );
    return res.rows.map((r) => ({
      contextId: r.root_context_id,
      ...(r.share_id ? { shareId: r.share_id } : {}),
      refType: r.ref_type,
      refScope: r.ref_scope,
      refId: r.ref_id,
      ...(r.pinned_version ? { versionId: r.pinned_version } : {}),
    }));
  }

  private async expandContextMembersPg(
    q: pg.PoolClient,
    tenant: string,
    contextId: string,
    shareId?: string,
  ): Promise<ResolvedSourceGrant[]> {
    return this.expandContextMembersBatchPg(q, tenant, [{ contextId, ...(shareId ? { shareId } : {}) }]);
  }

  private async resolveSharedGrantsPg(
    q: pg.PoolClient,
    tenant: string,
    targets: readonly ShareTargetPair[],
  ): Promise<ResolvedSourceGrant[]> {
    if (!targets.length) return [];
    const targetsJson = JSON.stringify(targets.map((t) => ({ target_type: t.targetType, target_id: t.targetId })));
    const sharesRes = await q.query<{
      id: string;
      context_id: string;
      mode: ContextShareMode;
      snapshot_id: string | null;
      members_json: ContextSnapshotMember[] | null;
    }>(
      `SELECT sh.id, sh.context_id, sh.mode, sh.snapshot_id, sn.members_json
       FROM mb_context.context_shares sh
       JOIN mb_context.contexts ctx ON ctx.tenant = sh.tenant AND ctx.id = sh.context_id AND ctx.archived_at IS NULL
       JOIN jsonb_to_recordset($2::jsonb) AS tgt(target_type text, target_id text)
         ON sh.target_type = tgt.target_type AND sh.target_id = tgt.target_id
       LEFT JOIN mb_context.context_snapshots sn ON sn.tenant = sh.tenant AND sn.id = sh.snapshot_id
       WHERE sh.tenant = $1
         AND sh.revoked_at IS NULL
         AND (sh.expires_at IS NULL OR sh.expires_at > now())`,
      [tenant, targetsJson],
    );
    const grants: ResolvedSourceGrant[] = [];
    const liveRoots: Array<{ contextId: string; shareId: string }> = [];
    for (const sh of sharesRes.rows) {
      if (sh.mode === "snapshot") {
        const snapMembers = Array.isArray(sh.members_json) ? sh.members_json : [];
        for (const m of snapMembers) {
          if (m.refType === "file" || m.refType === "prefix" || m.refType === "thread" || m.refType === "dataset") {
            grants.push({
              contextId: sh.context_id,
              shareId: sh.id,
              refType: m.refType,
              refScope: m.refScope,
              refId: m.refId,
              ...(m.versionId ? { versionId: m.versionId } : {}),
            });
          }
        }
      } else {
        liveRoots.push({ contextId: sh.context_id, shareId: sh.id });
      }
    }
    if (liveRoots.length > 0) {
      const expanded = await this.expandContextMembersBatchPg(q, tenant, liveRoots);
      grants.push(...expanded);
    }
    return grants;
  }

  private async resolveFilteredContextGrantsPg(
    q: pg.PoolClient,
    tenant: string,
    allowedScopes: readonly string[],
    sharedGrants: readonly ResolvedSourceGrant[],
    contextIds: readonly string[],
  ): Promise<ResolvedSourceGrant[]> {
    const wanted = new Set(contextIds);
    const out: ResolvedSourceGrant[] = [];
    for (const g of sharedGrants) {
      if (wanted.has(g.contextId)) out.push(g);
    }
    const owned = await q.query<{ id: string }>(
      `SELECT id FROM mb_context.contexts
       WHERE tenant = $1 AND scope_id = ANY($2::text[]) AND id = ANY($3::text[]) AND archived_at IS NULL`,
      [tenant, [...allowedScopes], [...wanted]],
    );
    if (owned.rows.length > 0) {
      const expanded = await this.expandContextMembersBatchPg(
        q,
        tenant,
        owned.rows.map((row) => ({ contextId: row.id })),
      );
      out.push(...expanded);
    }
    return out;
  }

  async listContexts(
    tenant: string,
    opts: {
      scopeId: string;
      allowedScopes?: readonly string[];
      targets: readonly ShareTargetPair[];
      includeShared?: boolean;
      includeOrg?: boolean;
      departmentNames?: ReadonlyMap<number, string>;
    },
  ): Promise<NamedContextSummary[]> {
    return this.db.asTenant(
      tenant,
      async (q) => {
        const ownRes = await q.query<PgContextRow>(
          `SELECT c.*,
                  (SELECT count(*) FROM mb_context.context_members m WHERE m.tenant = c.tenant AND m.context_id = c.id) AS member_count,
                  (SELECT count(*) FROM mb_context.context_shares s
                   WHERE s.tenant = c.tenant AND s.context_id = c.id AND s.revoked_at IS NULL
                     AND (s.expires_at IS NULL OR s.expires_at > now())) AS share_count
           FROM mb_context.contexts c
           WHERE c.tenant = $1 AND c.scope_id = $2 AND c.archived_at IS NULL
           ORDER BY c.updated_at DESC`,
          [tenant, opts.scopeId],
        );
        const list = ownRes.rows.map((r) => mapPgContextSummary(r, undefined, opts.departmentNames));
        const seen = new Set(list.map((c) => c.id));

        const orgScopes = (opts.allowedScopes ?? []).filter((s) => isOrgScope(s) && s !== opts.scopeId);
        if (opts.includeOrg !== false && orgScopes.length > 0) {
          const orgRes = await q.query<PgContextRow>(
            `SELECT c.*,
                    (SELECT count(*) FROM mb_context.context_members m WHERE m.tenant = c.tenant AND m.context_id = c.id) AS member_count,
                    0 AS share_count
             FROM mb_context.contexts c
             WHERE c.tenant = $1
               AND c.scope_id = ANY($2::text[])
               AND c.level IN ('department', 'company')
               AND c.archived_at IS NULL
             ORDER BY c.verified DESC, c.updated_at DESC`,
            [tenant, orgScopes],
          );
          for (const r of orgRes.rows) {
            if (seen.has(r.id)) continue;
            seen.add(r.id);
            list.push(mapPgContextSummary(r, undefined, opts.departmentNames));
          }
        }

        if (opts.includeShared !== false && opts.targets.length > 0) {
          const targetsJson = JSON.stringify(opts.targets.map((t) => ({ target_type: t.targetType, target_id: t.targetId })));
          const sharedRes = await q.query<
            PgContextRow & {
              share_id: string;
              share_mode: ContextShareMode;
              share_snapshot_id: string | null;
              share_snapshot_at: Date | string | null;
              share_target_type: ContextShareRecord["targetType"];
              share_target_id: string;
              share_granted_by: string;
              share_expires_at: Date | string | null;
              snap_member_count: string | number | null;
            }
          >(
            `SELECT c.*,
                    (SELECT count(*) FROM mb_context.context_members m WHERE m.tenant = c.tenant AND m.context_id = c.id) AS member_count,
                    0 AS share_count,
                    sh.id AS share_id, sh.mode AS share_mode, sh.snapshot_id AS share_snapshot_id,
                    sn.created_at AS share_snapshot_at, sh.target_type AS share_target_type,
                    sh.target_id AS share_target_id, sh.granted_by AS share_granted_by, sh.expires_at AS share_expires_at,
                    CASE WHEN sn.members_json IS NOT NULL THEN jsonb_array_length(sn.members_json) ELSE NULL END AS snap_member_count
             FROM mb_context.context_shares sh
             JOIN mb_context.contexts c ON c.tenant = sh.tenant AND c.id = sh.context_id AND c.archived_at IS NULL
             JOIN jsonb_to_recordset($2::jsonb) AS tgt(target_type text, target_id text)
               ON sh.target_type = tgt.target_type AND sh.target_id = tgt.target_id
             LEFT JOIN mb_context.context_snapshots sn ON sn.tenant = sh.tenant AND sn.id = sh.snapshot_id
             WHERE sh.tenant = $1
               AND sh.revoked_at IS NULL
               AND (sh.expires_at IS NULL OR sh.expires_at > now())
             ORDER BY sh.created_at DESC`,
            [tenant, targetsJson],
          );
          for (const r of sharedRes.rows) {
            if (seen.has(r.id)) continue;
            seen.add(r.id);
            const sharedVia: SharedViaInfo = {
              shareId: r.share_id,
              mode: r.share_mode,
              ...(r.share_snapshot_id ? { snapshotId: r.share_snapshot_id } : {}),
              ...(r.share_snapshot_at ? { snapshotAt: isoStr(r.share_snapshot_at) } : {}),
              targetType: r.share_target_type,
              targetId: r.share_target_id,
              grantedBy: r.share_granted_by,
              ...(r.share_expires_at ? { expiresAt: isoStr(r.share_expires_at) } : {}),
            };
            const effectiveRow =
              r.share_mode === "snapshot" && r.snap_member_count !== null
                ? { ...r, member_count: r.snap_member_count }
                : r;
            list.push(mapPgContextSummary(effectiveRow, sharedVia, opts.departmentNames));
          }
        }
        return list;
      },
      { readOnly: true },
    );
  }

  async getContext(
    tenant: string,
    contextId: string,
    opts: {
      scopeId: string;
      allowedScopes?: readonly string[];
      targets: readonly ShareTargetPair[];
      departmentNames?: ReadonlyMap<number, string>;
    },
  ): Promise<NamedContextDetail | null> {
    return this.db.asTenant(
      tenant,
      async (q) => {
        const ctxRes = await q.query<PgContextRow>(
          `SELECT c.*,
                  (SELECT count(*) FROM mb_context.context_members m WHERE m.tenant = c.tenant AND m.context_id = c.id) AS member_count,
                  (SELECT count(*) FROM mb_context.context_shares s
                   WHERE s.tenant = c.tenant AND s.context_id = c.id AND s.revoked_at IS NULL
                     AND (s.expires_at IS NULL OR s.expires_at > now())) AS share_count
           FROM mb_context.contexts c
           WHERE c.tenant = $1 AND c.id = $2 AND c.archived_at IS NULL`,
          [tenant, contextId],
        );
        const row = ctxRes.rows[0];
        if (!row) return null;

        const isOwnerScope = row.scope_id === opts.scopeId;
        if (isOwnerScope) {
          const memRes = await q.query<PgMemberRow>(
            `SELECT ref_type, ref_scope, ref_id, pinned_version, label, added_by, added_at
             FROM mb_context.context_members
             WHERE tenant = $1 AND context_id = $2
             ORDER BY added_at ASC`,
            [tenant, contextId],
          );
          const shRes = await q.query<PgShareRow>(
            `SELECT sh.*, sn.created_at AS snapshot_at
             FROM mb_context.context_shares sh
             LEFT JOIN mb_context.context_snapshots sn ON sn.tenant = sh.tenant AND sn.id = sh.snapshot_id
             WHERE sh.tenant = $1 AND sh.context_id = $2 AND sh.revoked_at IS NULL
               AND (sh.expires_at IS NULL OR sh.expires_at > now())
             ORDER BY sh.created_at DESC`,
            [tenant, contextId],
          );
          return {
            ...mapPgContextSummary(row, undefined, opts.departmentNames),
            members: memRes.rows.map(mapPgMember),
            shares: shRes.rows.map(mapPgShare),
            readOnly: row.level === "department" || row.level === "company",
          };
        }

        const isAllowedOrg =
          (row.level === "department" || row.level === "company") &&
          Boolean(opts.allowedScopes?.includes(row.scope_id));
        if (isAllowedOrg) {
          const memRes = await q.query<PgMemberRow>(
            `SELECT ref_type, ref_scope, ref_id, pinned_version, label, added_by, added_at
             FROM mb_context.context_members
             WHERE tenant = $1 AND context_id = $2
             ORDER BY added_at ASC`,
            [tenant, contextId],
          );
          return {
            ...mapPgContextSummary({ ...row, share_count: 0 }, undefined, opts.departmentNames),
            members: memRes.rows.map(mapPgMember),
            readOnly: true,
          };
        }

        if (!opts.targets.length) return null;
        const targetsJson = JSON.stringify(opts.targets.map((t) => ({ target_type: t.targetType, target_id: t.targetId })));
        const shRes = await q.query<PgShareRow & { members_json: ContextSnapshotMember[] | null }>(
          `SELECT sh.*, sn.created_at AS snapshot_at, sn.members_json
           FROM mb_context.context_shares sh
           JOIN jsonb_to_recordset($3::jsonb) AS tgt(target_type text, target_id text)
             ON sh.target_type = tgt.target_type AND sh.target_id = tgt.target_id
           LEFT JOIN mb_context.context_snapshots sn ON sn.tenant = sh.tenant AND sn.id = sh.snapshot_id
           WHERE sh.tenant = $1 AND sh.context_id = $2
             AND sh.revoked_at IS NULL
             AND (sh.expires_at IS NULL OR sh.expires_at > now())
           ORDER BY sh.created_at DESC
           LIMIT 1`,
          [tenant, contextId, targetsJson],
        );
        const share = shRes.rows[0];
        if (!share) return null;

        const sharedVia: SharedViaInfo = {
          shareId: share.id,
          mode: share.mode,
          ...(share.snapshot_id ? { snapshotId: share.snapshot_id } : {}),
          ...(share.snapshot_at ? { snapshotAt: isoStr(share.snapshot_at) } : {}),
          targetType: share.target_type,
          targetId: share.target_id,
          grantedBy: share.granted_by,
          ...(share.expires_at ? { expiresAt: isoStr(share.expires_at) } : {}),
        };
        let members: ContextMember[];
        if (share.mode === "snapshot") {
          const snapMembers = Array.isArray(share.members_json) ? share.members_json : [];
          const snapAt = share.snapshot_at ? isoStr(share.snapshot_at) : isoStr(share.created_at);
          members = snapMembers.map((m) => ({
            refType: m.refType,
            refScope: m.refScope,
            refId: m.refId,
            ...(m.versionId ? { pinnedVersion: m.versionId } : {}),
            ...(m.label ? { label: m.label } : {}),
            addedBy: share.granted_by,
            addedAt: snapAt,
          }));
        } else {
          const memRes = await q.query<PgMemberRow>(
            `SELECT ref_type, ref_scope, ref_id, pinned_version, label, added_by, added_at
             FROM mb_context.context_members
             WHERE tenant = $1 AND context_id = $2
             ORDER BY added_at ASC`,
            [tenant, contextId],
          );
          members = memRes.rows.map(mapPgMember);
        }
        return {
          ...mapPgContextSummary({ ...row, member_count: members.length, share_count: 0 }, sharedVia, opts.departmentNames),
          members,
          readOnly: true,
        };
      },
      { readOnly: true },
    );
  }

  async createContext(tenant: string, input: CreateContextStoreInput): Promise<NamedContextDetail> {
    const id = newNamedContextId();
    const level = input.level ?? levelForScope(input.scopeId, input.threadId);
    return this.db.asTenant(tenant, async (q) => {
      const res = await q.query<PgContextRow>(
        `INSERT INTO mb_context.contexts
           (tenant, id, level, scope_id, thread_id, name, description, rules, is_default, verified, sensitivity, expires_at, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12::timestamptz, $13)
         RETURNING *`,
        [
          tenant,
          id,
          level,
          input.scopeId,
          input.threadId ?? null,
          input.name.trim(),
          input.description ?? "",
          JSON.stringify(input.rules ?? {}),
          Boolean(input.isDefault),
          Boolean(input.verified),
          input.sensitivity ?? "internal",
          input.expiresAt ?? null,
          input.createdBy,
        ],
      );
      const members: ContextMember[] = [];
      for (const m of input.members ?? []) {
        const refScope = m.refScope ?? input.scopeId;
        const mr = await q.query<PgMemberRow>(
          `INSERT INTO mb_context.context_members (tenant, context_id, ref_type, ref_scope, ref_id, pinned_version, label, added_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (tenant, context_id, ref_type, ref_scope, ref_id) DO UPDATE SET
             pinned_version = COALESCE(EXCLUDED.pinned_version, mb_context.context_members.pinned_version),
             label = COALESCE(EXCLUDED.label, mb_context.context_members.label)
           RETURNING ref_type, ref_scope, ref_id, pinned_version, label, added_by, added_at`,
          [tenant, id, m.refType, refScope, m.refId, m.pinnedVersion ?? null, m.label ?? null, input.createdBy],
        );
        if (mr.rows[0]) members.push(mapPgMember(mr.rows[0]));
      }
      return {
        ...mapPgContextSummary({ ...res.rows[0]!, member_count: members.length, share_count: 0 }),
        members,
        shares: [],
        readOnly: level === "department" || level === "company",
      };
    });
  }

  async updateContext(
    tenant: string,
    contextId: string,
    scopeId: string,
    patch: { name?: string; description?: string; archive?: boolean },
  ): Promise<NamedContextSummary | null> {
    return this.db.asTenant(tenant, async (q) => {
      const res = await q.query<PgContextRow>(
        `UPDATE mb_context.contexts
         SET name = COALESCE($4, name),
             description = COALESCE($5, description),
             archived_at = CASE WHEN $6::boolean = true THEN now() WHEN $6::boolean = false THEN NULL ELSE archived_at END,
             updated_at = now()
         WHERE tenant = $1 AND id = $2 AND scope_id = $3
         RETURNING *,
           (SELECT count(*) FROM mb_context.context_members m WHERE m.tenant = mb_context.contexts.tenant AND m.context_id = mb_context.contexts.id) AS member_count,
           (SELECT count(*) FROM mb_context.context_shares s
            WHERE s.tenant = mb_context.contexts.tenant AND s.context_id = mb_context.contexts.id AND s.revoked_at IS NULL
              AND (s.expires_at IS NULL OR s.expires_at > now())) AS share_count`,
        [tenant, contextId, scopeId, patch.name?.trim() ?? null, patch.description ?? null, patch.archive ?? null],
      );
      return res.rows[0] ? mapPgContextSummary(res.rows[0]) : null;
    });
  }

  async addContextMembers(
    tenant: string,
    contextId: string,
    scopeId: string,
    addedBy: string,
    members: readonly ContextMemberInput[],
  ): Promise<ContextMember[] | null> {
    return this.db.asTenant(tenant, async (q) => {
      const exists = await q.query(
        `SELECT 1 FROM mb_context.contexts WHERE tenant = $1 AND id = $2 AND scope_id = $3 AND archived_at IS NULL`,
        [tenant, contextId, scopeId],
      );
      if (!exists.rows.length) return null;
      for (const m of members) {
        const refScope = m.refScope ?? scopeId;
        await q.query(
          `INSERT INTO mb_context.context_members (tenant, context_id, ref_type, ref_scope, ref_id, pinned_version, label, added_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (tenant, context_id, ref_type, ref_scope, ref_id) DO UPDATE SET
             pinned_version = COALESCE(EXCLUDED.pinned_version, mb_context.context_members.pinned_version),
             label = COALESCE(EXCLUDED.label, mb_context.context_members.label)`,
          [tenant, contextId, m.refType, refScope, m.refId, m.pinnedVersion ?? null, m.label ?? null, addedBy],
        );
      }
      await q.query(`UPDATE mb_context.contexts SET updated_at = now() WHERE tenant = $1 AND id = $2`, [tenant, contextId]);
      const memRes = await q.query<PgMemberRow>(
        `SELECT ref_type, ref_scope, ref_id, pinned_version, label, added_by, added_at
         FROM mb_context.context_members
         WHERE tenant = $1 AND context_id = $2
         ORDER BY added_at ASC`,
        [tenant, contextId],
      );
      return memRes.rows.map(mapPgMember);
    });
  }

  async removeContextMember(
    tenant: string,
    contextId: string,
    scopeId: string,
    member: { refType: ContextMemberRefType; refScope: string; refId: string },
  ): Promise<ContextMember[] | null> {
    return this.db.asTenant(tenant, async (q) => {
      const exists = await q.query(
        `SELECT 1 FROM mb_context.contexts WHERE tenant = $1 AND id = $2 AND scope_id = $3 AND archived_at IS NULL`,
        [tenant, contextId, scopeId],
      );
      if (!exists.rows.length) return null;
      await q.query(
        `DELETE FROM mb_context.context_members
         WHERE tenant = $1 AND context_id = $2 AND ref_type = $3 AND ref_scope = $4 AND ref_id = $5`,
        [tenant, contextId, member.refType, member.refScope, member.refId],
      );
      await q.query(`UPDATE mb_context.contexts SET updated_at = now() WHERE tenant = $1 AND id = $2`, [tenant, contextId]);
      const memRes = await q.query<PgMemberRow>(
        `SELECT ref_type, ref_scope, ref_id, pinned_version, label, added_by, added_at
         FROM mb_context.context_members
         WHERE tenant = $1 AND context_id = $2
         ORDER BY added_at ASC`,
        [tenant, contextId],
      );
      return memRes.rows.map(mapPgMember);
    });
  }

  async shareContext(
    tenant: string,
    contextId: string,
    scopeId: string,
    grantedBy: string,
    input: ShareContextRequest,
  ): Promise<ContextShareRecord | null> {
    return this.db.asTenant(tenant, async (q) => {
      const ctxRes = await q.query<{ id: string }>(
        `SELECT id FROM mb_context.contexts WHERE tenant = $1 AND id = $2 AND scope_id = $3 AND archived_at IS NULL`,
        [tenant, contextId, scopeId],
      );
      if (!ctxRes.rows.length) return null;

      let snapshotId: string | null = null;
      let snapshotAt: Date | string | null = null;

      if (input.mode === "snapshot") {
        const expanded = await this.expandContextMembersPg(q, tenant, contextId);
        const snapMembers: ContextSnapshotMember[] = [];
        const dedup = new Set<string>();

        for (const g of expanded) {
          if (g.refType === "file") {
            const src = await q.query<{ version_id: string; sha256: string | null; title: string }>(
              `SELECT version_id, sha256, title FROM mb_context.indexed_sources
               WHERE tenant = $1 AND scope = $2 AND source_id = $3 AND status <> 'deleted'
               ORDER BY updated_at DESC LIMIT 1`,
              [tenant, g.refScope, g.refId],
            );
            const ver = g.versionId ?? src.rows[0]?.version_id;
            const sha = src.rows[0]?.sha256 ?? undefined;
            const key = `file\0${g.refScope}\0${g.refId}\0${ver ?? ""}`;
            if (!dedup.has(key)) {
              dedup.add(key);
              snapMembers.push({
                refType: "file",
                refScope: g.refScope,
                refId: g.refId,
                ...(ver ? { versionId: ver } : {}),
                ...(sha ? { sha256: sha } : {}),
                ...(src.rows[0]?.title ? { label: src.rows[0].title } : {}),
              });
            }
          } else if (g.refType === "prefix") {
            const srcs = await q.query<{ source_id: string; version_id: string; sha256: string | null; title: string }>(
              `SELECT source_id, version_id, sha256, title FROM mb_context.indexed_sources
               WHERE tenant = $1 AND scope = $2 AND source_id LIKE $3 AND status <> 'deleted'`,
              [tenant, g.refScope, `${g.refId}%`],
            );
            for (const s of srcs.rows) {
              const key = `file\0${g.refScope}\0${s.source_id}\0${s.version_id}`;
              if (!dedup.has(key)) {
                dedup.add(key);
                snapMembers.push({
                  refType: "file",
                  refScope: g.refScope,
                  refId: s.source_id,
                  versionId: s.version_id,
                  ...(s.sha256 ? { sha256: s.sha256 } : {}),
                  ...(s.title ? { label: s.title } : {}),
                });
              }
            }
          } else if (g.refType === "thread") {
            const srcs = await q.query<{ source_kind: ContextSourceKind; source_id: string; version_id: string; sha256: string | null; title: string }>(
              `SELECT source_kind, source_id, version_id, sha256, title FROM mb_context.indexed_sources
               WHERE tenant = $1 AND scope = $2 AND status <> 'deleted'
                 AND (source_id = $3 OR origin_thread_id = $4)`,
              [tenant, g.refScope, `thread:${g.refId}`, g.refId],
            );
            for (const s of srcs.rows) {
              const refType = s.source_kind === "thread" ? "thread" : "file";
              const refId = s.source_kind === "thread" ? g.refId : s.source_id;
              const key = `${refType}\0${g.refScope}\0${refId}\0${s.version_id}`;
              if (!dedup.has(key)) {
                dedup.add(key);
                snapMembers.push({
                  refType,
                  refScope: g.refScope,
                  refId,
                  versionId: s.version_id,
                  ...(s.sha256 ? { sha256: s.sha256 } : {}),
                  ...(s.title ? { label: s.title } : {}),
                });
              }
            }
          } else if (g.refType === "dataset") {
            const dsRes = await q.query<{ version_id: string; name: string }>(
              `SELECT version_id, name FROM mb_context.datasets
               WHERE tenant = $1 AND id = $2 AND scope = $3 AND archived_at IS NULL LIMIT 1`,
              [tenant, g.refId, g.refScope],
            );
            const ver = g.versionId ?? dsRes.rows[0]?.version_id;
            const key = `dataset\0${g.refScope}\0${g.refId}\0${ver ?? ""}`;
            if (!dedup.has(key)) {
              dedup.add(key);
              snapMembers.push({
                refType: "dataset",
                refScope: g.refScope,
                refId: g.refId,
                ...(ver ? { versionId: ver } : {}),
                ...(dsRes.rows[0]?.name ? { label: dsRes.rows[0].name } : {}),
              });
            }
          }
        }

        snapshotId = newContextSnapshotId();
        const snRes = await q.query<{ created_at: Date | string }>(
          `INSERT INTO mb_context.context_snapshots (tenant, id, context_id, members_json, created_by)
           VALUES ($1, $2, $3, $4::jsonb, $5)
           RETURNING created_at`,
          [tenant, snapshotId, contextId, JSON.stringify(snapMembers), grantedBy],
        );
        snapshotAt = snRes.rows[0]?.created_at ?? new Date();
      }

      const shareId = newContextShareId();
      const shRes = await q.query<PgShareRow>(
        `INSERT INTO mb_context.context_shares
           (tenant, id, context_id, mode, snapshot_id, target_type, target_id, permissions, can_reshare, granted_by, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, '{search,read}', false, $8, $9)
         RETURNING *`,
        [tenant, shareId, contextId, input.mode, snapshotId, input.targetType, input.targetId, grantedBy, input.expiresAt ?? null],
      );
      return mapPgShare({ ...shRes.rows[0]!, snapshot_at: snapshotAt });
    });
  }

  async revokeContextShare(tenant: string, contextId: string, shareId: string, scopeId: string): Promise<boolean> {
    return this.db.asTenant(tenant, async (q) => {
      const res = await q.query(
        `UPDATE mb_context.context_shares sh
         SET revoked_at = now()
         FROM mb_context.contexts c
         WHERE sh.tenant = $1
           AND sh.id = $2
           AND sh.context_id = $3
           AND sh.revoked_at IS NULL
           AND c.tenant = sh.tenant
           AND c.id = sh.context_id
           AND c.scope_id = $4`,
        [tenant, shareId, contextId, scopeId],
      );
      return (res.rowCount ?? 0) > 0;
    });
  }

  async listActiveContexts(
    tenant: string,
    plan: EffectiveContextPlan,
    opts?: { spaceTitle?: string; threadTitle?: string; departmentNames?: ReadonlyMap<number, string> },
  ): Promise<ActiveContextsResponse> {
    const nowMs = Date.now();
    return this.db.asTenant(
      tenant,
      async (q) => {
        const items: ActiveContextChip[] = [];
        if (plan.isSharedSpace) {
          if (plan.threadId) {
            items.push({ kind: "thread", id: `thread:${plan.threadId}`, label: opts?.threadTitle || "Тред" });
          }
          items.push({
            kind: "space",
            id: plan.primaryScope,
            label: opts?.spaceTitle || rawSpaceIdFromScope(plan.primaryScope) || "Пространство",
            sourceScope: plan.primaryScope,
          });
        } else {
          items.push({ kind: "personal", id: plan.primaryScope, label: "Мои файлы", sourceScope: plan.primaryScope });
        }

        const deptScopes = plan.allowedScopes.filter((s) => s.startsWith("dept:"));
        let hasDepartmentContext = false;
        if (deptScopes.length > 0) {
          const dCtxRes = await q.query<PgContextRow>(
            `SELECT c.*,
                    (SELECT count(*) FROM mb_context.context_members m WHERE m.tenant = c.tenant AND m.context_id = c.id) AS member_count
             FROM mb_context.contexts c
             WHERE c.tenant = $1 AND c.scope_id = ANY($2::text[]) AND c.archived_at IS NULL
             ORDER BY c.is_default DESC, c.verified DESC, c.updated_at DESC`,
            [tenant, deptScopes],
          );
          const dSrcRes = await q.query<{ scope: string; any_verified: boolean }>(
            `SELECT scope, bool_or(verified AND (expires_at IS NULL OR expires_at > now())) AS any_verified
             FROM mb_context.indexed_sources
             WHERE tenant = $1 AND scope = ANY($2::text[]) AND status <> 'deleted'
             GROUP BY scope`,
            [tenant, deptScopes],
          );
          const ctxByScope = new Map<string, PgContextRow[]>();
          for (const r of dCtxRes.rows) {
            const arr = ctxByScope.get(r.scope_id) ?? [];
            arr.push(r);
            ctxByScope.set(r.scope_id, arr);
          }
          const srcByScope = new Map<string, boolean>(dSrcRes.rows.map((r) => [r.scope, Boolean(r.any_verified)]));

          for (const scope of deptScopes) {
            const ctxList = ctxByScope.get(scope) ?? [];
            const hasSrc = srcByScope.has(scope);
            if (!ctxList.length && !hasSrc) continue;
            hasDepartmentContext = true;
            const primary = ctxList[0];
            const deptId = departmentIdFromScope(scope);
            const deptName = deptId !== undefined ? opts?.departmentNames?.get(deptId) : undefined;
            const expiresAt = primary?.expires_at ? isoStr(primary.expires_at) : undefined;
            const expired = isExpiredTimestamp(expiresAt, nowMs);
            const verified = Boolean((primary?.verified && !expired) || srcByScope.get(scope));
            items.push({
              kind: "department",
              id: primary ? primary.id : scope,
              label: deptName || primary?.name || "Департамент",
              ...(primary ? { contextId: primary.id, memberCount: Number(primary.member_count ?? 0) } : {}),
              sourceScope: scope,
              level: "department",
              ...(deptName ? { departmentName: deptName } : {}),
              ...(verified ? { verified: true } : {}),
              ...(primary?.sensitivity ? { sensitivity: primary.sensitivity } : {}),
              ...(expiresAt ? { expiresAt } : {}),
              ...(expired ? { expired: true } : {}),
            });
          }
        }

        const companyScope = `company:${tenant}`;
        const cCtxRes = await q.query<PgContextRow>(
          `SELECT c.*,
                  (SELECT count(*) FROM mb_context.context_members m WHERE m.tenant = c.tenant AND m.context_id = c.id) AS member_count
           FROM mb_context.contexts c
           WHERE c.tenant = $1 AND c.scope_id = $2 AND c.archived_at IS NULL
           ORDER BY c.is_default DESC, c.verified DESC, c.updated_at DESC`,
          [tenant, companyScope],
        );
        const cSrcRes = await q.query<{ any_verified: boolean }>(
          `SELECT bool_or(verified AND (expires_at IS NULL OR expires_at > now())) AS any_verified
           FROM mb_context.indexed_sources
           WHERE tenant = $1 AND scope = $2 AND status <> 'deleted'
           HAVING count(*) > 0`,
          [tenant, companyScope],
        );
        const hasCompanyContext = cCtxRes.rows.length > 0 || cSrcRes.rows.length > 0;
        if (hasCompanyContext) {
          const primary = cCtxRes.rows[0];
          const expiresAt = primary?.expires_at ? isoStr(primary.expires_at) : undefined;
          const expired = isExpiredTimestamp(expiresAt, nowMs);
          const verified = Boolean((primary?.verified && !expired) || cSrcRes.rows[0]?.any_verified);
          items.push({
            kind: "company",
            id: primary ? primary.id : companyScope,
            label: primary?.name || "Компания",
            ...(primary ? { contextId: primary.id, memberCount: Number(primary.member_count ?? 0) } : {}),
            sourceScope: companyScope,
            level: "company",
            ...(verified ? { verified: true } : {}),
            ...(primary?.sensitivity ? { sensitivity: primary.sensitivity } : {}),
            ...(expiresAt ? { expiresAt } : {}),
            ...(expired ? { expired: true } : {}),
          });
        }

        if (plan.targets.length > 0) {
          const targetsJson = JSON.stringify(plan.targets.map((t) => ({ target_type: t.targetType, target_id: t.targetId })));
          const shRes = await q.query<{
            share_id: string;
            context_id: string;
            name: string;
            scope_id: string;
            level: ContextLevel;
            verified: boolean;
            sensitivity: ContextSensitivity | null;
            ctx_expires_at: Date | string | null;
            mode: ContextShareMode;
            snapshot_at: Date | string | null;
            member_count: string | number;
            snap_member_count: string | number | null;
          }>(
            `SELECT sh.id AS share_id, sh.context_id, c.name, c.scope_id, c.level, c.verified,
                    c.sensitivity, c.expires_at AS ctx_expires_at, sh.mode,
                    sn.created_at AS snapshot_at,
                    (SELECT count(*) FROM mb_context.context_members m WHERE m.tenant = c.tenant AND m.context_id = c.id) AS member_count,
                    CASE WHEN sn.members_json IS NOT NULL THEN jsonb_array_length(sn.members_json) ELSE NULL END AS snap_member_count
             FROM mb_context.context_shares sh
             JOIN mb_context.contexts c ON c.tenant = sh.tenant AND c.id = sh.context_id AND c.archived_at IS NULL
             JOIN jsonb_to_recordset($2::jsonb) AS tgt(target_type text, target_id text)
               ON sh.target_type = tgt.target_type AND sh.target_id = tgt.target_id
             LEFT JOIN mb_context.context_snapshots sn ON sn.tenant = sh.tenant AND sn.id = sh.snapshot_id
             WHERE sh.tenant = $1
               AND sh.revoked_at IS NULL
               AND (sh.expires_at IS NULL OR sh.expires_at > now())
             ORDER BY sh.created_at DESC`,
            [tenant, targetsJson],
          );
          for (const r of shRes.rows) {
            const expiresAt = r.ctx_expires_at ? isoStr(r.ctx_expires_at) : undefined;
            const expired = isExpiredTimestamp(expiresAt, nowMs);
            items.push({
              kind: "named",
              id: r.share_id,
              label: r.name,
              contextId: r.context_id,
              shareId: r.share_id,
              mode: r.mode,
              ...(r.snapshot_at ? { snapshotAt: isoStr(r.snapshot_at) } : {}),
              memberCount: Number(r.mode === "snapshot" && r.snap_member_count !== null ? r.snap_member_count : r.member_count),
              sourceScope: r.scope_id,
              level: r.level,
              verified: Boolean(r.verified) && !expired,
              ...(r.sensitivity ? { sensitivity: r.sensitivity } : {}),
              ...(expiresAt ? { expiresAt } : {}),
              ...(expired ? { expired: true } : {}),
            });
          }
        }

        return { items, hasDepartmentContext, hasCompanyContext };
      },
      { readOnly: true },
    );
  }

  async hasContextShareForSource(
    tenant: string,
    plan: EffectiveContextPlan,
    sourceScope: string,
    sourceId: string,
    versionId?: string,
  ): Promise<{ allowed: boolean; pinnedVersion?: string; shareId?: string; contextId?: string }> {
    if (!plan.targets.length) return { allowed: false };
    return this.db.asTenant(
      tenant,
      async (q) => {
        const grants = await this.resolveSharedGrantsPg(q, tenant, plan.targets);
        for (const g of grants) {
          if (g.refScope !== sourceScope) continue;
          if (versionId && g.versionId && g.versionId !== versionId) continue;
          const matches =
            (g.refType === "file" && g.refId === sourceId) ||
            (g.refType === "prefix" && sourceId.startsWith(g.refId)) ||
            (g.refType === "thread" && (sourceId === `thread:${g.refId}` || sourceId === g.refId)) ||
            (g.refType === "dataset" && (sourceId === `dataset:${g.refId}` || sourceId === g.refId));
          if (matches) {
            return {
              allowed: true,
              ...(g.versionId ? { pinnedVersion: g.versionId } : {}),
              ...(g.shareId ? { shareId: g.shareId } : {}),
              contextId: g.contextId,
            };
          }
        }
        return { allowed: false };
      },
      { readOnly: true },
    );
  }

  async canReferenceContext(tenant: string, callerScopeId: string, targetContextId: string): Promise<boolean> {
    return this.db.asTenant(
      tenant,
      async (q) => {
        const own = await q.query(
          `SELECT 1 FROM mb_context.contexts WHERE tenant = $1 AND id = $2 AND scope_id = $3 AND archived_at IS NULL LIMIT 1`,
          [tenant, targetContextId, callerScopeId],
        );
        if (own.rows.length > 0) return true;
        const rawSpace = rawSpaceIdFromScope(callerScopeId);
        const targets: ShareTargetPair[] = rawSpace
          ? [{ targetType: "space", targetId: rawSpace }]
          : [{ targetType: "user", targetId: callerScopeId.replace(/^personal:/, "") }];
        const targetsJson = JSON.stringify(targets.map((t) => ({ target_type: t.targetType, target_id: t.targetId })));
        const shared = await q.query(
          `SELECT 1
           FROM mb_context.context_shares sh
           JOIN mb_context.contexts c ON c.tenant = sh.tenant AND c.id = sh.context_id AND c.archived_at IS NULL
           JOIN jsonb_to_recordset($3::jsonb) AS tgt(target_type text, target_id text)
             ON sh.target_type = tgt.target_type AND sh.target_id = tgt.target_id
           WHERE sh.tenant = $1 AND sh.context_id = $2
             AND sh.can_reshare = true
             AND sh.revoked_at IS NULL
             AND (sh.expires_at IS NULL OR sh.expires_at > now())
           LIMIT 1`,
          [tenant, targetContextId, targetsJson],
        );
        return shared.rows.length > 0;
      },
      { readOnly: true },
    );
  }

  // --- Stage 4: Editable PG Datasets & DB Semantic Catalog (PostgreSQL) ----------------------

  async listDatasets(tenant: string, plan: EffectiveContextPlan, limit = 50): Promise<ContextDatasetSummary[]> {
    const safeLimit = Math.max(1, Math.min(limit, 200));
    const excludeConfidential = Boolean(plan.excludeConfidential);
    return this.db.asTenant(
      tenant,
      async (q) => {
        const res = await q.query<{
          id: string;
          scope: string;
          name: string;
          description: string;
          schema_json: ContextDatasetColumn[];
          row_count: number;
          version_id: string;
          created_by: string;
          updated_at: Date | string;
          archived_at: Date | string | null;
        }>(
          `SELECT d.id, d.scope, d.name, d.description, d.schema_json, d.row_count, d.version_id, d.created_by, d.updated_at, d.archived_at
           FROM mb_context.datasets d
           WHERE d.tenant = $1
             AND d.scope = ANY($2::text[])
             AND d.archived_at IS NULL
             AND (
               $4::boolean = false
               OR NOT EXISTS (
                 SELECT 1 FROM mb_context.indexed_sources s
                 WHERE s.tenant = d.tenant
                   AND s.scope = d.scope
                   AND s.source_kind = 'table'
                   AND s.source_id = 'dataset:' || d.id
                   AND s.sensitivity = 'confidential'
               )
             )
           ORDER BY d.updated_at DESC
           LIMIT $3`,
          [tenant, [...plan.allowedScopes], safeLimit, excludeConfidential],
        );
        const byId = new Map<string, ContextDatasetSummary>();
        for (const r of res.rows) {
          byId.set(r.id, {
            id: r.id,
            scope: r.scope,
            name: r.name,
            description: r.description ?? "",
            columns: Array.isArray(r.schema_json) ? r.schema_json : [],
            rowCount: Number(r.row_count ?? 0),
            versionId: r.version_id,
            createdBy: r.created_by,
            updatedAt: isoStr(r.updated_at),
            ...(r.archived_at ? { archivedAt: isoStr(r.archived_at) } : {}),
          });
        }
        if (plan.targets.length > 0) {
          const grants = (await this.resolveSharedGrantsPg(q, tenant, plan.targets)).filter((g) => g.refType === "dataset");
          if (grants.length > 0) {
            const ids = Array.from(new Set(grants.map((g) => g.refId)));
            const sharedRes = await q.query<{
              id: string;
              scope: string;
              name: string;
              description: string;
              schema_json: ContextDatasetColumn[];
              row_count: number;
              version_id: string;
              created_by: string;
              updated_at: Date | string;
              archived_at: Date | string | null;
            }>(
              `SELECT d.id, d.scope, d.name, d.description, d.schema_json, d.row_count, d.version_id, d.created_by, d.updated_at, d.archived_at
               FROM mb_context.datasets d
               WHERE d.tenant = $1
                 AND d.id = ANY($2::text[])
                 AND d.archived_at IS NULL
                 AND (
                   $3::boolean = false
                   OR NOT EXISTS (
                     SELECT 1 FROM mb_context.indexed_sources s
                     WHERE s.tenant = d.tenant
                       AND s.scope = d.scope
                       AND s.source_kind = 'table'
                       AND s.source_id = 'dataset:' || d.id
                       AND s.sensitivity = 'confidential'
                   )
                 )`,
              [tenant, ids, excludeConfidential],
            );
            for (const r of sharedRes.rows) {
              if (!byId.has(r.id) && grants.some((g) => g.refId === r.id && g.refScope === r.scope)) {
                byId.set(r.id, {
                  id: r.id,
                  scope: r.scope,
                  name: r.name,
                  description: r.description ?? "",
                  columns: Array.isArray(r.schema_json) ? r.schema_json : [],
                  rowCount: Number(r.row_count ?? 0),
                  versionId: r.version_id,
                  createdBy: r.created_by,
                  updatedAt: isoStr(r.updated_at),
                  ...(r.archived_at ? { archivedAt: isoStr(r.archived_at) } : {}),
                });
              }
            }
          }
        }
        return Array.from(byId.values())
          .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
          .slice(0, safeLimit);
      },
      { readOnly: true },
    );
  }

  async getDataset(
    tenant: string,
    datasetId: string,
    plan: EffectiveContextPlan,
    opts?: { includeRows?: boolean; rowLimit?: number },
  ): Promise<{ dataset: ContextDatasetRecord; readOnly: boolean; sharedVia?: { shareId?: string; contextId?: string } } | null> {
    const excludeConfidential = Boolean(plan.excludeConfidential);
    return this.db.asTenant(
      tenant,
      async (q) => {
        const dsRes = await q.query<{
          id: string;
          scope: string;
          name: string;
          description: string;
          schema_json: ContextDatasetColumn[];
          row_count: number;
          version_id: string;
          created_by: string;
          updated_at: Date | string;
          archived_at: Date | string | null;
          source_sensitivity: ContextSensitivity | null;
        }>(
          `SELECT d.id, d.scope, d.name, d.description, d.schema_json, d.row_count, d.version_id, d.created_by, d.updated_at, d.archived_at,
                  s.sensitivity AS source_sensitivity
           FROM mb_context.datasets d
           LEFT JOIN mb_context.indexed_sources s
             ON s.tenant = d.tenant
            AND s.scope = d.scope
            AND s.source_kind = 'table'
            AND s.source_id = 'dataset:' || d.id
           WHERE d.tenant = $1 AND d.id = $2 AND d.archived_at IS NULL`,
          [tenant, datasetId],
        );
        const r = dsRes.rows[0];
        if (!r) return null;
        if (excludeConfidential && r.source_sensitivity === "confidential") return null;

        let allowed = plan.allowedScopes.includes(r.scope);
        let sharedVia: { shareId?: string; contextId?: string } | undefined;
        if (!allowed && plan.targets.length > 0) {
          const grants = await this.resolveSharedGrantsPg(q, tenant, plan.targets);
          const match = grants.find((g) => g.refType === "dataset" && g.refScope === r.scope && g.refId === r.id);
          if (match) {
            allowed = true;
            sharedVia = {
              ...(match.shareId ? { shareId: match.shareId } : {}),
              contextId: match.contextId,
            };
          }
        }
        if (!allowed) return null;

        let rows: TabularRow[] = [];
        if (opts?.includeRows !== false) {
          const safeLimit = Math.max(1, Math.min(opts?.rowLimit ?? 1000, 100_000));
          const rowsRes = await q.query<{ data: TabularRow }>(
            `SELECT data FROM mb_context.dataset_rows
             WHERE tenant = $1 AND dataset_id = $2
             ORDER BY row_index ASC
             LIMIT $3`,
            [tenant, datasetId, safeLimit],
          );
          rows = rowsRes.rows.map((x) => x.data);
        }

        const dataset: ContextDatasetRecord = {
          id: r.id,
          scope: r.scope,
          name: r.name,
          description: r.description ?? "",
          columns: Array.isArray(r.schema_json) ? r.schema_json : [],
          rowCount: Number(r.row_count ?? 0),
          versionId: r.version_id,
          createdBy: r.created_by,
          updatedAt: isoStr(r.updated_at),
          ...(r.archived_at ? { archivedAt: isoStr(r.archived_at) } : {}),
          rows,
        };
        return {
          dataset,
          readOnly: r.scope !== plan.primaryScope,
          ...(sharedVia ? { sharedVia } : {}),
        };
      },
      { readOnly: true },
    );
  }

  private async insertDatasetRowsBatchPg(
    q: pg.PoolClient,
    tenant: string,
    datasetId: string,
    rows: readonly TabularRow[],
    startIdx: number,
  ): Promise<void> {
    const DATASET_ROW_BATCH_SIZE = 1000;
    for (let offset = 0; offset < rows.length; offset += DATASET_ROW_BATCH_SIZE) {
      const slice = rows.slice(offset, offset + DATASET_ROW_BATCH_SIZE);
      const rowIndices = slice.map((_, idx) => startIdx + offset + idx);
      const rowData = slice.map((r) => JSON.stringify(r));
      await q.query(
        `INSERT INTO mb_context.dataset_rows (tenant, dataset_id, row_index, data, updated_at)
         SELECT $1, $2, u.row_index, u.data, now()
         FROM UNNEST($3::int4[], $4::jsonb[]) AS u(row_index, data)`,
        [tenant, datasetId, rowIndices, rowData],
      );
    }
  }

  async createDataset(tenant: string, input: CreateDatasetStoreInput): Promise<ContextDatasetRecord> {
    const id = newDatasetId();
    const versionId = newDatasetVersionId();
    const rows = input.rows ? [...input.rows] : [];
    const columns = [...input.columns];
    const dataset = await this.db.asTenant(tenant, async (q) => {
      const res = await q.query<{ updated_at: Date | string }>(
        `INSERT INTO mb_context.datasets
           (tenant, id, scope, name, description, schema_json, row_count, version_id, created_by, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, now())
         RETURNING updated_at`,
        [tenant, id, input.scope, input.name.trim(), input.description ?? "", JSON.stringify(columns), rows.length, versionId, input.createdBy],
      );
      await this.insertDatasetRowsBatchPg(q, tenant, id, rows, 1);
      return {
        id,
        scope: input.scope,
        name: input.name.trim(),
        description: input.description ?? "",
        columns,
        rowCount: rows.length,
        versionId,
        createdBy: input.createdBy,
        updatedAt: isoStr(res.rows[0]?.updated_at ?? new Date()),
        rows,
      };
    });
    const state = await this.getIndexState(tenant);
    await this.replaceSourceChunks({
      tenant,
      scope: dataset.scope,
      sourceKind: "table",
      sourceId: `dataset:${dataset.id}`,
      versionId: dataset.versionId,
      title: dataset.name,
      mediaType: "application/vnd.megabrain.dataset+json",
      embedModel: state.activeModel ?? "lexical-only",
      embedDims: 0,
      embedGeneration: state.activeGeneration,
      chunks: [buildDatasetSchemaChunk(dataset)],
    });
    return dataset;
  }

  async upsertDatasetRows(
    tenant: string,
    datasetId: string,
    scope: string,
    input: UpsertDatasetRowsStoreInput,
  ): Promise<ContextDatasetRecord | null> {
    const updated = await this.db.asTenant(tenant, async (q) => {
      const curRes = await q.query<{
        id: string;
        scope: string;
        name: string;
        description: string;
        schema_json: ContextDatasetColumn[];
        created_by: string;
      }>(
        `SELECT id, scope, name, description, schema_json, created_by
         FROM mb_context.datasets
         WHERE tenant = $1 AND id = $2 AND scope = $3 AND archived_at IS NULL
         FOR UPDATE`,
        [tenant, datasetId, scope],
      );
      const cur = curRes.rows[0];
      if (!cur) return null;

      const columns = input.columns ? [...input.columns] : Array.isArray(cur.schema_json) ? cur.schema_json : [];
      let startIdx = 1;
      if (input.mode === "replace") {
        await q.query(`DELETE FROM mb_context.dataset_rows WHERE tenant = $1 AND dataset_id = $2`, [tenant, datasetId]);
      } else {
        const maxRes = await q.query<{ max_idx: number | null }>(
          `SELECT MAX(row_index) AS max_idx FROM mb_context.dataset_rows WHERE tenant = $1 AND dataset_id = $2`,
          [tenant, datasetId],
        );
        startIdx = Number(maxRes.rows[0]?.max_idx ?? 0) + 1;
      }

      await this.insertDatasetRowsBatchPg(q, tenant, datasetId, input.rows, startIdx);

      const countRes = await q.query<{ cnt: string | number }>(
        `SELECT COUNT(*) AS cnt FROM mb_context.dataset_rows WHERE tenant = $1 AND dataset_id = $2`,
        [tenant, datasetId],
      );
      const totalRows = Number(countRes.rows[0]?.cnt ?? 0);
      const nextVersion = newDatasetVersionId();
      const updRes = await q.query<{ updated_at: Date | string }>(
        `UPDATE mb_context.datasets
         SET schema_json = $4::jsonb, row_count = $5, version_id = $6, updated_at = now()
         WHERE tenant = $1 AND id = $2 AND scope = $3
         RETURNING updated_at`,
        [tenant, datasetId, scope, JSON.stringify(columns), totalRows, nextVersion],
      );
      const allRowsRes = await q.query<{ data: TabularRow }>(
        `SELECT data FROM mb_context.dataset_rows WHERE tenant = $1 AND dataset_id = $2 ORDER BY row_index ASC LIMIT 1000`,
        [tenant, datasetId],
      );
      return {
        id: cur.id,
        scope: cur.scope,
        name: cur.name,
        description: cur.description ?? "",
        columns,
        rowCount: totalRows,
        versionId: nextVersion,
        createdBy: cur.created_by,
        updatedAt: isoStr(updRes.rows[0]?.updated_at ?? new Date()),
        rows: allRowsRes.rows.map((x) => x.data),
      };
    });
    if (!updated) return null;
    const state = await this.getIndexState(tenant);
    await this.replaceSourceChunks({
      tenant,
      scope: updated.scope,
      sourceKind: "table",
      sourceId: `dataset:${updated.id}`,
      versionId: updated.versionId,
      title: updated.name,
      mediaType: "application/vnd.megabrain.dataset+json",
      embedModel: state.activeModel ?? "lexical-only",
      embedDims: 0,
      embedGeneration: state.activeGeneration,
      chunks: [buildDatasetSchemaChunk(updated)],
    });
    return updated;
  }

  async deleteDataset(tenant: string, datasetId: string, scope: string): Promise<boolean> {
    const deleted = await this.db.asTenant(tenant, async (q) => {
      const res = await q.query(
        `UPDATE mb_context.datasets SET archived_at = now(), updated_at = now()
         WHERE tenant = $1 AND id = $2 AND scope = $3 AND archived_at IS NULL`,
        [tenant, datasetId, scope],
      );
      if ((res.rowCount ?? 0) === 0) return false;
      await q.query(`DELETE FROM mb_context.dataset_rows WHERE tenant = $1 AND dataset_id = $2`, [tenant, datasetId]);
      return true;
    });
    if (deleted) {
      await this.deleteSource(tenant, scope, "table", `dataset:${datasetId}`);
    }
    return deleted;
  }

  async queryDataset(tenant: string, input: QueryDatasetStoreInput): Promise<ContextQueryResponse | null> {
    const found = await this.getDataset(tenant, input.datasetId, input.plan, { includeRows: true, rowLimit: 100_000 });
    if (!found) return null;
    const ds = found.dataset;
    const sheet = {
      name: ds.name,
      columns: ds.columns.map((c) => c.name),
      rows: ds.rows,
      totalRows: ds.rowCount,
      truncated: false,
    };
    const res = runInProcessTabularQuery([sheet], {
      sheet: ds.name,
      ...(input.sql ? { sql: input.sql } : {}),
      ...(input.select ? { select: input.select } : {}),
      ...(input.filters ? { filters: input.filters } : {}),
      ...(input.groupBy ? { groupBy: input.groupBy } : {}),
      ...(input.aggregates ? { aggregates: input.aggregates } : {}),
      ...(input.orderBy ? { orderBy: input.orderBy } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
      ...(input.offset !== undefined ? { offset: input.offset } : {}),
    });
    return {
      sourceType: "dataset",
      engine: "pg_dataset",
      sheet: res.sheet,
      columns: res.columns,
      rows: res.rows,
      totalMatched: res.totalMatched,
      truncated: res.truncated,
      ...(res.anchor ? { anchor: res.anchor } : {}),
      containsSharedContext:
        isSharedOrOrgScope(ds.scope) || ds.scope !== input.plan.primaryScope || Boolean(found.sharedVia?.shareId),
      untrusted: true,
    };
  }

  async replaceDbCatalogForConnection(
    tenant: string,
    connectionId: string,
    entries: readonly UpsertDbCatalogEntryInput[],
  ): Promise<{ count: number }> {
    const normConn = normalizeConnectionId(connectionId);
    return this.db.asTenant(tenant, async (q) => {
      await q.query(
        `DELETE FROM mb_context.db_catalog_entries WHERE tenant = $1 AND connection_id = $2`,
        [tenant, normConn],
      );
      for (const e of entries) {
        await q.query(
          `INSERT INTO mb_context.db_catalog_entries
             (tenant, connection_id, scope, engine, title, schema_name, table_name,
              columns_json, foreign_keys_json, description, sample_queries_json, allowed_tools, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10, $11::jsonb, $12::text[], now())`,
          [
            tenant,
            normConn,
            e.scope,
            e.engine,
            e.title,
            e.schemaName || "public",
            e.tableName,
            JSON.stringify(e.columns),
            JSON.stringify(e.foreignKeys ?? []),
            e.description ?? "",
            JSON.stringify(e.sampleQueries ?? []),
            [...(e.allowedTools ?? [])],
          ],
        );
      }
      return { count: entries.length };
    });
  }

  async deleteDbCatalogForConnection(tenant: string, connectionId: string): Promise<void> {
    const normConn = normalizeConnectionId(connectionId);
    await this.db.asTenant(tenant, async (q) => {
      await q.query(
        `DELETE FROM mb_context.db_catalog_entries WHERE tenant = $1 AND connection_id = $2`,
        [tenant, normConn],
      );
      await q.query(
        `DELETE FROM mb_context.context_chunks
         WHERE tenant = $1 AND source_kind = 'connection' AND split_part(source_id, '/', 1) = $2`,
        [tenant, normConn],
      );
      await q.query(
        `UPDATE mb_context.indexed_sources
         SET status = 'deleted', chunk_count = 0, updated_at = now()
         WHERE tenant = $1 AND source_kind = 'connection' AND split_part(source_id, '/', 1) = $2`,
        [tenant, normConn],
      );
    });
  }

  async searchDbCatalog(
    tenant: string,
    input: SearchDbCatalogInput,
  ): Promise<{ matches: DbCatalogQueryMatch[]; containsSharedContext: boolean }> {
    const allowed = Array.from(new Set(input.allowedConnections.map(normalizeConnectionId).filter(Boolean)));
    if (!allowed.length || !input.plan.allowedScopes.length) {
      return { matches: [], containsSharedContext: false };
    }
    let effectiveConns = allowed;
    if (input.connectionId) {
      const requested = normalizeConnectionId(input.connectionId);
      if (!allowed.includes(requested)) {
        return { matches: [], containsSharedContext: false };
      }
      effectiveConns = [requested];
    }
    const safeLimit = Math.max(1, Math.min(input.limit ?? 20, 100));
    const excludeConfidential = Boolean(input.plan.excludeConfidential);
    return this.db.asTenant(
      tenant,
      async (q) => {
        const res = await q.query<{
          connection_id: string;
          scope: string;
          engine: string;
          title: string;
          schema_name: string;
          table_name: string;
          columns_json: DbCatalogColumn[];
          foreign_keys_json: DbCatalogForeignKey[];
          description: string;
          sample_queries_json: string[];
          allowed_tools: string[];
          updated_at: Date | string;
        }>(
          `SELECT e.connection_id, e.scope, e.engine, e.title, e.schema_name, e.table_name,
                  e.columns_json, e.foreign_keys_json, e.description, e.sample_queries_json, e.allowed_tools, e.updated_at
           FROM mb_context.db_catalog_entries e
           WHERE e.tenant = $1
             AND e.scope = ANY($2::text[])
             AND e.connection_id = ANY($3::text[])
             AND (
               $4::boolean = false
               OR NOT EXISTS (
                 SELECT 1 FROM mb_context.indexed_sources s
                 WHERE s.tenant = e.tenant
                   AND s.scope = e.scope
                   AND s.source_kind = 'connection'
                   AND s.source_id = e.connection_id || '/' || e.schema_name || '.' || e.table_name
                   AND s.sensitivity = 'confidential'
               )
             )
           ORDER BY e.connection_id ASC, e.schema_name ASC, e.table_name ASC`,
          [tenant, [...input.plan.allowedScopes], effectiveConns, excludeConfidential],
        );
        const entries: DbCatalogEntry[] = res.rows.map((r) => ({
          connectionId: r.connection_id,
          scope: r.scope,
          engine: r.engine,
          title: r.title ?? "",
          schemaName: r.schema_name || "public",
          tableName: r.table_name,
          columns: Array.isArray(r.columns_json) ? r.columns_json : [],
          foreignKeys: Array.isArray(r.foreign_keys_json) ? r.foreign_keys_json : [],
          description: r.description ?? "",
          sampleQueries: Array.isArray(r.sample_queries_json) ? r.sample_queries_json : [],
          allowedTools: Array.isArray(r.allowed_tools) ? r.allowed_tools : [],
          updatedAt: isoStr(r.updated_at),
        }));
        const query = input.query ?? "";
        const dedup = new Map<string, { entry: DbCatalogEntry; score: number }>();
        for (const e of entries) {
          const score = scoreDbCatalogEntry(e, query);
          if (query.trim() && score <= 0) continue;
          const k = `${e.connectionId}\0${e.schemaName}\0${e.tableName}`;
          const prev = dedup.get(k);
          if (!prev || score > prev.score) {
            dedup.set(k, { entry: e, score });
          }
        }
        const ranked = Array.from(dedup.values())
          .sort((a, b) => b.score - a.score || a.entry.tableName.localeCompare(b.entry.tableName))
          .slice(0, safeLimit);
        return {
          matches: ranked.map((x) => toDbCatalogQueryMatch(x.entry)),
          containsSharedContext: ranked.some(
            (x) => isSharedOrOrgScope(x.entry.scope) || x.entry.scope !== input.plan.primaryScope,
          ),
        };
      },
      { readOnly: true },
    );
  }

  // --- Stage 5: Org-Level Governance & Metadata-Only Admin Operations (PostgreSQL) -----------

  async listTenantContexts(
    tenant: string,
    filter?: {
      level?: ContextLevel;
      scopeId?: string;
      verified?: boolean;
      includeArchived?: boolean;
      expiringBefore?: string;
      departmentNames?: ReadonlyMap<number, string>;
    },
  ): Promise<NamedContextSummary[]> {
    return this.db.asTenant(
      tenant,
      async (q) => {
        const res = await q.query<PgContextRow>(
          `SELECT c.*,
                  (SELECT count(*) FROM mb_context.context_members m WHERE m.tenant = c.tenant AND m.context_id = c.id) AS member_count,
                  (SELECT count(*) FROM mb_context.context_shares s
                   WHERE s.tenant = c.tenant AND s.context_id = c.id AND s.revoked_at IS NULL
                     AND (s.expires_at IS NULL OR s.expires_at > now())) AS share_count
           FROM mb_context.contexts c
           WHERE c.tenant = $1
             AND ($2::text IS NULL OR c.level = $2)
             AND ($3::text IS NULL OR c.scope_id = $3)
             AND ($4::boolean IS NULL OR c.verified = $4)
             AND ($5::boolean = true OR c.archived_at IS NULL)
             AND ($6::timestamptz IS NULL OR (c.expires_at IS NOT NULL AND c.expires_at <= $6::timestamptz))
           ORDER BY c.verified DESC, c.updated_at DESC
           LIMIT 500`,
          [
            tenant,
            filter?.level ?? null,
            filter?.scopeId ?? null,
            filter?.verified ?? null,
            Boolean(filter?.includeArchived),
            filter?.expiringBefore ?? null,
          ],
        );
        return res.rows.map((r) => mapPgContextSummary(r, undefined, filter?.departmentNames));
      },
      { readOnly: true },
    );
  }

  async getTenantContextAdmin(
    tenant: string,
    contextId: string,
    departmentNames?: ReadonlyMap<number, string>,
  ): Promise<NamedContextDetail | null> {
    return this.db.asTenant(
      tenant,
      async (q) => {
        const ctxRes = await q.query<PgContextRow>(
          `SELECT c.*,
                  (SELECT count(*) FROM mb_context.context_members m WHERE m.tenant = c.tenant AND m.context_id = c.id) AS member_count,
                  (SELECT count(*) FROM mb_context.context_shares s
                   WHERE s.tenant = c.tenant AND s.context_id = c.id AND s.revoked_at IS NULL
                     AND (s.expires_at IS NULL OR s.expires_at > now())) AS share_count
           FROM mb_context.contexts c
           WHERE c.tenant = $1 AND c.id = $2`,
          [tenant, contextId],
        );
        const row = ctxRes.rows[0];
        if (!row) return null;
        const memRes = await q.query<PgMemberRow>(
          `SELECT ref_type, ref_scope, ref_id, pinned_version, label, added_by, added_at
           FROM mb_context.context_members
           WHERE tenant = $1 AND context_id = $2
           ORDER BY added_at ASC`,
          [tenant, contextId],
        );
        const shRes = await q.query<PgShareRow>(
          `SELECT sh.*, sn.created_at AS snapshot_at
           FROM mb_context.context_shares sh
           LEFT JOIN mb_context.context_snapshots sn ON sn.tenant = sh.tenant AND sn.id = sh.snapshot_id
           WHERE sh.tenant = $1 AND sh.context_id = $2 AND sh.revoked_at IS NULL
             AND (sh.expires_at IS NULL OR sh.expires_at > now())
           ORDER BY sh.created_at DESC`,
          [tenant, contextId],
        );
        return {
          ...mapPgContextSummary(row, undefined, departmentNames),
          members: memRes.rows.map(mapPgMember),
          shares: shRes.rows.map(mapPgShare),
          readOnly: false,
        };
      },
      { readOnly: true },
    );
  }

  async createOrgContext(
    tenant: string,
    input: InternalCreateOrgContextRequest,
    departmentNames?: ReadonlyMap<number, string>,
  ): Promise<NamedContextDetail> {
    const scopeId =
      input.level === "company"
        ? `company:${tenant}`
        : input.departmentId
          ? `dept:${input.departmentId}`
          : (() => {
              throw new Error("departmentId is required for department-level context");
            })();
    const created = await this.createContext(tenant, {
      scopeId,
      level: input.level,
      name: input.name,
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.verified !== undefined ? { verified: input.verified } : {}),
      ...(input.sensitivity !== undefined ? { sensitivity: input.sensitivity } : {}),
      ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
      ...(input.isDefault !== undefined ? { isDefault: input.isDefault } : {}),
      ...(input.rules !== undefined ? { rules: input.rules } : {}),
      createdBy: input.createdBy,
      ...(input.members ? { members: input.members } : {}),
    });
    const deptId = departmentIdFromScope(scopeId);
    const deptName = deptId !== undefined ? departmentNames?.get(deptId) : undefined;
    return { ...created, ...(deptName ? { departmentName: deptName } : {}), readOnly: false };
  }

  async curateContext(
    tenant: string,
    contextId: string,
    patch: InternalCurateContextRequest,
    departmentNames?: ReadonlyMap<number, string>,
  ): Promise<NamedContextSummary | null> {
    return this.db.asTenant(tenant, async (q) => {
      const clearExpiry = patch.expiresAt === null;
      const res = await q.query<PgContextRow>(
        `UPDATE mb_context.contexts
         SET name = COALESCE($3, name),
             description = COALESCE($4, description),
             verified = COALESCE($5, verified),
             sensitivity = COALESCE($6, sensitivity),
             expires_at = CASE WHEN $7::boolean = true THEN NULL WHEN $8::timestamptz IS NOT NULL THEN $8::timestamptz ELSE expires_at END,
             is_default = COALESCE($9, is_default),
             rules = COALESCE($10::jsonb, rules),
             archived_at = CASE WHEN $11::boolean = true THEN now() WHEN $11::boolean = false THEN NULL ELSE archived_at END,
             updated_at = now()
         WHERE tenant = $1 AND id = $2
         RETURNING *,
           (SELECT count(*) FROM mb_context.context_members m WHERE m.tenant = mb_context.contexts.tenant AND m.context_id = mb_context.contexts.id) AS member_count,
           (SELECT count(*) FROM mb_context.context_shares s
            WHERE s.tenant = mb_context.contexts.tenant AND s.context_id = mb_context.contexts.id AND s.revoked_at IS NULL
              AND (s.expires_at IS NULL OR s.expires_at > now())) AS share_count`,
        [
          tenant,
          contextId,
          patch.name?.trim() ?? null,
          patch.description ?? null,
          patch.verified ?? null,
          patch.sensitivity ?? null,
          clearExpiry,
          typeof patch.expiresAt === "string" ? patch.expiresAt : null,
          patch.isDefault ?? null,
          patch.rules ? JSON.stringify(patch.rules) : null,
          patch.archive ?? null,
        ],
      );
      return res.rows[0] ? mapPgContextSummary(res.rows[0], undefined, departmentNames) : null;
    });
  }

  async promoteToOrgContext(
    tenant: string,
    targetContextId: string,
    input: InternalPromoteContextRequest,
    departmentNames?: ReadonlyMap<number, string>,
  ): Promise<NamedContextDetail | null> {
    return this.db.asTenant(tenant, async (q) => {
      const ctxRes = await q.query<PgContextRow>(
        `SELECT * FROM mb_context.contexts
         WHERE tenant = $1 AND id = $2 AND level IN ('department', 'company') AND archived_at IS NULL`,
        [tenant, targetContextId],
      );
      const target = ctxRes.rows[0];
      if (!target) return null;

      for (const m of input.members) {
        const refScope = m.refScope ?? target.scope_id;
        await q.query(
          `INSERT INTO mb_context.context_members (tenant, context_id, ref_type, ref_scope, ref_id, pinned_version, label, added_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (tenant, context_id, ref_type, ref_scope, ref_id) DO UPDATE SET
             pinned_version = COALESCE(EXCLUDED.pinned_version, mb_context.context_members.pinned_version),
             label = COALESCE(EXCLUDED.label, mb_context.context_members.label)`,
          [tenant, targetContextId, m.refType, refScope, m.refId, m.pinnedVersion ?? null, m.label ?? null, input.actor],
        );

        // Apply optional curation attributes to promoted file/source entries in the same transaction.
        if (
          (m.refType === "file" || m.refType === "dataset") &&
          (input.verified !== undefined || input.sensitivity !== undefined || input.expiresAt !== undefined)
        ) {
          const sourceId = m.refType === "dataset" ? `dataset:${m.refId}` : m.refId;
          const clearExp = input.expiresAt === null;
          const expVal = typeof input.expiresAt === "string" ? input.expiresAt : null;
          await q.query(
            `UPDATE mb_context.indexed_sources
             SET verified = COALESCE($4, verified),
                 sensitivity = COALESCE($5, sensitivity),
                 expires_at = CASE WHEN $6::boolean = true THEN NULL WHEN $7::timestamptz IS NOT NULL THEN $7::timestamptz ELSE expires_at END,
                 updated_at = now()
             WHERE tenant = $1 AND scope = $2 AND source_id = $3`,
            [tenant, refScope, sourceId, input.verified ?? null, input.sensitivity ?? null, clearExp, expVal],
          );
          await q.query(
            `UPDATE mb_context.context_chunks
             SET verified = COALESCE($4, verified),
                 sensitivity = COALESCE($5, sensitivity),
                 expires_at = CASE WHEN $6::boolean = true THEN NULL WHEN $7::timestamptz IS NOT NULL THEN $7::timestamptz ELSE expires_at END
             WHERE tenant = $1 AND scope = $2 AND source_id = $3`,
            [tenant, refScope, sourceId, input.verified ?? null, input.sensitivity ?? null, clearExp, expVal],
          );
        }
      }

      if (input.verified !== undefined || input.sensitivity !== undefined || input.expiresAt !== undefined) {
        const clearExp = input.expiresAt === null;
        await q.query(
          `UPDATE mb_context.contexts
           SET verified = COALESCE($3, verified),
               sensitivity = COALESCE($4, sensitivity),
               expires_at = CASE WHEN $5::boolean = true THEN NULL WHEN $6::timestamptz IS NOT NULL THEN $6::timestamptz ELSE expires_at END,
               updated_at = now()
           WHERE tenant = $1 AND id = $2`,
          [
            tenant,
            targetContextId,
            input.verified ?? null,
            input.sensitivity ?? null,
            clearExp,
            typeof input.expiresAt === "string" ? input.expiresAt : null,
          ],
        );
      } else {
        await q.query(`UPDATE mb_context.contexts SET updated_at = now() WHERE tenant = $1 AND id = $2`, [
          tenant,
          targetContextId,
        ]);
      }

      const updatedRes = await q.query<PgContextRow>(
        `SELECT c.*,
                (SELECT count(*) FROM mb_context.context_members m WHERE m.tenant = c.tenant AND m.context_id = c.id) AS member_count,
                (SELECT count(*) FROM mb_context.context_shares s
                 WHERE s.tenant = c.tenant AND s.context_id = c.id AND s.revoked_at IS NULL
                   AND (s.expires_at IS NULL OR s.expires_at > now())) AS share_count
         FROM mb_context.contexts c
         WHERE c.tenant = $1 AND c.id = $2`,
        [tenant, targetContextId],
      );
      const memRes = await q.query<PgMemberRow>(
        `SELECT ref_type, ref_scope, ref_id, pinned_version, label, added_by, added_at
         FROM mb_context.context_members
         WHERE tenant = $1 AND context_id = $2
         ORDER BY added_at ASC`,
        [tenant, targetContextId],
      );
      return {
        ...mapPgContextSummary(updatedRes.rows[0]!, undefined, departmentNames),
        members: memRes.rows.map(mapPgMember),
        readOnly: false,
      };
    });
  }

  async revokeContextShareAdmin(tenant: string, contextId: string, shareId: string): Promise<boolean> {
    return this.db.asTenant(tenant, async (q) => {
      const res = await q.query(
        `UPDATE mb_context.context_shares
         SET revoked_at = now()
         WHERE tenant = $1 AND id = $2 AND context_id = $3 AND revoked_at IS NULL`,
        [tenant, shareId, contextId],
      );
      return (res.rowCount ?? 0) > 0;
    });
  }

  async listTenantSources(
    tenant: string,
    filter?: {
      scope?: string;
      verified?: boolean;
      sensitivity?: ContextSensitivity;
      expiringBefore?: string;
      status?: IndexStatus | "deleted";
      limit?: number;
    },
  ): Promise<InternalContextSourceSummary[]> {
    const safeLimit = Math.max(1, Math.min(filter?.limit ?? 200, 500));
    const nowMs = Date.now();
    return this.db.asTenant(
      tenant,
      async (q) => {
        const res = await q.query<{
          scope: string;
          source_kind: ContextSourceKind;
          source_id: string;
          version_id: string;
          origin_thread_id: string | null;
          status: IndexStatus | "deleted";
          chunk_count: number;
          verified: boolean;
          sensitivity: ContextSensitivity;
          expires_at: Date | string | null;
          embed_model: string | null;
          updated_at: Date | string;
        }>(
          `SELECT scope, source_kind, source_id, version_id, origin_thread_id, status,
                  chunk_count, verified, sensitivity, expires_at, embed_model, updated_at
           FROM mb_context.indexed_sources
           WHERE tenant = $1
             AND ($2::text IS NULL OR scope = $2)
             AND ($3::boolean IS NULL OR verified = $3)
             AND ($4::text IS NULL OR sensitivity = $4)
             AND ($5::timestamptz IS NULL OR (expires_at IS NOT NULL AND expires_at <= $5::timestamptz))
             AND ($6::text IS NULL AND status <> 'deleted' OR $6::text IS NOT NULL AND status = $6)
           ORDER BY updated_at DESC
           LIMIT $7`,
          [
            tenant,
            filter?.scope ?? null,
            filter?.verified ?? null,
            filter?.sensitivity ?? null,
            filter?.expiringBefore ?? null,
            filter?.status ?? null,
            safeLimit,
          ],
        );
        return res.rows.map((r) => {
          const expiresAt = r.expires_at ? isoStr(r.expires_at) : undefined;
          return {
            scope: r.scope,
            sourceKind: r.source_kind,
            sourceId: r.source_id,
            versionId: r.version_id,
            ...(r.origin_thread_id ? { originThreadId: r.origin_thread_id } : {}),
            status: r.status,
            chunkCount: Number(r.chunk_count),
            verified: Boolean(r.verified),
            sensitivity: r.sensitivity ?? "internal",
            ...(expiresAt ? { expiresAt } : {}),
            expired: isExpiredTimestamp(expiresAt, nowMs),
            ...(r.embed_model ? { embedModel: r.embed_model } : {}),
            updatedAt: isoStr(r.updated_at),
          };
        });
      },
      { readOnly: true },
    );
  }

  async curateSource(tenant: string, input: InternalCurateSourceRequest): Promise<InternalContextSourceSummary | null> {
    const nowMs = Date.now();
    return this.db.asTenant(tenant, async (q) => {
      const clearExp = input.expiresAt === null;
      const expVal = typeof input.expiresAt === "string" ? input.expiresAt : null;
      const res = await q.query<{
        scope: string;
        source_kind: ContextSourceKind;
        source_id: string;
        version_id: string;
        origin_thread_id: string | null;
        status: IndexStatus | "deleted";
        chunk_count: number;
        verified: boolean;
        sensitivity: ContextSensitivity;
        expires_at: Date | string | null;
        embed_model: string | null;
        updated_at: Date | string;
      }>(
        `UPDATE mb_context.indexed_sources
         SET verified = COALESCE($5, verified),
             sensitivity = COALESCE($6, sensitivity),
             expires_at = CASE WHEN $7::boolean = true THEN NULL WHEN $8::timestamptz IS NOT NULL THEN $8::timestamptz ELSE expires_at END,
             updated_at = now()
         WHERE tenant = $1 AND scope = $2 AND source_kind = $3 AND source_id = $4 AND status <> 'deleted'
         RETURNING scope, source_kind, source_id, version_id, origin_thread_id, status,
                   chunk_count, verified, sensitivity, expires_at, embed_model, updated_at`,
        [
          tenant,
          input.scope,
          input.sourceKind,
          input.sourceId,
          input.verified ?? null,
          input.sensitivity ?? null,
          clearExp,
          expVal,
        ],
      );
      const r = res.rows[0];
      if (!r) return null;

      await q.query(
        `UPDATE mb_context.context_chunks
         SET verified = $5,
             sensitivity = $6,
             expires_at = $7::timestamptz
         WHERE tenant = $1 AND scope = $2 AND source_kind = $3 AND source_id = $4`,
        [
          tenant,
          input.scope,
          input.sourceKind,
          input.sourceId,
          Boolean(r.verified),
          r.sensitivity ?? "internal",
          r.expires_at ? isoStr(r.expires_at) : null,
        ],
      );

      const expiresAt = r.expires_at ? isoStr(r.expires_at) : undefined;
      return {
        scope: r.scope,
        sourceKind: r.source_kind,
        sourceId: r.source_id,
        versionId: r.version_id,
        ...(r.origin_thread_id ? { originThreadId: r.origin_thread_id } : {}),
        status: r.status,
        chunkCount: Number(r.chunk_count),
        verified: Boolean(r.verified),
        sensitivity: r.sensitivity ?? "internal",
        ...(expiresAt ? { expiresAt } : {}),
        expired: isExpiredTimestamp(expiresAt, nowMs),
        ...(r.embed_model ? { embedModel: r.embed_model } : {}),
        updatedAt: isoStr(r.updated_at),
      };
    });
  }

  async close(): Promise<void> {
    await this.db.close();
  }
}

export function filterChunksByAnchor(
  all: readonly StoredChunkRow[],
  anchor: ContextAnchor | undefined,
  expandSiblings: boolean,
  limit: number,
): StoredChunkRow[] {
  if (!all.length) return [];
  if (!anchor) return all.slice(0, limit);

  const matchedIndices: number[] = [];
  for (let i = 0; i < all.length; i += 1) {
    const ch = all[i]!;
    if (anchor.kind === "pdf" && ch.anchor.kind === "pdf" && ch.anchor.page === anchor.page) {
      matchedIndices.push(i);
    } else if (
      anchor.kind === "doc" &&
      ch.anchor.kind === "doc" &&
      ((anchor.heading && ch.sectionPath.toLowerCase().includes(anchor.heading.toLowerCase())) ||
        (anchor.paragraph !== undefined && ch.anchor.paragraph === anchor.paragraph))
    ) {
      matchedIndices.push(i);
    } else if (
      anchor.kind === "code" &&
      ch.anchor.kind === "code" &&
      ch.anchor.lineStart <= (anchor.lineEnd ?? anchor.lineStart) &&
      (ch.anchor.lineEnd ?? ch.anchor.lineStart) >= anchor.lineStart
    ) {
      matchedIndices.push(i);
    } else if (anchor.kind === "message" && ch.anchor.kind === "message" && ch.anchor.messageId === anchor.messageId) {
      matchedIndices.push(i);
    } else if (anchor.kind === "image" && ch.anchor.kind === "image") {
      const pageMatches = anchor.page === undefined || ch.anchor.page === anchor.page;
      const bboxMatches = anchor.bbox ? Boolean(ch.anchor.bbox && bboxesOverlap(anchor.bbox, ch.anchor.bbox)) : true;
      if (pageMatches && bboxMatches) {
        matchedIndices.push(i);
      }
    } else if (anchor.kind === "table" && ch.anchor.kind === "table") {
      if (ch.anchor.sheet.toLowerCase() === anchor.sheet.toLowerCase()) {
        matchedIndices.push(i);
      }
    } else if (anchor.kind === "db" && ch.anchor.kind === "db") {
      if (
        normalizeConnectionId(ch.anchor.connectionId) === normalizeConnectionId(anchor.connectionId) &&
        ch.anchor.table.toLowerCase() === anchor.table.toLowerCase()
      ) {
        matchedIndices.push(i);
      }
    }
  }
  if (!matchedIndices.length) return all.slice(0, limit);
  const picked = new Set<number>();
  for (const idx of matchedIndices) {
    picked.add(idx);
    if (expandSiblings) {
      if (idx > 0) picked.add(idx - 1);
      if (idx + 1 < all.length) picked.add(idx + 1);
    }
  }
  return Array.from(picked)
    .sort((a, b) => a - b)
    .slice(0, limit)
    .map((i) => all[i]!);
}

function bboxesOverlap(
  a: readonly [number, number, number, number],
  b: readonly [number, number, number, number],
): boolean {
  const xOverlap = Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
  const yOverlap = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
  return xOverlap > 0 && yOverlap > 0;
}

function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length || a.length === 0) return -1;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!;
    const y = b[i]!;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 0 ? dot / denom : -1;
}

interface InMemoryNamedContext {
  tenant: string;
  id: string;
  level: ContextLevel;
  scopeId: string;
  threadId?: string;
  name: string;
  description: string;
  rules?: Record<string, unknown>;
  isDefault: boolean;
  verified: boolean;
  sensitivity: ContextSensitivity;
  expiresAt?: string;
  createdBy: string;
  updatedAt: string;
  archivedAt?: string;
}

interface InMemorySnapshot {
  tenant: string;
  id: string;
  contextId: string;
  members: ContextSnapshotMember[];
  createdBy: string;
  createdAt: string;
}

interface InMemoryShare {
  tenant: string;
  id: string;
  contextId: string;
  mode: ContextShareMode;
  snapshotId?: string;
  targetType: ContextShareRecord["targetType"];
  targetId: string;
  permissions: ("search" | "read")[];
  canReshare: boolean;
  grantedBy: string;
  expiresAt?: string;
  revokedAt?: string;
  createdAt: string;
}

type InMemoryChunk = StoredChunkRow & {
  tenant: string;
  isCurrent: boolean;
  embedding: readonly number[] | null;
  embedModel: string;
  embedDims: number;
  embedGeneration: number;
};

interface InMemoryDataset {
  tenant: string;
  id: string;
  scope: string;
  name: string;
  description: string;
  columns: ContextDatasetColumn[];
  rows: TabularRow[];
  versionId: string;
  createdBy: string;
  updatedAt: string;
  archivedAt?: string;
}

/** Deterministic in-memory `ContextStore` for fast unit tests without PostgreSQL. */
export class InMemoryContextStore implements ContextStore {
  private nextId = 1;
  private readonly states = new Map<string, ContextIndexState>();
  private readonly sources = new Map<string, IndexedSourceRecord>();
  private readonly contexts = new Map<string, InMemoryNamedContext>();
  private readonly members = new Map<string, ContextMember[]>();
  private readonly snapshots = new Map<string, InMemorySnapshot>();
  private readonly shares = new Map<string, InMemoryShare>();
  private readonly datasets = new Map<string, InMemoryDataset>();
  private readonly dbCatalog = new Map<string, DbCatalogEntry[]>();
  private chunks: InMemoryChunk[] = [];
  readonly retrievalLog: { tenant: string; runId: string; mode: "ambient" | "tool"; scopes: string[]; chunkIds: number[]; degraded: boolean }[] = [];
  simulateUnavailable = false;

  constructor(private readonly fallbackSearch?: WorkspaceSearchStore) {}

  private ctxKey(tenant: string, contextId: string): string {
    return `${tenant}\0${contextId}`;
  }

  private snapKey(tenant: string, snapId: string): string {
    return `${tenant}\0${snapId}`;
  }

  private shareKey(tenant: string, shareId: string): string {
    return `${tenant}\0${shareId}`;
  }

  private sourceKey(tenant: string, scope: string, sourceKind: string, sourceId: string): string {
    return `${tenant}\0${scope}\0${sourceKind}\0${sourceId}`;
  }

  private isVersionPinnedMem(tenant: string, scope: string, sourceId: string, versionId: string): boolean {
    for (const [k, list] of this.members) {
      if (!k.startsWith(`${tenant}\0`)) continue;
      const ctx = this.contexts.get(k);
      if (!ctx || ctx.archivedAt) continue;
      if (list.some((m) => m.refScope === scope && m.refId === sourceId && m.pinnedVersion === versionId)) {
        return true;
      }
    }
    const nowMs = Date.now();
    for (const sh of this.shares.values()) {
      if (sh.tenant !== tenant || sh.mode !== "snapshot" || !sh.snapshotId) continue;
      if (!isShareActive(sh, nowMs)) continue;
      const snap = this.snapshots.get(this.snapKey(tenant, sh.snapshotId));
      if (snap?.members.some((m) => m.refScope === scope && m.refId === sourceId && m.versionId === versionId)) {
        return true;
      }
    }
    return false;
  }

  private expandContextMembersMem(
    tenant: string,
    contextId: string,
    shareId?: string,
    depth = 0,
    visited = new Set<string>(),
  ): ResolvedSourceGrant[] {
    if (visited.has(contextId)) return [];
    const ctx = this.contexts.get(this.ctxKey(tenant, contextId));
    if (!ctx || ctx.archivedAt) return [];
    const nextVisited = new Set(visited);
    nextVisited.add(contextId);
    const list = this.members.get(this.ctxKey(tenant, contextId)) ?? [];
    const out: ResolvedSourceGrant[] = [];
    for (const m of list) {
      if (m.refType === "file" || m.refType === "prefix" || m.refType === "thread" || m.refType === "dataset") {
        out.push({
          contextId,
          ...(shareId ? { shareId } : {}),
          refType: m.refType,
          refScope: m.refScope,
          refId: m.refId,
          ...(m.pinnedVersion ? { versionId: m.pinnedVersion } : {}),
        });
      } else if (m.refType === "context" && depth < MAX_CONTEXT_NESTING_DEPTH) {
        const nested = this.expandContextMembersMem(tenant, m.refId, shareId, depth + 1, nextVisited);
        for (const n of nested) {
          out.push({
            ...n,
            contextId,
            ...(m.pinnedVersion && !n.versionId ? { versionId: m.pinnedVersion } : {}),
          });
        }
      }
    }
    return out;
  }

  private activeSharesForTargetsMem(tenant: string, targets: readonly ShareTargetPair[]): InMemoryShare[] {
    if (!targets.length) return [];
    const nowMs = Date.now();
    const out: InMemoryShare[] = [];
    for (const sh of this.shares.values()) {
      if (sh.tenant !== tenant || !isShareActive(sh, nowMs)) continue;
      const ctx = this.contexts.get(this.ctxKey(tenant, sh.contextId));
      if (!ctx || ctx.archivedAt) continue;
      if (targets.some((t) => t.targetType === sh.targetType && t.targetId === sh.targetId)) {
        out.push(sh);
      }
    }
    return out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  }

  private resolveSharedGrantsMem(tenant: string, targets: readonly ShareTargetPair[]): ResolvedSourceGrant[] {
    const shares = this.activeSharesForTargetsMem(tenant, targets);
    const out: ResolvedSourceGrant[] = [];
    for (const sh of shares) {
      if (sh.mode === "snapshot" && sh.snapshotId) {
        const snap = this.snapshots.get(this.snapKey(tenant, sh.snapshotId));
        for (const m of snap?.members ?? []) {
          if (m.refType === "file" || m.refType === "prefix" || m.refType === "thread" || m.refType === "dataset") {
            out.push({
              contextId: sh.contextId,
              shareId: sh.id,
              refType: m.refType,
              refScope: m.refScope,
              refId: m.refId,
              ...(m.versionId ? { versionId: m.versionId } : {}),
            });
          }
        }
      } else {
        out.push(...this.expandContextMembersMem(tenant, sh.contextId, sh.id));
      }
    }
    return out;
  }

  private toMemSummary(
    ctx: InMemoryNamedContext,
    sharedVia?: SharedViaInfo,
    memberCountOverride?: number,
    departmentNames?: ReadonlyMap<number, string>,
  ): NamedContextSummary {
    const spaceId = rawSpaceIdFromScope(ctx.scopeId);
    const deptId = departmentIdFromScope(ctx.scopeId);
    const deptName = deptId !== undefined ? departmentNames?.get(deptId) : undefined;
    const memCount = memberCountOverride ?? (this.members.get(this.ctxKey(ctx.tenant, ctx.id))?.length ?? 0);
    const nowMs = Date.now();
    const shCount = sharedVia
      ? 0
      : Array.from(this.shares.values()).filter(
          (s) => s.tenant === ctx.tenant && s.contextId === ctx.id && isShareActive(s, nowMs),
        ).length;
    const expired = isExpiredTimestamp(ctx.expiresAt, nowMs);
    return {
      id: ctx.id,
      level: ctx.level,
      scopeId: ctx.scopeId,
      ...(spaceId ? { spaceId } : {}),
      ...(ctx.threadId ? { threadId: ctx.threadId } : {}),
      ...(deptName ? { departmentName: deptName } : {}),
      name: ctx.name,
      description: ctx.description,
      isDefault: ctx.isDefault,
      verified: ctx.verified,
      sensitivity: ctx.sensitivity ?? "internal",
      ...(ctx.expiresAt ? { expiresAt: ctx.expiresAt } : {}),
      ...(expired ? { expired: true } : {}),
      ...(ctx.rules && Object.keys(ctx.rules).length > 0 ? { rules: ctx.rules } : {}),
      memberCount: memCount,
      shareCount: shCount,
      ...(sharedVia ? { sharedVia } : {}),
      createdBy: ctx.createdBy,
      updatedAt: ctx.updatedAt,
      ...(ctx.archivedAt ? { archivedAt: ctx.archivedAt } : {}),
    };
  }

  private toMemShareRecord(sh: InMemoryShare): ContextShareRecord {
    const snap = sh.snapshotId ? this.snapshots.get(this.snapKey(sh.tenant, sh.snapshotId)) : undefined;
    return {
      id: sh.id,
      contextId: sh.contextId,
      mode: sh.mode,
      ...(sh.snapshotId ? { snapshotId: sh.snapshotId } : {}),
      ...(snap ? { snapshotAt: snap.createdAt } : {}),
      targetType: sh.targetType,
      targetId: sh.targetId,
      permissions: [...sh.permissions],
      canReshare: sh.canReshare,
      grantedBy: sh.grantedBy,
      ...(sh.expiresAt ? { expiresAt: sh.expiresAt } : {}),
      ...(sh.revokedAt ? { revokedAt: sh.revokedAt } : {}),
      createdAt: sh.createdAt,
    };
  }

  async getIndexState(tenant: string): Promise<ContextIndexState> {
    return (
      this.states.get(tenant) ?? {
        tenant,
        activeGeneration: 0,
        activeDims: null,
        activeModel: null,
        buildingGeneration: null,
      }
    );
  }

  async setBuildingGeneration(tenant: string, generation: number | null): Promise<void> {
    const cur = await this.getIndexState(tenant);
    this.states.set(tenant, { ...cur, buildingGeneration: generation });
  }

  async ensureGenerationIndex(generation: number, dims: number): Promise<void> {
    if (!Number.isInteger(generation) || generation <= 0) throw new Error("invalid generation");
    if (!Number.isInteger(dims) || dims < 64 || dims > 4000) throw new Error("invalid dims");
  }

  async activateGeneration(
    tenant: string,
    next: { generation: number; dims: number; model: string },
  ): Promise<{ previousGeneration: number }> {
    const cur = await this.getIndexState(tenant);
    const prev = cur.activeGeneration;
    this.states.set(tenant, {
      tenant,
      activeGeneration: next.generation,
      activeDims: next.dims,
      activeModel: next.model,
      buildingGeneration: null,
    });
    if (prev > 0 && prev !== next.generation) {
      this.chunks = this.chunks.filter((c) => !(c.tenant === tenant && c.embedGeneration === prev));
    }
    return { previousGeneration: prev };
  }

  async upsertSourceStatus(input: UpsertSourceStatusInput): Promise<void> {
    const key = this.sourceKey(input.tenant, input.scope, input.sourceKind, input.sourceId);
    const existing = this.sources.get(key);
    this.sources.set(key, {
      tenant: input.tenant,
      scope: input.scope,
      originThreadId: input.originThreadId ?? existing?.originThreadId ?? null,
      sourceKind: input.sourceKind,
      sourceId: input.sourceId,
      versionId: input.versionId,
      sha256: input.sha256 ?? existing?.sha256 ?? null,
      title: input.title || existing?.title || input.sourceId,
      mediaType: input.mediaType ?? existing?.mediaType ?? null,
      status: input.status,
      errorMessage: input.errorMessage ?? null,
      chunkCount: input.chunkCount ?? existing?.chunkCount ?? 0,
      verified: input.verified ?? existing?.verified ?? false,
      sensitivity: input.sensitivity ?? existing?.sensitivity ?? "internal",
      expiresAt: input.expiresAt !== undefined ? input.expiresAt : (existing?.expiresAt ?? null),
      embedModel: input.embedModel ?? existing?.embedModel ?? null,
      embedGeneration: Math.max(existing?.embedGeneration ?? 0, input.embedGeneration ?? 0),
      updatedAt: new Date().toISOString(),
    });
  }

  async getSourceStatus(
    tenant: string,
    scope: string,
    sourceKind: ContextSourceKind,
    sourceId: string,
  ): Promise<IndexedSourceRecord | null> {
    return this.sources.get(this.sourceKey(tenant, scope, sourceKind, sourceId)) ?? null;
  }

  async listSources(
    tenant: string,
    allowedScopes: readonly string[],
    limit = 50,
    plan?: EffectiveContextPlan,
  ): Promise<ContextListItem[]> {
    const scopeSet = new Set(allowedScopes);
    const excludeConfidential = Boolean(plan?.excludeConfidential);
    const nowMs = Date.now();
    const sharedGrants = plan?.targets.length ? this.resolveSharedGrantsMem(tenant, plan.targets) : [];
    return Array.from(this.sources.values())
      .filter(
        (s) =>
          s.tenant === tenant &&
          s.status !== "deleted" &&
          (!excludeConfidential || s.sensitivity !== "confidential") &&
          (scopeSet.has(s.scope) || sharedGrants.some((g) => sourceMatchesGrant(s, g))),
      )
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
      .slice(0, limit)
      .map((s) => {
        const expiresAt = s.expiresAt ?? undefined;
        const expired = isExpiredTimestamp(expiresAt, nowMs);
        return {
          scope: s.scope,
          sourceKind: s.sourceKind,
          sourceId: s.sourceId,
          title: s.title || s.sourceId,
          status: s.status as IndexStatus,
          chunkCount: s.chunkCount,
          ...(s.originThreadId ? { originThreadId: s.originThreadId } : {}),
          verified: s.verified && !expired,
          sensitivity: s.sensitivity ?? "internal",
          ...(expiresAt ? { expiresAt } : {}),
          ...(expired ? { expired: true } : {}),
          updatedAt: s.updatedAt,
        };
      });
  }

  async listReadySourcesForReindex(tenant: string, limit = 500, offset = 0): Promise<IndexedSourceRecord[]> {
    return Array.from(this.sources.values())
      .filter((s) => s.tenant === tenant && s.status !== "deleted")
      .slice(offset, offset + limit);
  }

  async listReadySourcesCursor(
    tenant: string,
    afterCursor: ContextSourceCursor | null,
    limit = 200,
  ): Promise<{ readonly items: IndexedSourceRecord[]; readonly nextCursor: ContextSourceCursor | null }> {
    const safeLimit = Math.max(1, Math.min(limit, 1000));
    const sorted = Array.from(this.sources.values())
      .filter((s) => s.tenant === tenant && s.status !== "deleted")
      .sort((a, b) => {
        if (a.scope !== b.scope) return a.scope < b.scope ? -1 : 1;
        if (a.sourceKind !== b.sourceKind) return a.sourceKind < b.sourceKind ? -1 : 1;
        return a.sourceId < b.sourceId ? -1 : a.sourceId > b.sourceId ? 1 : 0;
      });
    const filtered = afterCursor
      ? sorted.filter((s) => {
          if (s.scope !== afterCursor.scope) return s.scope > afterCursor.scope;
          if (s.sourceKind !== afterCursor.sourceKind) return s.sourceKind > afterCursor.sourceKind;
          return s.sourceId > afterCursor.sourceId;
        })
      : sorted;
    const hasMore = filtered.length > safeLimit;
    const items = hasMore ? filtered.slice(0, safeLimit) : filtered;
    const last = items[items.length - 1];
    const nextCursor: ContextSourceCursor | null =
      hasMore && last ? { scope: last.scope, sourceKind: last.sourceKind, sourceId: last.sourceId } : null;
    return { items, nextCursor };
  }

  async replaceSourceChunks(input: ReplaceSourceChunksInput): Promise<{ chunkCount: number }> {
    const existingSource = this.sources.get(this.sourceKey(input.tenant, input.scope, input.sourceKind, input.sourceId));
    const effectiveVerified = input.verified ?? existingSource?.verified ?? false;
    const effectiveSensitivity: ContextSensitivity = input.sensitivity ?? existingSource?.sensitivity ?? "internal";
    const effectiveExpiresAt: string | null =
      input.expiresAt !== undefined ? input.expiresAt : (existingSource?.expiresAt ?? null);

    const replaceOthers = input.replaceOtherGenerations ?? true;
    const retained: typeof this.chunks = [];
    for (const c of this.chunks) {
      const sameSource =
        c.tenant === input.tenant && c.scope === input.scope && c.sourceKind === input.sourceKind && c.sourceId === input.sourceId;
      if (!sameSource) {
        retained.push(c);
        continue;
      }
      if (!replaceOthers) {
        if (c.embedGeneration !== input.embedGeneration || !c.isCurrent) retained.push(c);
        continue;
      }
      // Preserve old version chunks as `isCurrent = false` when referenced by an active snapshot or pinned member.
      if (c.versionId !== input.versionId && this.isVersionPinnedMem(input.tenant, input.scope, input.sourceId, c.versionId)) {
        retained.push({ ...c, isCurrent: false });
      }
    }
    this.chunks = retained;

    for (const ch of input.chunks) {
      this.chunks.push({
        id: this.nextId++,
        tenant: input.tenant,
        isCurrent: true,
        scope: input.scope,
        originThreadId: input.originThreadId ?? null,
        sourceKind: input.sourceKind,
        sourceId: input.sourceId,
        versionId: input.versionId,
        chunkIndex: ch.chunkIndex,
        parentId: ch.parentId,
        modality: ch.modality,
        title: ch.title,
        sectionPath: ch.sectionPath,
        body: ch.body,
        anchor: ch.anchor,
        verified: effectiveVerified,
        sensitivity: effectiveSensitivity,
        expiresAt: effectiveExpiresAt,
        embedding: ch.embedding ?? null,
        embedModel: input.embedModel,
        embedDims: ch.embedding?.length ? input.embedDims : 0,
        embedGeneration: input.embedGeneration,
      });
    }
    await this.upsertSourceStatus({
      tenant: input.tenant,
      scope: input.scope,
      originThreadId: input.originThreadId ?? null,
      sourceKind: input.sourceKind,
      sourceId: input.sourceId,
      versionId: input.versionId,
      sha256: input.sha256 ?? null,
      title: input.title,
      mediaType: input.mediaType ?? null,
      status: "ready",
      chunkCount: input.chunks.length,
      verified: effectiveVerified,
      sensitivity: effectiveSensitivity,
      expiresAt: effectiveExpiresAt,
      embedModel: input.embedModel,
      embedGeneration: input.embedGeneration,
    });
    const curState = await this.getIndexState(input.tenant);
    if (curState.activeGeneration === 0 && input.embedGeneration > 0 && input.embedDims >= 64) {
      this.states.set(input.tenant, {
        tenant: input.tenant,
        activeGeneration: input.embedGeneration,
        activeDims: input.embedDims,
        activeModel: input.embedModel,
        buildingGeneration: curState.buildingGeneration,
      });
    }
    return { chunkCount: input.chunks.length };
  }

  async deleteSource(tenant: string, scope: string, sourceKind: ContextSourceKind, sourceId: string): Promise<void> {
    this.chunks = this.chunks.filter(
      (c) => !(c.tenant === tenant && c.scope === scope && c.sourceKind === sourceKind && c.sourceId === sourceId),
    );
    const key = this.sourceKey(tenant, scope, sourceKind, sourceId);
    const existing = this.sources.get(key);
    if (existing) {
      this.sources.set(key, { ...existing, status: "deleted", chunkCount: 0, updatedAt: new Date().toISOString() });
    }
  }

  async search(input: ContextStoreSearchInput): Promise<ContextSearchResponse> {
    if (this.simulateUnavailable) {
      if (this.fallbackSearch) {
        const fb = await this.fallbackSearch.search({
          tenant: input.plan.tenant,
          allowedScopes: input.plan.allowedScopes,
          query: input.query,
          limit: input.limit,
          offset: 0,
        });
        const hits: ContextSearchHit[] = fb.hits.map((h, idx) => ({
          chunkId: 0,
          citationId: `S${idx + 1}`,
          sourceKind: h.filePath ? "file" : "thread",
          sourceId: h.filePath ?? h.messageId ?? h.id,
          scope: h.scope === "space" && h.spaceId ? `shared:${h.spaceId}` : input.plan.primaryScope,
          ...(h.spaceId ? { spaceId: h.spaceId } : {}),
          ...(h.filePath ? { filePath: h.filePath } : {}),
          modality: "text",
          title: h.title,
          sectionPath: "",
          snippet: h.snippet,
          anchor: h.filePath
            ? { kind: "doc", quote: h.snippet.slice(0, 200) }
            : { kind: "message", messageId: h.messageId ?? h.id },
          score: h.score,
          verified: false,
          untrusted: true,
        }));
        return {
          hits,
          degraded: true,
          degradedReason: "context_db_unavailable",
          containsSharedContext: hits.some((h) => isSharedOrOrgScope(h.scope)),
        };
      }
      return { hits: [], degraded: true, degradedReason: "context_db_unavailable", containsSharedContext: false };
    }

    const nowMs = Date.now();
    const state = await this.getIndexState(input.plan.tenant);
    const scopeSet = new Set(input.plan.allowedScopes);
    const excludeConfidential = Boolean(input.plan.excludeConfidential);
    const modSet = input.modalities?.length ? new Set(input.modalities) : null;
    const allowedConnSet = new Set((input.allowedConnections ?? []).map(normalizeConnectionId).filter(Boolean));
    const sharedGrants = this.resolveSharedGrantsMem(input.plan.tenant, input.plan.targets);

    let filterGrants: ResolvedSourceGrant[] | null = null;
    if (input.plan.contextIds?.length) {
      const wanted = new Set(input.plan.contextIds);
      filterGrants = [];
      for (const g of sharedGrants) {
        if (wanted.has(g.contextId)) filterGrants.push(g);
      }
      for (const id of wanted) {
        const ctx = this.contexts.get(this.ctxKey(input.plan.tenant, id));
        if (ctx && !ctx.archivedAt && scopeSet.has(ctx.scopeId)) {
          filterGrants.push(...this.expandContextMembersMem(input.plan.tenant, id));
        }
      }
    }

    const canVector = Boolean(
      input.queryEmbedding?.length &&
        state.activeGeneration > 0 &&
        state.activeDims === input.queryEmbedding.length,
    );

    if (filterGrants && filterGrants.length === 0) {
      const degraded = !canVector;
      return {
        hits: [],
        degraded,
        ...(degraded ? { degradedReason: state.activeGeneration === 0 ? "embeddings_disabled" : "lexical_only" } : {}),
        ...(state.activeGeneration > 0 ? { generation: state.activeGeneration } : {}),
        containsSharedContext: false,
      };
    }

    type CandidateChunk = {
      chunk: InMemoryChunk;
      contextId?: string;
      shareId?: string;
    };
    const pool: CandidateChunk[] = [];
    for (const c of this.chunks) {
      if (c.tenant !== input.plan.tenant) continue;
      if (excludeConfidential && c.sensitivity === "confidential") continue;
      if (modSet && !modSet.has(c.modality)) continue;
      if (c.sourceKind === "connection" && !allowedConnSet.has(connectionIdFromSourceId(c.sourceId))) continue;

      if (filterGrants) {
        const matched = filterGrants.find((g) => chunkMatchesGrant(c, g));
        if (!matched) continue;
        if (!matched.versionId && state.activeGeneration !== 0 && c.embedGeneration !== state.activeGeneration && c.embedGeneration !== 0) {
          continue;
        }
        pool.push({
          chunk: c,
          contextId: matched.contextId,
          ...(matched.shareId ? { shareId: matched.shareId } : {}),
        });
      } else {
        const nativeOk =
          c.isCurrent &&
          scopeSet.has(c.scope) &&
          (state.activeGeneration === 0 || c.embedGeneration === state.activeGeneration || c.embedGeneration === 0);
        const matchedShared = sharedGrants.find((g) => chunkMatchesGrant(c, g));
        const sharedOk = Boolean(
          matchedShared &&
            (matchedShared.versionId ||
              state.activeGeneration === 0 ||
              c.embedGeneration === state.activeGeneration ||
              c.embedGeneration === 0),
        );
        if (!nativeOk && !sharedOk) continue;
        pool.push({
          chunk: c,
          ...(matchedShared ? { contextId: matchedShared.contextId, ...(matchedShared.shareId ? { shareId: matchedShared.shareId } : {}) } : {}),
        });
      }
    }

    const tokens = Array.from(input.query.toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)).map((m) => m[0]);
    const ftsRanked = pool
      .map((item) => {
        const hay = `${item.chunk.title} ${item.chunk.sectionPath} ${item.chunk.body}`.toLowerCase();
        const matches = tokens.reduce((acc, t) => acc + (hay.includes(t) ? 1 : 0), 0);
        return { item, matches };
      })
      .filter((x) => x.matches > 0)
      .sort((a, b) => b.matches - a.matches);

    const vecRanked =
      canVector && input.queryEmbedding
        ? pool
            .filter((item) => item.chunk.embedding && item.chunk.embedGeneration === state.activeGeneration)
            .map((item) => ({ item, sim: cosineSimilarity(item.chunk.embedding!, input.queryEmbedding!) }))
            .sort((a, b) => b.sim - a.sim)
        : [];

    const byId = new Map<
      number,
      { row: StoredChunkRow; rankFts?: number; rankVec?: number; contextId?: string; shareId?: string }
    >();
    ftsRanked.forEach(({ item }, idx) =>
      byId.set(item.chunk.id, {
        row: item.chunk,
        rankFts: idx + 1,
        ...(item.contextId ? { contextId: item.contextId } : {}),
        ...(item.shareId ? { shareId: item.shareId } : {}),
      }),
    );
    vecRanked.forEach(({ item }, idx) => {
      const ex = byId.get(item.chunk.id);
      if (ex) ex.rankVec = idx + 1;
      else
        byId.set(item.chunk.id, {
          row: item.chunk,
          rankVec: idx + 1,
          ...(item.contextId ? { contextId: item.contextId } : {}),
          ...(item.shareId ? { shareId: item.shareId } : {}),
        });
    });

    const rrfCandidates: RankedSearchCandidate[] = Array.from(byId.values())
      .map(({ row, rankFts, rankVec, contextId, shareId }) => {
        const rrf = (rankFts ? 1 / (60 + rankFts) : 0) + (rankVec ? 1 / (60 + rankVec) : 0);
        const baseWeight = scopeLevelWeight(row.scope, row.originThreadId, input.plan.threadId);
        const weight = shareId ? Math.max(baseWeight, SHARED_CONTEXT_WEIGHT) : baseWeight;
        const { bonus } = computeCurationAdjustment(row.verified, row.expiresAt, nowMs);
        return {
          row,
          score: rrf * weight + bonus,
          weight,
          bonus,
          ...(contextId ? { contextId } : {}),
          ...(shareId ? { shareId } : {}),
        };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, Math.max(input.limit, RERANK_CANDIDATE_LIMIT));

    const { items: finalRanked, reranked } = await applyOptionalRerank(input.query, rrfCandidates, input.limit, input.rerank);

    const hits = finalRanked.map((x, idx) =>
      toSearchHit(x.row, idx, x.score, {
        ...(x.contextId ? { contextId: x.contextId } : {}),
        ...(x.shareId ? { shareId: x.shareId } : {}),
        ...(input.departmentNames ? { departmentNames: input.departmentNames } : {}),
        nowMs,
      }),
    );
    const degraded = !canVector;
    if (input.runId) {
      this.retrievalLog.push({
        tenant: input.plan.tenant,
        runId: input.runId,
        mode: input.mode,
        scopes: [...input.plan.allowedScopes],
        chunkIds: hits.map((h) => h.chunkId),
        degraded,
      });
    }
    return {
      hits,
      degraded,
      ...(degraded ? { degradedReason: state.activeGeneration === 0 ? "embeddings_disabled" : "lexical_only" } : {}),
      ...(state.activeGeneration > 0 ? { generation: state.activeGeneration } : {}),
      ...(input.rerank ? { reranked } : {}),
      containsSharedContext: hits.some((h) => Boolean(h.shareId) || isSharedOrOrgScope(h.scope)),
    };
  }

  async readSourceChunks(
    tenant: string,
    allowedScopes: readonly string[],
    sourceId: string,
    opts?: {
      scope?: string;
      versionId?: string;
      plan?: EffectiveContextPlan;
      anchor?: ContextAnchor;
      expandSiblings?: boolean;
      limit?: number;
    },
  ): Promise<StoredChunkRow[]> {
    const state = await this.getIndexState(tenant);
    const directAllowed = opts?.scope ? allowedScopes.includes(opts.scope) : allowedScopes.length > 0;
    const queryScopes = new Set<string>(directAllowed ? (opts?.scope ? [opts.scope] : allowedScopes) : []);
    let pinnedVersion: string | undefined = opts?.versionId;

    if (opts?.plan?.targets.length) {
      const grants = this.resolveSharedGrantsMem(tenant, opts.plan.targets);
      const matching = grants.filter((g) => {
        if (opts.scope && g.refScope !== opts.scope) return false;
        if (opts.versionId && g.versionId && g.versionId !== opts.versionId) return false;
        return (
          (g.refType === "file" && g.refId === sourceId) ||
          (g.refType === "prefix" && sourceId.startsWith(g.refId)) ||
          (g.refType === "thread" && (sourceId === `thread:${g.refId}` || sourceId === g.refId)) ||
          (g.refType === "dataset" && (sourceId === `dataset:${g.refId}` || sourceId === g.refId))
        );
      });
      if (matching.length > 0) {
        const first = matching[0]!;
        queryScopes.add(first.refScope);
        if (!pinnedVersion && first.versionId) pinnedVersion = first.versionId;
      }
    }

    if (!queryScopes.size) return [];
    const excludeConfidential = Boolean(opts?.plan?.excludeConfidential);

    const all = this.chunks
      .filter((c) => {
        if (c.tenant !== tenant || !queryScopes.has(c.scope) || c.sourceId !== sourceId) return false;
        if (excludeConfidential && c.sensitivity === "confidential") return false;
        if (pinnedVersion) return c.versionId === pinnedVersion;
        return (
          c.isCurrent &&
          (state.activeGeneration === 0 || c.embedGeneration === state.activeGeneration || c.embedGeneration === 0)
        );
      })
      .sort((a, b) => a.chunkIndex - b.chunkIndex);
    return filterChunksByAnchor(all, opts?.anchor, opts?.expandSiblings ?? true, opts?.limit ?? 12);
  }

  async listContexts(
    tenant: string,
    opts: {
      scopeId: string;
      allowedScopes?: readonly string[];
      targets: readonly ShareTargetPair[];
      includeShared?: boolean;
      departmentNames?: ReadonlyMap<number, string>;
    },
  ): Promise<NamedContextSummary[]> {
    const own = Array.from(this.contexts.values())
      .filter((c) => c.tenant === tenant && c.scopeId === opts.scopeId && !c.archivedAt)
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
      .map((c) => this.toMemSummary(c, undefined, undefined, opts.departmentNames));
    const seen = new Set(own.map((c) => c.id));

    const orgScopes = new Set((opts.allowedScopes ?? []).filter((s) => isOrgScope(s) && s !== opts.scopeId));
    if (orgScopes.size > 0) {
      const orgItems = Array.from(this.contexts.values())
        .filter((c) => c.tenant === tenant && !c.archivedAt && orgScopes.has(c.scopeId) && !seen.has(c.id))
        .sort((a, b) => {
          if (a.level !== b.level) return a.level === "company" ? -1 : 1;
          if (a.verified !== b.verified) return a.verified ? -1 : 1;
          return a.updatedAt < b.updatedAt ? 1 : -1;
        });
      for (const c of orgItems) {
        seen.add(c.id);
        own.push(this.toMemSummary(c, undefined, undefined, opts.departmentNames));
      }
    }

    if (opts.includeShared !== false && opts.targets.length > 0) {
      for (const sh of this.activeSharesForTargetsMem(tenant, opts.targets)) {
        if (seen.has(sh.contextId)) continue;
        const ctx = this.contexts.get(this.ctxKey(tenant, sh.contextId));
        if (!ctx || ctx.archivedAt) continue;
        seen.add(ctx.id);
        const snap = sh.snapshotId ? this.snapshots.get(this.snapKey(tenant, sh.snapshotId)) : undefined;
        const sharedVia: SharedViaInfo = {
          shareId: sh.id,
          mode: sh.mode,
          ...(sh.snapshotId ? { snapshotId: sh.snapshotId } : {}),
          ...(snap ? { snapshotAt: snap.createdAt } : {}),
          targetType: sh.targetType,
          targetId: sh.targetId,
          grantedBy: sh.grantedBy,
          ...(sh.expiresAt ? { expiresAt: sh.expiresAt } : {}),
        };
        own.push(
          this.toMemSummary(
            ctx,
            sharedVia,
            sh.mode === "snapshot" && snap ? snap.members.length : undefined,
            opts.departmentNames,
          ),
        );
      }
    }
    return own;
  }

  async getContext(
    tenant: string,
    contextId: string,
    opts: {
      scopeId: string;
      allowedScopes?: readonly string[];
      targets: readonly ShareTargetPair[];
      departmentNames?: ReadonlyMap<number, string>;
    },
  ): Promise<NamedContextDetail | null> {
    const ctx = this.contexts.get(this.ctxKey(tenant, contextId));
    if (!ctx || ctx.archivedAt) return null;

    if (ctx.scopeId === opts.scopeId) {
      const nowMs = Date.now();
      const shares = Array.from(this.shares.values())
        .filter((s) => s.tenant === tenant && s.contextId === contextId && isShareActive(s, nowMs))
        .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
        .map((s) => this.toMemShareRecord(s));
      return {
        ...this.toMemSummary(ctx, undefined, undefined, opts.departmentNames),
        members: [...(this.members.get(this.ctxKey(tenant, contextId)) ?? [])],
        shares,
        readOnly: ctx.level === "department" || ctx.level === "company",
      };
    }

    const isAllowedOrg =
      (ctx.level === "department" || ctx.level === "company") && Boolean(opts.allowedScopes?.includes(ctx.scopeId));
    if (isAllowedOrg) {
      return {
        ...this.toMemSummary(ctx, undefined, undefined, opts.departmentNames),
        shareCount: 0,
        members: [...(this.members.get(this.ctxKey(tenant, contextId)) ?? [])],
        readOnly: true,
      };
    }

    const share = this.activeSharesForTargetsMem(tenant, opts.targets).find((s) => s.contextId === contextId);
    if (!share) return null;
    const snap = share.snapshotId ? this.snapshots.get(this.snapKey(tenant, share.snapshotId)) : undefined;
    const sharedVia: SharedViaInfo = {
      shareId: share.id,
      mode: share.mode,
      ...(share.snapshotId ? { snapshotId: share.snapshotId } : {}),
      ...(snap ? { snapshotAt: snap.createdAt } : {}),
      targetType: share.targetType,
      targetId: share.targetId,
      grantedBy: share.grantedBy,
      ...(share.expiresAt ? { expiresAt: share.expiresAt } : {}),
    };
    const members: ContextMember[] =
      share.mode === "snapshot" && snap
        ? snap.members.map((m) => ({
            refType: m.refType,
            refScope: m.refScope,
            refId: m.refId,
            ...(m.versionId ? { pinnedVersion: m.versionId } : {}),
            ...(m.label ? { label: m.label } : {}),
            addedBy: share.grantedBy,
            addedAt: snap.createdAt,
          }))
        : [...(this.members.get(this.ctxKey(tenant, contextId)) ?? [])];

    return {
      ...this.toMemSummary(ctx, sharedVia, members.length, opts.departmentNames),
      members,
      readOnly: true,
    };
  }

  async createContext(tenant: string, input: CreateContextStoreInput): Promise<NamedContextDetail> {
    const id = newNamedContextId();
    const nowIso = new Date().toISOString();
    const level = input.level ?? levelForScope(input.scopeId, input.threadId);
    const ctx: InMemoryNamedContext = {
      tenant,
      id,
      level,
      scopeId: input.scopeId,
      ...(input.threadId ? { threadId: input.threadId } : {}),
      name: input.name.trim(),
      description: input.description ?? "",
      ...(input.rules ? { rules: input.rules } : {}),
      isDefault: Boolean(input.isDefault),
      verified: Boolean(input.verified),
      sensitivity: input.sensitivity ?? "internal",
      ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
      createdBy: input.createdBy,
      updatedAt: nowIso,
    };
    this.contexts.set(this.ctxKey(tenant, id), ctx);
    const list: ContextMember[] = [];
    for (const m of input.members ?? []) {
      const refScope = m.refScope ?? input.scopeId;
      if (!list.some((e) => e.refType === m.refType && e.refScope === refScope && e.refId === m.refId)) {
        list.push({
          refType: m.refType,
          refScope,
          refId: m.refId,
          ...(m.pinnedVersion ? { pinnedVersion: m.pinnedVersion } : {}),
          ...(m.label ? { label: m.label } : {}),
          addedBy: input.createdBy,
          addedAt: nowIso,
        });
      }
    }
    this.members.set(this.ctxKey(tenant, id), list);
    return {
      ...this.toMemSummary(ctx),
      members: [...list],
      shares: [],
      readOnly: level === "department" || level === "company",
    };
  }

  async updateContext(
    tenant: string,
    contextId: string,
    scopeId: string,
    patch: { name?: string; description?: string; archive?: boolean },
  ): Promise<NamedContextSummary | null> {
    const ctx = this.contexts.get(this.ctxKey(tenant, contextId));
    if (!ctx || ctx.scopeId !== scopeId) return null;
    if (patch.name !== undefined) ctx.name = patch.name.trim();
    if (patch.description !== undefined) ctx.description = patch.description;
    if (patch.archive === true) ctx.archivedAt = new Date().toISOString();
    else if (patch.archive === false) delete ctx.archivedAt;
    ctx.updatedAt = new Date().toISOString();
    return this.toMemSummary(ctx);
  }

  async addContextMembers(
    tenant: string,
    contextId: string,
    scopeId: string,
    addedBy: string,
    members: readonly ContextMemberInput[],
  ): Promise<ContextMember[] | null> {
    const ctx = this.contexts.get(this.ctxKey(tenant, contextId));
    if (!ctx || ctx.scopeId !== scopeId || ctx.archivedAt) return null;
    const key = this.ctxKey(tenant, contextId);
    const list = this.members.get(key) ?? [];
    const nowIso = new Date().toISOString();
    for (const m of members) {
      const refScope = m.refScope ?? scopeId;
      const idx = list.findIndex((e) => e.refType === m.refType && e.refScope === refScope && e.refId === m.refId);
      if (idx >= 0) {
        const cur = list[idx]!;
        list[idx] = {
          ...cur,
          ...(m.pinnedVersion ? { pinnedVersion: m.pinnedVersion } : {}),
          ...(m.label ? { label: m.label } : {}),
        };
      } else {
        list.push({
          refType: m.refType,
          refScope,
          refId: m.refId,
          ...(m.pinnedVersion ? { pinnedVersion: m.pinnedVersion } : {}),
          ...(m.label ? { label: m.label } : {}),
          addedBy,
          addedAt: nowIso,
        });
      }
    }
    this.members.set(key, list);
    ctx.updatedAt = nowIso;
    return [...list];
  }

  async removeContextMember(
    tenant: string,
    contextId: string,
    scopeId: string,
    member: { refType: ContextMemberRefType; refScope: string; refId: string },
  ): Promise<ContextMember[] | null> {
    const ctx = this.contexts.get(this.ctxKey(tenant, contextId));
    if (!ctx || ctx.scopeId !== scopeId || ctx.archivedAt) return null;
    const key = this.ctxKey(tenant, contextId);
    const next = (this.members.get(key) ?? []).filter(
      (e) => !(e.refType === member.refType && e.refScope === member.refScope && e.refId === member.refId),
    );
    this.members.set(key, next);
    ctx.updatedAt = new Date().toISOString();
    return [...next];
  }

  async shareContext(
    tenant: string,
    contextId: string,
    scopeId: string,
    grantedBy: string,
    input: ShareContextRequest,
  ): Promise<ContextShareRecord | null> {
    const ctx = this.contexts.get(this.ctxKey(tenant, contextId));
    if (!ctx || ctx.scopeId !== scopeId || ctx.archivedAt) return null;

    const nowIso = new Date().toISOString();
    let snapshotId: string | undefined;

    if (input.mode === "snapshot") {
      const expanded = this.expandContextMembersMem(tenant, contextId);
      const snapMembers: ContextSnapshotMember[] = [];
      const dedup = new Set<string>();
      const activeSources = Array.from(this.sources.values()).filter((s) => s.tenant === tenant && s.status !== "deleted");

      for (const g of expanded) {
        if (g.refType === "file") {
          const src = activeSources.find((s) => s.scope === g.refScope && s.sourceId === g.refId);
          const ver = g.versionId ?? src?.versionId;
          const key = `file\0${g.refScope}\0${g.refId}\0${ver ?? ""}`;
          if (!dedup.has(key)) {
            dedup.add(key);
            snapMembers.push({
              refType: "file",
              refScope: g.refScope,
              refId: g.refId,
              ...(ver ? { versionId: ver } : {}),
              ...(src?.sha256 ? { sha256: src.sha256 } : {}),
              ...(src?.title ? { label: src.title } : {}),
            });
          }
        } else if (g.refType === "prefix") {
          for (const s of activeSources.filter((x) => x.scope === g.refScope && x.sourceId.startsWith(g.refId))) {
            const key = `file\0${g.refScope}\0${s.sourceId}\0${s.versionId}`;
            if (!dedup.has(key)) {
              dedup.add(key);
              snapMembers.push({
                refType: "file",
                refScope: g.refScope,
                refId: s.sourceId,
                versionId: s.versionId,
                ...(s.sha256 ? { sha256: s.sha256 } : {}),
                ...(s.title ? { label: s.title } : {}),
              });
            }
          }
        } else if (g.refType === "thread") {
          for (const s of activeSources.filter(
            (x) => x.scope === g.refScope && (x.sourceId === `thread:${g.refId}` || x.originThreadId === g.refId),
          )) {
            const refType = s.sourceKind === "thread" ? "thread" : "file";
            const refId = s.sourceKind === "thread" ? g.refId : s.sourceId;
            const key = `${refType}\0${g.refScope}\0${refId}\0${s.versionId}`;
            if (!dedup.has(key)) {
              dedup.add(key);
              snapMembers.push({
                refType,
                refScope: g.refScope,
                refId,
                versionId: s.versionId,
                ...(s.sha256 ? { sha256: s.sha256 } : {}),
                ...(s.title ? { label: s.title } : {}),
              });
            }
          }
        } else if (g.refType === "dataset") {
          const ds = this.datasets.get(this.datasetKey(tenant, g.refId));
          const ver = g.versionId ?? ds?.versionId;
          const key = `dataset\0${g.refScope}\0${g.refId}\0${ver ?? ""}`;
          if (!dedup.has(key)) {
            dedup.add(key);
            snapMembers.push({
              refType: "dataset",
              refScope: g.refScope,
              refId: g.refId,
              ...(ver ? { versionId: ver } : {}),
              ...(ds?.name ? { label: ds.name } : {}),
            });
          }
        }
      }

      snapshotId = newContextSnapshotId();
      this.snapshots.set(this.snapKey(tenant, snapshotId), {
        tenant,
        id: snapshotId,
        contextId,
        members: snapMembers,
        createdBy: grantedBy,
        createdAt: nowIso,
      });
    }

    const shareId = newContextShareId();
    const share: InMemoryShare = {
      tenant,
      id: shareId,
      contextId,
      mode: input.mode,
      ...(snapshotId ? { snapshotId } : {}),
      targetType: input.targetType,
      targetId: input.targetId,
      permissions: ["search", "read"],
      canReshare: false,
      grantedBy,
      ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
      createdAt: nowIso,
    };
    this.shares.set(this.shareKey(tenant, shareId), share);
    return this.toMemShareRecord(share);
  }

  async revokeContextShare(tenant: string, contextId: string, shareId: string, scopeId: string): Promise<boolean> {
    const ctx = this.contexts.get(this.ctxKey(tenant, contextId));
    if (!ctx || ctx.scopeId !== scopeId) return false;
    const share = this.shares.get(this.shareKey(tenant, shareId));
    if (!share || share.contextId !== contextId || share.revokedAt) return false;
    share.revokedAt = new Date().toISOString();
    return true;
  }

  async listActiveContexts(
    tenant: string,
    plan: EffectiveContextPlan,
    opts?: { spaceTitle?: string; threadTitle?: string; departmentNames?: ReadonlyMap<number, string> },
  ): Promise<ActiveContextsResponse> {
    const nowMs = Date.now();
    const items: ActiveContextChip[] = [];
    if (plan.isSharedSpace) {
      if (plan.threadId) {
        items.push({ kind: "thread", id: `thread:${plan.threadId}`, label: opts?.threadTitle || "Тред" });
      }
      items.push({
        kind: "space",
        id: plan.primaryScope,
        label: opts?.spaceTitle || rawSpaceIdFromScope(plan.primaryScope) || "Пространство",
        sourceScope: plan.primaryScope,
      });
    } else {
      items.push({ kind: "personal", id: plan.primaryScope, label: "Мои файлы", sourceScope: plan.primaryScope });
    }

    const deptScopes = plan.allowedScopes.filter((s) => s.startsWith("dept:"));
    let hasDepartmentContext = false;
    for (const scope of deptScopes) {
      const ctxList = Array.from(this.contexts.values())
        .filter((c) => c.tenant === tenant && !c.archivedAt && c.scopeId === scope)
        .sort((a, b) => {
          if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
          if (a.verified !== b.verified) return a.verified ? -1 : 1;
          return a.updatedAt < b.updatedAt ? 1 : -1;
        });
      const srcList = Array.from(this.sources.values()).filter(
        (s) => s.tenant === tenant && s.status !== "deleted" && s.scope === scope,
      );
      if (!ctxList.length && !srcList.length) continue;
      hasDepartmentContext = true;
      const primary = ctxList[0];
      const deptId = departmentIdFromScope(scope);
      const deptName = deptId !== undefined ? opts?.departmentNames?.get(deptId) : undefined;
      const expiresAt = primary?.expiresAt;
      const expired = isExpiredTimestamp(expiresAt, nowMs);
      const anySrcVerified = srcList.some((s) => s.verified && !isExpiredTimestamp(s.expiresAt, nowMs));
      const verified = Boolean((primary?.verified && !expired) || anySrcVerified);
      items.push({
        kind: "department",
        id: primary ? primary.id : scope,
        label: deptName || primary?.name || "Департамент",
        ...(primary
          ? { contextId: primary.id, memberCount: this.members.get(this.ctxKey(tenant, primary.id))?.length ?? 0 }
          : {}),
        sourceScope: scope,
        level: "department",
        ...(deptName ? { departmentName: deptName } : {}),
        ...(verified ? { verified: true } : {}),
        ...(primary?.sensitivity ? { sensitivity: primary.sensitivity } : {}),
        ...(expiresAt ? { expiresAt } : {}),
        ...(expired ? { expired: true } : {}),
      });
    }

    const companyScope = `company:${tenant}`;
    const companyCtxList = Array.from(this.contexts.values())
      .filter((c) => c.tenant === tenant && !c.archivedAt && c.scopeId === companyScope)
      .sort((a, b) => {
        if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
        if (a.verified !== b.verified) return a.verified ? -1 : 1;
        return a.updatedAt < b.updatedAt ? 1 : -1;
      });
    const companySrcList = Array.from(this.sources.values()).filter(
      (s) => s.tenant === tenant && s.status !== "deleted" && s.scope === companyScope,
    );
    const hasCompanyContext = companyCtxList.length > 0 || companySrcList.length > 0;
    if (hasCompanyContext) {
      const primary = companyCtxList[0];
      const expiresAt = primary?.expiresAt;
      const expired = isExpiredTimestamp(expiresAt, nowMs);
      const anySrcVerified = companySrcList.some((s) => s.verified && !isExpiredTimestamp(s.expiresAt, nowMs));
      const verified = Boolean((primary?.verified && !expired) || anySrcVerified);
      items.push({
        kind: "company",
        id: primary ? primary.id : companyScope,
        label: primary?.name || "Компания",
        ...(primary
          ? { contextId: primary.id, memberCount: this.members.get(this.ctxKey(tenant, primary.id))?.length ?? 0 }
          : {}),
        sourceScope: companyScope,
        level: "company",
        ...(verified ? { verified: true } : {}),
        ...(primary?.sensitivity ? { sensitivity: primary.sensitivity } : {}),
        ...(expiresAt ? { expiresAt } : {}),
        ...(expired ? { expired: true } : {}),
      });
    }

    for (const sh of this.activeSharesForTargetsMem(tenant, plan.targets)) {
      const ctx = this.contexts.get(this.ctxKey(tenant, sh.contextId));
      if (!ctx || ctx.archivedAt) continue;
      const snap = sh.snapshotId ? this.snapshots.get(this.snapKey(tenant, sh.snapshotId)) : undefined;
      const expired = isExpiredTimestamp(ctx.expiresAt, nowMs);
      items.push({
        kind: "named",
        id: sh.id,
        label: ctx.name,
        contextId: ctx.id,
        shareId: sh.id,
        mode: sh.mode,
        ...(snap ? { snapshotAt: snap.createdAt } : {}),
        memberCount:
          sh.mode === "snapshot" && snap ? snap.members.length : (this.members.get(this.ctxKey(tenant, ctx.id))?.length ?? 0),
        sourceScope: ctx.scopeId,
        level: ctx.level,
        verified: ctx.verified && !expired,
        sensitivity: ctx.sensitivity,
        ...(ctx.expiresAt ? { expiresAt: ctx.expiresAt } : {}),
        ...(expired ? { expired: true } : {}),
      });
    }

    return { items, hasDepartmentContext, hasCompanyContext };
  }

  async hasContextShareForSource(
    tenant: string,
    plan: EffectiveContextPlan,
    sourceScope: string,
    sourceId: string,
    versionId?: string,
  ): Promise<{ allowed: boolean; pinnedVersion?: string; shareId?: string; contextId?: string }> {
    const grants = this.resolveSharedGrantsMem(tenant, plan.targets);
    for (const g of grants) {
      if (g.refScope !== sourceScope) continue;
      if (versionId && g.versionId && g.versionId !== versionId) continue;
      const matches =
        (g.refType === "file" && g.refId === sourceId) ||
        (g.refType === "prefix" && sourceId.startsWith(g.refId)) ||
        (g.refType === "thread" && (sourceId === `thread:${g.refId}` || sourceId === g.refId)) ||
        (g.refType === "dataset" && (sourceId === `dataset:${g.refId}` || sourceId === g.refId));
      if (matches) {
        return {
          allowed: true,
          ...(g.versionId ? { pinnedVersion: g.versionId } : {}),
          ...(g.shareId ? { shareId: g.shareId } : {}),
          contextId: g.contextId,
        };
      }
    }
    return { allowed: false };
  }

  async canReferenceContext(tenant: string, callerScopeId: string, targetContextId: string): Promise<boolean> {
    const ctx = this.contexts.get(this.ctxKey(tenant, targetContextId));
    if (!ctx || ctx.archivedAt) return false;
    if (ctx.scopeId === callerScopeId) return true;
    const rawSpace = rawSpaceIdFromScope(callerScopeId);
    const targets: ShareTargetPair[] = rawSpace
      ? [{ targetType: "space", targetId: rawSpace }]
      : [{ targetType: "user", targetId: callerScopeId.replace(/^personal:/, "") }];
    return this.activeSharesForTargetsMem(tenant, targets).some((s) => s.contextId === targetContextId && s.canReshare);
  }

  // --- Stage 4: Editable PG Datasets & DB Semantic Catalog (In-Memory) -----------------------

  private datasetKey(tenant: string, datasetId: string): string {
    return `${tenant}\0${datasetId}`;
  }

  private catalogConnKey(tenant: string, connectionId: string): string {
    return `${tenant}\0${normalizeConnectionId(connectionId)}`;
  }

  private toDatasetSummary(ds: InMemoryDataset): ContextDatasetSummary {
    return {
      id: ds.id,
      scope: ds.scope,
      name: ds.name,
      description: ds.description,
      columns: [...ds.columns],
      rowCount: ds.rows.length,
      versionId: ds.versionId,
      createdBy: ds.createdBy,
      updatedAt: ds.updatedAt,
      ...(ds.archivedAt ? { archivedAt: ds.archivedAt } : {}),
    };
  }

  private isSourceConfidentialMem(tenant: string, scope: string, sourceKind: ContextSourceKind, sourceId: string): boolean {
    const src = this.sources.get(this.sourceKey(tenant, scope, sourceKind, sourceId));
    return src?.sensitivity === "confidential";
  }

  async listDatasets(tenant: string, plan: EffectiveContextPlan, limit = 50): Promise<ContextDatasetSummary[]> {
    const scopeSet = new Set(plan.allowedScopes);
    const excludeConfidential = Boolean(plan.excludeConfidential);
    const datasetGrants = plan.targets.length
      ? this.resolveSharedGrantsMem(tenant, plan.targets).filter((g) => g.refType === "dataset")
      : [];
    return Array.from(this.datasets.values())
      .filter(
        (ds) =>
          ds.tenant === tenant &&
          !ds.archivedAt &&
          (scopeSet.has(ds.scope) || datasetGrants.some((g) => g.refScope === ds.scope && g.refId === ds.id)) &&
          !(excludeConfidential && this.isSourceConfidentialMem(tenant, ds.scope, "table", `dataset:${ds.id}`)),
      )
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
      .slice(0, Math.max(1, Math.min(limit, 200)))
      .map((ds) => this.toDatasetSummary(ds));
  }

  async getDataset(
    tenant: string,
    datasetId: string,
    plan: EffectiveContextPlan,
    opts?: { includeRows?: boolean; rowLimit?: number },
  ): Promise<{ dataset: ContextDatasetRecord; readOnly: boolean; sharedVia?: { shareId?: string; contextId?: string } } | null> {
    const ds = this.datasets.get(this.datasetKey(tenant, datasetId));
    if (!ds || ds.archivedAt) return null;
    if (plan.excludeConfidential && this.isSourceConfidentialMem(tenant, ds.scope, "table", `dataset:${ds.id}`)) {
      return null;
    }
    let allowed = plan.allowedScopes.includes(ds.scope);
    let sharedVia: { shareId?: string; contextId?: string } | undefined;
    if (!allowed && plan.targets.length > 0) {
      const match = this.resolveSharedGrantsMem(tenant, plan.targets).find(
        (g) => g.refType === "dataset" && g.refScope === ds.scope && g.refId === ds.id,
      );
      if (match) {
        allowed = true;
        sharedVia = {
          ...(match.shareId ? { shareId: match.shareId } : {}),
          contextId: match.contextId,
        };
      }
    }
    if (!allowed) return null;
    const rowLimit = Math.max(1, Math.min(opts?.rowLimit ?? 1000, 100_000));
    const rows = opts?.includeRows === false ? [] : ds.rows.slice(0, rowLimit);
    return {
      dataset: {
        ...this.toDatasetSummary(ds),
        rows,
      },
      readOnly: ds.scope !== plan.primaryScope,
      ...(sharedVia ? { sharedVia } : {}),
    };
  }

  async createDataset(tenant: string, input: CreateDatasetStoreInput): Promise<ContextDatasetRecord> {
    const id = newDatasetId();
    const versionId = newDatasetVersionId();
    const nowIso = new Date().toISOString();
    const ds: InMemoryDataset = {
      tenant,
      id,
      scope: input.scope,
      name: input.name.trim(),
      description: input.description ?? "",
      columns: [...input.columns],
      rows: input.rows ? input.rows.map((r) => ({ ...r })) : [],
      versionId,
      createdBy: input.createdBy,
      updatedAt: nowIso,
    };
    this.datasets.set(this.datasetKey(tenant, id), ds);
    const record: ContextDatasetRecord = { ...this.toDatasetSummary(ds), rows: [...ds.rows] };
    const state = await this.getIndexState(tenant);
    await this.replaceSourceChunks({
      tenant,
      scope: ds.scope,
      sourceKind: "table",
      sourceId: `dataset:${ds.id}`,
      versionId: ds.versionId,
      title: ds.name,
      mediaType: "application/vnd.megabrain.dataset+json",
      embedModel: state.activeModel ?? "lexical-only",
      embedDims: 0,
      embedGeneration: state.activeGeneration,
      chunks: [buildDatasetSchemaChunk(record)],
    });
    return record;
  }

  async upsertDatasetRows(
    tenant: string,
    datasetId: string,
    scope: string,
    input: UpsertDatasetRowsStoreInput,
  ): Promise<ContextDatasetRecord | null> {
    const ds = this.datasets.get(this.datasetKey(tenant, datasetId));
    if (!ds || ds.scope !== scope || ds.archivedAt) return null;
    if (input.columns) ds.columns = [...input.columns];
    if (input.mode === "replace") {
      ds.rows = input.rows.map((r) => ({ ...r }));
    } else {
      ds.rows.push(...input.rows.map((r) => ({ ...r })));
    }
    ds.versionId = newDatasetVersionId();
    ds.updatedAt = new Date().toISOString();
    const record: ContextDatasetRecord = { ...this.toDatasetSummary(ds), rows: ds.rows.slice(0, 1000) };
    const state = await this.getIndexState(tenant);
    await this.replaceSourceChunks({
      tenant,
      scope: ds.scope,
      sourceKind: "table",
      sourceId: `dataset:${ds.id}`,
      versionId: ds.versionId,
      title: ds.name,
      mediaType: "application/vnd.megabrain.dataset+json",
      embedModel: state.activeModel ?? "lexical-only",
      embedDims: 0,
      embedGeneration: state.activeGeneration,
      chunks: [buildDatasetSchemaChunk(record)],
    });
    return record;
  }

  async deleteDataset(tenant: string, datasetId: string, scope: string): Promise<boolean> {
    const ds = this.datasets.get(this.datasetKey(tenant, datasetId));
    if (!ds || ds.scope !== scope || ds.archivedAt) return false;
    ds.archivedAt = new Date().toISOString();
    ds.rows = [];
    ds.updatedAt = ds.archivedAt;
    await this.deleteSource(tenant, scope, "table", `dataset:${datasetId}`);
    return true;
  }

  async queryDataset(tenant: string, input: QueryDatasetStoreInput): Promise<ContextQueryResponse | null> {
    const found = await this.getDataset(tenant, input.datasetId, input.plan, { includeRows: true, rowLimit: 100_000 });
    if (!found) return null;
    const ds = found.dataset;
    const sheet = {
      name: ds.name,
      columns: ds.columns.map((c) => c.name),
      rows: ds.rows,
      totalRows: ds.rowCount,
      truncated: false,
    };
    const res = runInProcessTabularQuery([sheet], {
      sheet: ds.name,
      ...(input.sql ? { sql: input.sql } : {}),
      ...(input.select ? { select: input.select } : {}),
      ...(input.filters ? { filters: input.filters } : {}),
      ...(input.groupBy ? { groupBy: input.groupBy } : {}),
      ...(input.aggregates ? { aggregates: input.aggregates } : {}),
      ...(input.orderBy ? { orderBy: input.orderBy } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
      ...(input.offset !== undefined ? { offset: input.offset } : {}),
    });
    return {
      sourceType: "dataset",
      engine: "pg_dataset",
      sheet: res.sheet,
      columns: res.columns,
      rows: res.rows,
      totalMatched: res.totalMatched,
      truncated: res.truncated,
      ...(res.anchor ? { anchor: res.anchor } : {}),
      containsSharedContext:
        isSharedOrOrgScope(ds.scope) || ds.scope !== input.plan.primaryScope || Boolean(found.sharedVia?.shareId),
      untrusted: true,
    };
  }

  async replaceDbCatalogForConnection(
    tenant: string,
    connectionId: string,
    entries: readonly UpsertDbCatalogEntryInput[],
  ): Promise<{ count: number }> {
    const normConn = normalizeConnectionId(connectionId);
    const nowIso = new Date().toISOString();
    const stored: DbCatalogEntry[] = entries.map((e) => ({
      connectionId: normConn,
      scope: e.scope,
      engine: e.engine,
      title: e.title,
      schemaName: e.schemaName || "public",
      tableName: e.tableName,
      columns: [...e.columns],
      foreignKeys: [...(e.foreignKeys ?? [])],
      description: e.description ?? "",
      sampleQueries: [...(e.sampleQueries ?? [])],
      allowedTools: [...(e.allowedTools ?? [])],
      updatedAt: nowIso,
    }));
    this.dbCatalog.set(this.catalogConnKey(tenant, normConn), stored);
    return { count: stored.length };
  }

  async deleteDbCatalogForConnection(tenant: string, connectionId: string): Promise<void> {
    const normConn = normalizeConnectionId(connectionId);
    this.dbCatalog.delete(this.catalogConnKey(tenant, normConn));
    this.chunks = this.chunks.filter(
      (c) => !(c.tenant === tenant && c.sourceKind === "connection" && connectionIdFromSourceId(c.sourceId) === normConn),
    );
    const nowIso = new Date().toISOString();
    for (const [key, src] of this.sources.entries()) {
      if (src.tenant === tenant && src.sourceKind === "connection" && connectionIdFromSourceId(src.sourceId) === normConn) {
        this.sources.set(key, { ...src, status: "deleted", chunkCount: 0, updatedAt: nowIso });
      }
    }
  }

  async searchDbCatalog(
    tenant: string,
    input: SearchDbCatalogInput,
  ): Promise<{ matches: DbCatalogQueryMatch[]; containsSharedContext: boolean }> {
    const allowed = Array.from(new Set(input.allowedConnections.map(normalizeConnectionId).filter(Boolean)));
    if (!allowed.length || !input.plan.allowedScopes.length) {
      return { matches: [], containsSharedContext: false };
    }
    let effectiveConns = allowed;
    if (input.connectionId) {
      const requested = normalizeConnectionId(input.connectionId);
      if (!allowed.includes(requested)) {
        return { matches: [], containsSharedContext: false };
      }
      effectiveConns = [requested];
    }
    const scopeSet = new Set(input.plan.allowedScopes);
    const excludeConfidential = Boolean(input.plan.excludeConfidential);
    const safeLimit = Math.max(1, Math.min(input.limit ?? 20, 100));
    const query = input.query ?? "";
    const dedup = new Map<string, { entry: DbCatalogEntry; score: number }>();

    for (const conn of effectiveConns) {
      const entries = this.dbCatalog.get(this.catalogConnKey(tenant, conn)) ?? [];
      for (const e of entries) {
        if (!scopeSet.has(e.scope)) continue;
        if (
          excludeConfidential &&
          this.isSourceConfidentialMem(tenant, e.scope, "connection", `${e.connectionId}/${e.schemaName}.${e.tableName}`)
        ) {
          continue;
        }
        const score = scoreDbCatalogEntry(e, query);
        if (query.trim() && score <= 0) continue;
        const k = `${e.connectionId}\0${e.schemaName}\0${e.tableName}`;
        const prev = dedup.get(k);
        if (!prev || score > prev.score) {
          dedup.set(k, { entry: e, score });
        }
      }
    }

    const ranked = Array.from(dedup.values())
      .sort((a, b) => b.score - a.score || a.entry.tableName.localeCompare(b.entry.tableName))
      .slice(0, safeLimit);

    return {
      matches: ranked.map((x) => toDbCatalogQueryMatch(x.entry)),
      containsSharedContext: ranked.some(
        (x) => isSharedOrOrgScope(x.entry.scope) || x.entry.scope !== input.plan.primaryScope,
      ),
    };
  }

  // --- Stage 5: Org-Level Governance & Metadata-Only Admin Operations (In-Memory) ------------

  async listTenantContexts(
    tenant: string,
    filter?: {
      level?: ContextLevel;
      scopeId?: string;
      verified?: boolean;
      includeArchived?: boolean;
      expiringBefore?: string;
      departmentNames?: ReadonlyMap<number, string>;
    },
  ): Promise<NamedContextSummary[]> {
    const expCutoff = filter?.expiringBefore ? Date.parse(filter.expiringBefore) : undefined;
    return Array.from(this.contexts.values())
      .filter((c) => {
        if (c.tenant !== tenant) return false;
        if (!filter?.includeArchived && c.archivedAt) return false;
        if (filter?.level && c.level !== filter.level) return false;
        if (filter?.scopeId && c.scopeId !== filter.scopeId) return false;
        if (filter?.verified !== undefined && c.verified !== filter.verified) return false;
        if (expCutoff !== undefined && Number.isFinite(expCutoff)) {
          if (!c.expiresAt) return false;
          const ts = Date.parse(c.expiresAt);
          if (!Number.isFinite(ts) || ts > expCutoff) return false;
        }
        return true;
      })
      .sort((a, b) => {
        if (a.verified !== b.verified) return a.verified ? -1 : 1;
        return a.updatedAt < b.updatedAt ? 1 : -1;
      })
      .slice(0, 500)
      .map((c) => this.toMemSummary(c, undefined, undefined, filter?.departmentNames));
  }

  async getTenantContextAdmin(
    tenant: string,
    contextId: string,
    departmentNames?: ReadonlyMap<number, string>,
  ): Promise<NamedContextDetail | null> {
    const ctx = this.contexts.get(this.ctxKey(tenant, contextId));
    if (!ctx) return null;
    const nowMs = Date.now();
    const shares = Array.from(this.shares.values())
      .filter((s) => s.tenant === tenant && s.contextId === contextId && isShareActive(s, nowMs))
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
      .map((s) => this.toMemShareRecord(s));
    return {
      ...this.toMemSummary(ctx, undefined, undefined, departmentNames),
      members: [...(this.members.get(this.ctxKey(tenant, contextId)) ?? [])],
      shares,
      readOnly: false,
    };
  }

  async createOrgContext(
    tenant: string,
    input: InternalCreateOrgContextRequest,
    departmentNames?: ReadonlyMap<number, string>,
  ): Promise<NamedContextDetail> {
    const scopeId =
      input.level === "company"
        ? `company:${tenant}`
        : input.departmentId
          ? `dept:${input.departmentId}`
          : (() => {
              throw new Error("departmentId is required for department-level context");
            })();
    const created = await this.createContext(tenant, {
      scopeId,
      level: input.level,
      name: input.name,
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.verified !== undefined ? { verified: input.verified } : {}),
      ...(input.sensitivity !== undefined ? { sensitivity: input.sensitivity } : {}),
      ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
      ...(input.isDefault !== undefined ? { isDefault: input.isDefault } : {}),
      ...(input.rules !== undefined ? { rules: input.rules } : {}),
      createdBy: input.createdBy,
      ...(input.members ? { members: input.members } : {}),
    });
    const deptId = departmentIdFromScope(scopeId);
    const deptName = deptId !== undefined ? departmentNames?.get(deptId) : undefined;
    return { ...created, ...(deptName ? { departmentName: deptName } : {}), readOnly: false };
  }

  async curateContext(
    tenant: string,
    contextId: string,
    patch: InternalCurateContextRequest,
    departmentNames?: ReadonlyMap<number, string>,
  ): Promise<NamedContextSummary | null> {
    const ctx = this.contexts.get(this.ctxKey(tenant, contextId));
    if (!ctx) return null;
    if (patch.name !== undefined) ctx.name = patch.name.trim();
    if (patch.description !== undefined) ctx.description = patch.description;
    if (patch.verified !== undefined) ctx.verified = patch.verified;
    if (patch.sensitivity !== undefined) ctx.sensitivity = patch.sensitivity;
    if (patch.expiresAt === null) delete ctx.expiresAt;
    else if (typeof patch.expiresAt === "string") ctx.expiresAt = patch.expiresAt;
    if (patch.isDefault !== undefined) ctx.isDefault = patch.isDefault;
    if (patch.rules !== undefined) ctx.rules = patch.rules;
    if (patch.archive === true) ctx.archivedAt = new Date().toISOString();
    else if (patch.archive === false) delete ctx.archivedAt;
    ctx.updatedAt = new Date().toISOString();
    return this.toMemSummary(ctx, undefined, undefined, departmentNames);
  }

  async promoteToOrgContext(
    tenant: string,
    targetContextId: string,
    input: InternalPromoteContextRequest,
    departmentNames?: ReadonlyMap<number, string>,
  ): Promise<NamedContextDetail | null> {
    const key = this.ctxKey(tenant, targetContextId);
    const target = this.contexts.get(key);
    if (!target || target.archivedAt || (target.level !== "department" && target.level !== "company")) return null;
    const nowIso = new Date().toISOString();
    const list = this.members.get(key) ?? [];
    for (const m of input.members) {
      const refScope = m.refScope ?? target.scopeId;
      const idx = list.findIndex((e) => e.refType === m.refType && e.refScope === refScope && e.refId === m.refId);
      if (idx >= 0) {
        const cur = list[idx]!;
        list[idx] = {
          ...cur,
          ...(m.pinnedVersion ? { pinnedVersion: m.pinnedVersion } : {}),
          ...(m.label ? { label: m.label } : {}),
        };
      } else {
        list.push({
          refType: m.refType,
          refScope,
          refId: m.refId,
          ...(m.pinnedVersion ? { pinnedVersion: m.pinnedVersion } : {}),
          ...(m.label ? { label: m.label } : {}),
          addedBy: input.actor,
          addedAt: nowIso,
        });
      }

      if (
        (m.refType === "file" || m.refType === "dataset") &&
        (input.verified !== undefined || input.sensitivity !== undefined || input.expiresAt !== undefined)
      ) {
        const sourceId = m.refType === "dataset" ? `dataset:${m.refId}` : m.refId;
        for (const [sk, src] of this.sources.entries()) {
          if (src.tenant === tenant && src.scope === refScope && src.sourceId === sourceId) {
            const nextVerified = input.verified ?? src.verified;
            const nextSensitivity = input.sensitivity ?? src.sensitivity;
            const nextExpires = input.expiresAt !== undefined ? input.expiresAt : src.expiresAt;
            this.sources.set(sk, {
              ...src,
              verified: nextVerified,
              sensitivity: nextSensitivity,
              expiresAt: nextExpires,
              updatedAt: nowIso,
            });
          }
        }
        this.chunks = this.chunks.map((ch) =>
          ch.tenant === tenant && ch.scope === refScope && ch.sourceId === sourceId
            ? {
                ...ch,
                ...(input.verified !== undefined ? { verified: input.verified } : {}),
                ...(input.sensitivity !== undefined ? { sensitivity: input.sensitivity } : {}),
                ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
              }
            : ch,
        );
      }
    }
    this.members.set(key, list);

    if (input.verified !== undefined) target.verified = input.verified;
    if (input.sensitivity !== undefined) target.sensitivity = input.sensitivity;
    if (input.expiresAt === null) delete target.expiresAt;
    else if (typeof input.expiresAt === "string") target.expiresAt = input.expiresAt;
    target.updatedAt = nowIso;

    return {
      ...this.toMemSummary(target, undefined, undefined, departmentNames),
      members: [...list],
      readOnly: false,
    };
  }

  async revokeContextShareAdmin(tenant: string, contextId: string, shareId: string): Promise<boolean> {
    const share = this.shares.get(this.shareKey(tenant, shareId));
    if (!share || share.tenant !== tenant || share.contextId !== contextId || share.revokedAt) return false;
    share.revokedAt = new Date().toISOString();
    return true;
  }

  async listTenantSources(
    tenant: string,
    filter?: {
      scope?: string;
      verified?: boolean;
      sensitivity?: ContextSensitivity;
      expiringBefore?: string;
      status?: IndexStatus | "deleted";
      limit?: number;
    },
  ): Promise<InternalContextSourceSummary[]> {
    const safeLimit = Math.max(1, Math.min(filter?.limit ?? 200, 500));
    const nowMs = Date.now();
    const expCutoff = filter?.expiringBefore ? Date.parse(filter.expiringBefore) : undefined;
    return Array.from(this.sources.values())
      .filter((s) => {
        if (s.tenant !== tenant) return false;
        if (filter?.status) {
          if (s.status !== filter.status) return false;
        } else if (s.status === "deleted") {
          return false;
        }
        if (filter?.scope && s.scope !== filter.scope) return false;
        if (filter?.verified !== undefined && s.verified !== filter.verified) return false;
        if (filter?.sensitivity && s.sensitivity !== filter.sensitivity) return false;
        if (expCutoff !== undefined && Number.isFinite(expCutoff)) {
          if (!s.expiresAt) return false;
          const ts = Date.parse(s.expiresAt);
          if (!Number.isFinite(ts) || ts > expCutoff) return false;
        }
        return true;
      })
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
      .slice(0, safeLimit)
      .map((s) => {
        const expiresAt = s.expiresAt ?? undefined;
        return {
          scope: s.scope,
          sourceKind: s.sourceKind,
          sourceId: s.sourceId,
          versionId: s.versionId,
          ...(s.originThreadId ? { originThreadId: s.originThreadId } : {}),
          status: s.status,
          chunkCount: s.chunkCount,
          verified: s.verified,
          sensitivity: s.sensitivity ?? "internal",
          ...(expiresAt ? { expiresAt } : {}),
          expired: isExpiredTimestamp(expiresAt, nowMs),
          ...(s.embedModel ? { embedModel: s.embedModel } : {}),
          updatedAt: s.updatedAt,
        };
      });
  }

  async curateSource(tenant: string, input: InternalCurateSourceRequest): Promise<InternalContextSourceSummary | null> {
    const key = this.sourceKey(tenant, input.scope, input.sourceKind, input.sourceId);
    const cur = this.sources.get(key);
    if (!cur || cur.status === "deleted") return null;
    const nowMs = Date.now();
    const nextVerified = input.verified ?? cur.verified;
    const nextSensitivity = input.sensitivity ?? cur.sensitivity;
    const nextExpires = input.expiresAt !== undefined ? input.expiresAt : cur.expiresAt;
    const updated: IndexedSourceRecord = {
      ...cur,
      verified: nextVerified,
      sensitivity: nextSensitivity,
      expiresAt: nextExpires,
      updatedAt: new Date(nowMs).toISOString(),
    };
    this.sources.set(key, updated);
    this.chunks = this.chunks.map((ch) =>
      ch.tenant === tenant &&
      ch.scope === input.scope &&
      ch.sourceKind === input.sourceKind &&
      ch.sourceId === input.sourceId
        ? {
            ...ch,
            verified: nextVerified,
            sensitivity: nextSensitivity,
            expiresAt: nextExpires,
          }
        : ch,
    );
    const expiresAt = updated.expiresAt ?? undefined;
    return {
      scope: updated.scope,
      sourceKind: updated.sourceKind,
      sourceId: updated.sourceId,
      versionId: updated.versionId,
      ...(updated.originThreadId ? { originThreadId: updated.originThreadId } : {}),
      status: updated.status,
      chunkCount: updated.chunkCount,
      verified: updated.verified,
      sensitivity: updated.sensitivity,
      ...(expiresAt ? { expiresAt } : {}),
      expired: isExpiredTimestamp(expiresAt, nowMs),
      ...(updated.embedModel ? { embedModel: updated.embedModel } : {}),
      updatedAt: updated.updatedAt,
    };
  }

  async close(): Promise<void> {}
}

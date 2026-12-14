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
  ContextAnchor,
  ContextListItem,
  ContextModality,
  ContextSearchHit,
  ContextSearchResponse,
  ContextSourceKind,
  IndexStatus,
} from "@megabrain/contracts";
import type { WorkspaceSearchStore } from "@megabrain/stream";

export interface ContextDbOptions {
  readonly writeUrl: string;
  readonly readUrl?: string;
  readonly poolMax?: number;
  readonly searchTimeoutMs?: number;
  readonly writeTimeoutMs?: number;
}

export interface EffectiveContextPlan {
  readonly tenant: string;
  readonly allowedScopes: readonly string[];
  readonly primaryScope: string;
  readonly threadId?: string;
  readonly isSharedSpace: boolean;
}

/**
 * Computes the server-authoritative scope cascade from verified JWT claims.
 * Security invariant: inside a shared Space (`shared:*`), `personal:*` is STRICTLY excluded.
 */
export function buildEffectiveContextPlan(input: {
  readonly tenant: string;
  readonly userId: string;
  readonly spaceId?: string;
  readonly threadId?: string;
  readonly deptAncestors?: readonly number[];
}): EffectiveContextPlan {
  const deptScopes = (input.deptAncestors ?? [])
    .filter((id) => Number.isInteger(id) && id > 0)
    .map((id) => `dept:${id}`);
  const companyScope = `company:${input.tenant}`;

  const rawSpace = input.spaceId?.trim();
  const isSharedSpace = Boolean(rawSpace && !rawSpace.startsWith("personal:"));
  if (isSharedSpace && rawSpace) {
    const sharedScope = rawSpace.startsWith("shared:") ? rawSpace : `shared:${rawSpace}`;
    return {
      tenant: input.tenant,
      allowedScopes: Array.from(new Set([sharedScope, ...deptScopes, companyScope])),
      primaryScope: sharedScope,
      ...(input.threadId ? { threadId: input.threadId } : {}),
      isSharedSpace: true,
    };
  }

  const personalScope = rawSpace?.startsWith("personal:")
    ? rawSpace
    : input.userId.startsWith("personal:")
      ? input.userId
      : `personal:${input.userId}`;
  return {
    tenant: input.tenant,
    allowedScopes: Array.from(new Set([personalScope, ...deptScopes, companyScope])),
    primaryScope: personalScope,
    ...(input.threadId ? { threadId: input.threadId } : {}),
    isSharedSpace: false,
  };
}

export function isSharedOrOrgScope(scope: string): boolean {
  return scope.startsWith("shared:") || scope.startsWith("dept:") || scope.startsWith("company:");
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
  readonly embedModel?: string | null;
  readonly embedGeneration?: number;
}

export interface ContextStoreSearchInput {
  readonly plan: EffectiveContextPlan;
  readonly query: string;
  readonly queryEmbedding?: readonly number[] | null;
  readonly modalities?: readonly ContextModality[];
  readonly limit: number;
  readonly runId?: string;
  readonly turnSeq?: number;
  readonly mode: "ambient" | "tool";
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
}

export interface ContextStore {
  getIndexState(tenant: string): Promise<ContextIndexState>;
  setBuildingGeneration(tenant: string, generation: number | null): Promise<void>;
  ensureGenerationIndex(generation: number, dims: number): Promise<void>;
  activateGeneration(tenant: string, next: { generation: number; dims: number; model: string }): Promise<{ previousGeneration: number }>;
  upsertSourceStatus(input: UpsertSourceStatusInput): Promise<void>;
  getSourceStatus(tenant: string, scope: string, sourceKind: ContextSourceKind, sourceId: string): Promise<IndexedSourceRecord | null>;
  listSources(tenant: string, allowedScopes: readonly string[], limit?: number): Promise<ContextListItem[]>;
  listReadySourcesForReindex(tenant: string, limit?: number, offset?: number): Promise<IndexedSourceRecord[]>;
  replaceSourceChunks(input: ReplaceSourceChunksInput): Promise<{ chunkCount: number }>;
  deleteSource(tenant: string, scope: string, sourceKind: ContextSourceKind, sourceId: string): Promise<void>;
  search(input: ContextStoreSearchInput): Promise<ContextSearchResponse>;
  readSourceChunks(
    tenant: string,
    allowedScopes: readonly string[],
    sourceId: string,
    opts?: { scope?: string; anchor?: ContextAnchor; expandSiblings?: boolean; limit?: number },
  ): Promise<StoredChunkRow[]>;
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
  readonly searchTimeoutMs: number;
  readonly writeTimeoutMs: number;

  constructor(opts: ContextDbOptions) {
    const max = Math.max(2, opts.poolMax ?? 10);
    this.searchTimeoutMs = Math.max(200, opts.searchTimeoutMs ?? 5000);
    this.writeTimeoutMs = Math.max(1000, opts.writeTimeoutMs ?? 30_000);
    this.writePool = new pg.Pool({ connectionString: opts.writeUrl, max });
    if (opts.readUrl && opts.readUrl !== opts.writeUrl) {
      this.readPool = new pg.Pool({ connectionString: opts.readUrl, max });
      this.hasSeparateReadReplica = true;
    } else {
      this.readPool = this.writePool;
      this.hasSeparateReadReplica = false;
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

  /** Creates a blue/green partial HNSW index outside a transaction (`CREATE INDEX CONCURRENTLY`). */
  async ensureGenerationIndex(generation: number, dims: number): Promise<void> {
    if (!Number.isInteger(generation) || generation <= 0) {
      throw new Error(`invalid embed_generation: ${generation}`);
    }
    if (!Number.isInteger(dims) || dims < 64 || dims > 4000) {
      throw new Error(`unsupported halfvec HNSW dims (must be 64..4000): ${dims}`);
    }
    const idxName = `idx_chunks_hnsw_g${generation}`;
    const client = await this.writePool.connect();
    try {
      await client.query(
        `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${idxName}
         ON mb_context.context_chunks
         USING hnsw ((embedding::halfvec(${dims})) halfvec_cosine_ops)
         WITH (m = 16, ef_construction = 128)
         WHERE is_current = true AND embed_generation = ${generation}`,
      );
    } finally {
      client.release();
    }
  }

  /** Drops an obsolete generation HNSW index outside a transaction. */
  async dropGenerationIndex(generation: number): Promise<void> {
    if (!Number.isInteger(generation) || generation <= 0) return;
    const idxName = `idx_chunks_hnsw_g${generation}`;
    const client = await this.writePool.connect();
    try {
      await client.query(`DROP INDEX CONCURRENTLY IF EXISTS mb_context.${idxName}`);
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.writePool.end();
    if (this.hasSeparateReadReplica) {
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
  };
}

function extractSpaceId(scope: string): string | undefined {
  return scope.startsWith("shared:") ? scope.slice("shared:".length) : undefined;
}

function toSearchHit(row: StoredChunkRow, index: number, score: number): ContextSearchHit {
  const spaceId = extractSpaceId(row.scope);
  return {
    chunkId: row.id,
    citationId: `S${index + 1}`,
    sourceKind: row.sourceKind,
    sourceId: row.sourceId,
    scope: row.scope,
    ...(spaceId ? { spaceId } : {}),
    ...(row.sourceKind === "file" ? { filePath: row.sourceId } : {}),
    ...(row.originThreadId ? { originThreadId: row.originThreadId } : {}),
    modality: row.modality,
    title: row.title || row.sourceId,
    sectionPath: row.sectionPath,
    snippet: row.body.length > 3500 ? `${row.body.slice(0, 3499)}…` : row.body,
    anchor: row.anchor,
    score,
    verified: row.verified,
    untrusted: true,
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
          embed_model: string | null;
          embed_generation: number;
          updated_at: Date | string;
        }>(
          `SELECT tenant, scope, origin_thread_id, source_kind, source_id, version_id, sha256, title,
                  media_type, status, error_message, chunk_count, verified, embed_model, embed_generation, updated_at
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
          embedModel: r.embed_model,
          embedGeneration: Number(r.embed_generation),
          updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at),
        };
      },
      { readOnly: true },
    );
  }

  async listSources(tenant: string, allowedScopes: readonly string[], limit = 50): Promise<ContextListItem[]> {
    if (!allowedScopes.length) return [];
    const safeLimit = Math.max(1, Math.min(limit, 200));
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
          updated_at: Date | string;
        }>(
          `SELECT scope, source_kind, source_id, title, status, chunk_count, origin_thread_id, verified, updated_at
           FROM mb_context.indexed_sources
           WHERE tenant = $1 AND scope = ANY($2::text[]) AND status <> 'deleted'
           ORDER BY updated_at DESC
           LIMIT $3`,
          [tenant, [...allowedScopes], safeLimit],
        );
        return res.rows.map((r) => ({
          scope: r.scope,
          sourceKind: r.source_kind,
          sourceId: r.source_id,
          title: r.title || r.source_id,
          status: r.status,
          chunkCount: Number(r.chunk_count),
          ...(r.origin_thread_id ? { originThreadId: r.origin_thread_id } : {}),
          verified: Boolean(r.verified),
          updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at),
        }));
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
          embed_model: string | null;
          embed_generation: number;
          updated_at: Date | string;
        }>(
          `SELECT tenant, scope, origin_thread_id, source_kind, source_id, version_id, sha256, title,
                  media_type, status, error_message, chunk_count, verified, embed_model, embed_generation, updated_at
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
          embedModel: r.embed_model,
          embedGeneration: Number(r.embed_generation),
          updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at),
        }));
      },
      { readOnly: true },
    );
  }

  async replaceSourceChunks(input: ReplaceSourceChunksInput): Promise<{ chunkCount: number }> {
    const replaceOthers = input.replaceOtherGenerations ?? true;
    return this.db.asTenant(input.tenant, async (q) => {
      if (replaceOthers) {
        await q.query(
          `DELETE FROM mb_context.context_chunks
           WHERE tenant = $1 AND scope = $2 AND source_kind = $3 AND source_id = $4`,
          [input.tenant, input.scope, input.sourceKind, input.sourceId],
        );
      } else {
        await q.query(
          `DELETE FROM mb_context.context_chunks
           WHERE tenant = $1 AND scope = $2 AND source_kind = $3 AND source_id = $4 AND embed_generation = $5`,
          [input.tenant, input.scope, input.sourceKind, input.sourceId, input.embedGeneration],
        );
      }

      for (const ch of input.chunks) {
        const vecLiteral = ch.embedding?.length ? formatHalfvecLiteral(ch.embedding) : null;
        await q.query(
          `INSERT INTO mb_context.context_chunks
             (tenant, scope, origin_thread_id, source_kind, source_id, version_id, is_current,
              chunk_index, parent_id, modality, title, section_path, body, anchor, verified,
              embedding, embed_model, embed_dims, embed_generation)
           VALUES ($1, $2, $3, $4, $5, $6, true, $7, $8, $9, $10, $11, $12, $13::jsonb, $14,
                   $15::halfvec, $16, $17, $18)`,
          [
            input.tenant,
            input.scope,
            input.originThreadId ?? null,
            input.sourceKind,
            input.sourceId,
            input.versionId,
            ch.chunkIndex,
            ch.parentId,
            ch.modality,
            ch.title,
            ch.sectionPath,
            ch.body,
            JSON.stringify(ch.anchor),
            input.verified ?? false,
            vecLiteral,
            input.embedModel,
            vecLiteral ? input.embedDims : 0,
            input.embedGeneration,
          ],
        );
      }

      await q.query(
        `INSERT INTO mb_context.indexed_sources
           (tenant, scope, origin_thread_id, source_kind, source_id, version_id, sha256, title, media_type,
            status, error_message, chunk_count, verified, embed_model, embed_generation, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'ready', NULL, $10, $11, $12, $13, now())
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
          input.verified ?? false,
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
    const { plan, query, queryEmbedding, modalities, limit, mode, runId, turnSeq } = input;
    if (!plan.allowedScopes.length || !query.trim()) {
      return { hits: [], degraded: false, containsSharedContext: false };
    }
    const safeLimit = Math.max(1, Math.min(limit, 30));

    try {
      const state = await this.getIndexState(plan.tenant);
      const canVector = Boolean(
        queryEmbedding &&
          queryEmbedding.length >= 64 &&
          queryEmbedding.length <= 4000 &&
          state.activeGeneration > 0 &&
          state.activeDims === queryEmbedding.length,
      );

      const { hits, degraded, degradedReason } = await this.db.asTenant(
        plan.tenant,
        async (q) => {
          const scopes = [...plan.allowedScopes];
          const modalityFilter = modalities?.length ? [...modalities] : null;
          const prefixQ = buildPrefixTsQuery(query);
          const ftsGenFilter = state.activeGeneration > 0 ? state.activeGeneration : null;

          // 1. Lexical retrieval (tsvector ru/en/simple + trigram fallback)
          const ftsRows = await q.query<PgChunkRow & { fts_score: number }>(
            `SELECT id, scope, origin_thread_id, source_kind, source_id, version_id,
                    chunk_index, parent_id, modality, title, section_path, body, anchor, verified,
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
               AND (
                 tsv_ru @@ websearch_to_tsquery('russian', $2)
                 OR tsv_en @@ websearch_to_tsquery('english', $2)
                 OR tsv_simple @@ websearch_to_tsquery('simple', $2)
                 OR ($3::text IS NOT NULL AND tsv_simple @@ to_tsquery('simple', $3))
                 OR title ILIKE '%' || $2 || '%'
                 OR body ILIKE '%' || $2 || '%'
               )
             ORDER BY fts_score DESC, id DESC
             LIMIT 40`,
            [plan.tenant, query.trim(), prefixQ, scopes, modalityFilter, ftsGenFilter],
          );

          // 2. Vector retrieval via pgvector halfvec + iterative_scan
          let vecRows: (PgChunkRow & { vec_dist: number })[] = [];
          if (canVector && queryEmbedding && state.activeDims) {
            await q.query("SET LOCAL hnsw.iterative_scan = relaxed_order");
            const dims = state.activeDims;
            const vecLit = formatHalfvecLiteral(queryEmbedding);
            const vRes = await q.query<PgChunkRow & { vec_dist: number }>(
              `SELECT id, scope, origin_thread_id, source_kind, source_id, version_id,
                      chunk_index, parent_id, modality, title, section_path, body, anchor, verified,
                      ((embedding::halfvec(${dims})) <=> ($2::halfvec(${dims}))) AS vec_dist
               FROM mb_context.context_chunks
               WHERE tenant = $1
                 AND scope = ANY($3::text[])
                 AND is_current = true
                 AND embed_generation = $4
                 AND embedding IS NOT NULL
                 AND ($5::text[] IS NULL OR modality = ANY($5::text[]))
               ORDER BY (embedding::halfvec(${dims})) <=> ($2::halfvec(${dims})) ASC
               LIMIT 40`,
              [plan.tenant, vecLit, scopes, state.activeGeneration, modalityFilter],
            );
            vecRows = vRes.rows;
          }

          // 3. Reciprocal Rank Fusion (RRF) + level weights + verified boost
          const byId = new Map<number, { row: StoredChunkRow; rankFts?: number; rankVec?: number }>();
          ftsRows.rows.forEach((r, idx) => {
            const mapped = mapPgChunk(r);
            byId.set(mapped.id, { row: mapped, rankFts: idx + 1 });
          });
          vecRows.forEach((r, idx) => {
            const mapped = mapPgChunk(r);
            const existing = byId.get(mapped.id);
            if (existing) existing.rankVec = idx + 1;
            else byId.set(mapped.id, { row: mapped, rankVec: idx + 1 });
          });

          const ranked = Array.from(byId.values())
            .map(({ row, rankFts, rankVec }) => {
              const rrf = (rankFts ? 1 / (60 + rankFts) : 0) + (rankVec ? 1 / (60 + rankVec) : 0);
              const weight = scopeLevelWeight(row.scope, row.originThreadId, plan.threadId);
              const verifiedBonus = row.verified ? 0.2 : 0;
              return { row, score: rrf * weight + verifiedBonus };
            })
            .sort((a, b) => b.score - a.score)
            .slice(0, safeLimit);

          const resultHits = ranked.map((item, idx) => toSearchHit(item.row, idx, item.score));
          const isDegraded = !canVector;
          return {
            hits: resultHits,
            degraded: isDegraded,
            ...(isDegraded ? { degradedReason: state.activeGeneration === 0 ? "embeddings_disabled" : "lexical_only" } : {}),
          };
        },
        { readOnly: true },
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
        containsSharedContext: hits.some((h) => isSharedOrOrgScope(h.scope)),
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
    opts?: { scope?: string; anchor?: ContextAnchor; expandSiblings?: boolean; limit?: number },
  ): Promise<StoredChunkRow[]> {
    if (!allowedScopes.length) return [];
    const scopes = opts?.scope && allowedScopes.includes(opts.scope) ? [opts.scope] : [...allowedScopes];
    const limit = Math.max(1, Math.min(opts?.limit ?? 12, 40));
    const state = await this.getIndexState(tenant);

    return this.db.asTenant(
      tenant,
      async (q) => {
        const res = await q.query<PgChunkRow>(
          `SELECT id, scope, origin_thread_id, source_kind, source_id, version_id,
                  chunk_index, parent_id, modality, title, section_path, body, anchor, verified
           FROM mb_context.context_chunks
           WHERE tenant = $1
             AND scope = ANY($2::text[])
             AND source_id = $3
             AND is_current = true
             AND ($4::int = 0 OR embed_generation = $4 OR embed_generation = 0)
           ORDER BY chunk_index ASC`,
          [tenant, scopes, sourceId, state.activeGeneration],
        );
        const all = res.rows.map(mapPgChunk);
        return filterChunksByAnchor(all, opts?.anchor, opts?.expandSiblings ?? true, limit);
      },
      { readOnly: true },
    );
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

/** Deterministic in-memory `ContextStore` for fast unit tests without PostgreSQL. */
export class InMemoryContextStore implements ContextStore {
  private nextId = 1;
  private readonly states = new Map<string, ContextIndexState>();
  private readonly sources = new Map<string, IndexedSourceRecord>();
  private chunks: (StoredChunkRow & {
    tenant: string;
    embedding: readonly number[] | null;
    embedModel: string;
    embedDims: number;
    embedGeneration: number;
  })[] = [];
  readonly retrievalLog: { tenant: string; runId: string; mode: "ambient" | "tool"; scopes: string[]; chunkIds: number[]; degraded: boolean }[] = [];
  simulateUnavailable = false;

  constructor(private readonly fallbackSearch?: WorkspaceSearchStore) {}

  private sourceKey(tenant: string, scope: string, sourceKind: string, sourceId: string): string {
    return `${tenant}\0${scope}\0${sourceKind}\0${sourceId}`;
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
      verified: existing?.verified ?? false,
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

  async listSources(tenant: string, allowedScopes: readonly string[], limit = 50): Promise<ContextListItem[]> {
    const scopeSet = new Set(allowedScopes);
    return Array.from(this.sources.values())
      .filter((s) => s.tenant === tenant && scopeSet.has(s.scope) && s.status !== "deleted")
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
      .slice(0, limit)
      .map((s) => ({
        scope: s.scope,
        sourceKind: s.sourceKind,
        sourceId: s.sourceId,
        title: s.title || s.sourceId,
        status: s.status as IndexStatus,
        chunkCount: s.chunkCount,
        ...(s.originThreadId ? { originThreadId: s.originThreadId } : {}),
        verified: s.verified,
        updatedAt: s.updatedAt,
      }));
  }

  async listReadySourcesForReindex(tenant: string, limit = 500, offset = 0): Promise<IndexedSourceRecord[]> {
    return Array.from(this.sources.values())
      .filter((s) => s.tenant === tenant && s.status !== "deleted")
      .slice(offset, offset + limit);
  }

  async replaceSourceChunks(input: ReplaceSourceChunksInput): Promise<{ chunkCount: number }> {
    const replaceOthers = input.replaceOtherGenerations ?? true;
    this.chunks = this.chunks.filter((c) => {
      if (c.tenant !== input.tenant || c.scope !== input.scope || c.sourceKind !== input.sourceKind || c.sourceId !== input.sourceId) {
        return true;
      }
      return replaceOthers ? false : c.embedGeneration !== input.embedGeneration;
    });
    for (const ch of input.chunks) {
      this.chunks.push({
        id: this.nextId++,
        tenant: input.tenant,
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
        verified: input.verified ?? false,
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

    const state = await this.getIndexState(input.plan.tenant);
    const scopeSet = new Set(input.plan.allowedScopes);
    const modSet = input.modalities?.length ? new Set(input.modalities) : null;
    const pool = this.chunks.filter(
      (c) =>
        c.tenant === input.plan.tenant &&
        scopeSet.has(c.scope) &&
        (!modSet || modSet.has(c.modality)) &&
        (state.activeGeneration === 0 || c.embedGeneration === state.activeGeneration || c.embedGeneration === 0),
    );

    const tokens = Array.from(input.query.toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)).map((m) => m[0]);
    const ftsRanked = pool
      .map((c) => {
        const hay = `${c.title} ${c.sectionPath} ${c.body}`.toLowerCase();
        const matches = tokens.reduce((acc, t) => acc + (hay.includes(t) ? 1 : 0), 0);
        return { c, matches };
      })
      .filter((x) => x.matches > 0)
      .sort((a, b) => b.matches - a.matches);

    const canVector = Boolean(
      input.queryEmbedding?.length &&
        state.activeGeneration > 0 &&
        state.activeDims === input.queryEmbedding.length,
    );
    const vecRanked =
      canVector && input.queryEmbedding
        ? pool
            .filter((c) => c.embedding && c.embedGeneration === state.activeGeneration)
            .map((c) => ({ c, sim: cosineSimilarity(c.embedding!, input.queryEmbedding!) }))
            .sort((a, b) => b.sim - a.sim)
        : [];

    const byId = new Map<number, { row: StoredChunkRow; rankFts?: number; rankVec?: number }>();
    ftsRanked.forEach(({ c }, idx) => byId.set(c.id, { row: c, rankFts: idx + 1 }));
    vecRanked.forEach(({ c }, idx) => {
      const ex = byId.get(c.id);
      if (ex) ex.rankVec = idx + 1;
      else byId.set(c.id, { row: c, rankVec: idx + 1 });
    });

    const ranked = Array.from(byId.values())
      .map(({ row, rankFts, rankVec }) => {
        const rrf = (rankFts ? 1 / (60 + rankFts) : 0) + (rankVec ? 1 / (60 + rankVec) : 0);
        const weight = scopeLevelWeight(row.scope, row.originThreadId, input.plan.threadId);
        const verifiedBonus = row.verified ? 0.2 : 0;
        return { row, score: rrf * weight + verifiedBonus };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, input.limit);

    const hits = ranked.map((x, idx) => toSearchHit(x.row, idx, x.score));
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
      containsSharedContext: hits.some((h) => isSharedOrOrgScope(h.scope)),
    };
  }

  async readSourceChunks(
    tenant: string,
    allowedScopes: readonly string[],
    sourceId: string,
    opts?: { scope?: string; anchor?: ContextAnchor; expandSiblings?: boolean; limit?: number },
  ): Promise<StoredChunkRow[]> {
    const state = await this.getIndexState(tenant);
    const scopeSet = new Set(opts?.scope && allowedScopes.includes(opts.scope) ? [opts.scope] : allowedScopes);
    const all = this.chunks
      .filter(
        (c) =>
          c.tenant === tenant &&
          scopeSet.has(c.scope) &&
          c.sourceId === sourceId &&
          (state.activeGeneration === 0 || c.embedGeneration === state.activeGeneration || c.embedGeneration === 0),
      )
      .sort((a, b) => a.chunkIndex - b.chunkIndex);
    return filterChunksByAnchor(all, opts?.anchor, opts?.expandSiblings ?? true, opts?.limit ?? 12);
  }

  async close(): Promise<void> {}
}

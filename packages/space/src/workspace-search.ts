import pg from "pg";
import {
  buildSearchHit,
  categoryOfEntityType,
  emptyCategoryTotals,
  normalizeSearchQuery,
  type IndexedEntityType,
  type SearchDocumentInput,
  type SearchDocumentRow,
  type SearchStoreQuery,
  type SearchStoreResult,
  type WorkspaceSearchStore,
} from "@megabrain/stream";

export type {
  IndexedEntityType,
  SearchDocumentInput,
  SearchDocumentRow,
  SearchStoreQuery,
  SearchStoreResult,
  WorkspaceSearchStore,
};

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, "\\$&");
}

/**
 * Builds a safe PostgreSQL `to_tsquery` prefix string (e.g. `foo:* & bar:*`) from alphanumeric tokens only.
 * Never exposes tsquery syntax characters from user input.
 */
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

interface PgSearchRow {
  tenant: string;
  scope: string;
  entity_type: IndexedEntityType;
  entity_id: string;
  space_id: string | null;
  conversation_id: string | null;
  thread_id: string | null;
  message_id: string | null;
  message_seq: number | null;
  file_path: string | null;
  media_type: string | null;
  report_path: string | null;
  title: string;
  body: string;
  author_kind: "user" | "agent" | null;
  author_id: string | null;
  author_name: string | null;
  updated_at: Date | string;
  score: number;
}

function toDocRow(r: PgSearchRow): SearchDocumentRow {
  return {
    tenant: r.tenant,
    scope: r.scope,
    entityType: r.entity_type,
    entityId: r.entity_id,
    spaceId: r.space_id,
    conversationId: r.conversation_id,
    threadId: r.thread_id,
    messageId: r.message_id,
    messageSeq: r.message_seq,
    filePath: r.file_path,
    mediaType: r.media_type,
    reportPath: r.report_path,
    title: r.title,
    body: r.body,
    authorKind: r.author_kind,
    authorId: r.author_id,
    authorName: r.author_name,
    updatedAt: typeof r.updated_at === "string" ? r.updated_at : r.updated_at.toISOString(),
  };
}

/**
 * PostgreSQL 17 implementation of `WorkspaceSearchStore` (`004_workspace_search.sql`).
 * Every query runs inside a transaction with `set_config('mb.tenant', tenant, true)` to enforce `FORCE ROW LEVEL SECURITY`.
 */
export class PostgresWorkspaceSearchStore implements WorkspaceSearchStore {
  readonly pool: pg.Pool;
  private readonly ownsPool: boolean;

  constructor(urlOrPool: string | pg.Pool) {
    if (typeof urlOrPool === "string") {
      this.pool = new pg.Pool({ connectionString: urlOrPool, max: 10 });
      this.ownsPool = true;
    } else {
      this.pool = urlOrPool;
      this.ownsPool = false;
    }
  }

  private async asTenant<T>(tenant: string, fn: (q: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('mb.tenant', $1, true)", [tenant]);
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

  private async upsertInTx(q: pg.PoolClient, doc: SearchDocumentInput): Promise<void> {
    if (doc.entityType === "file" && (doc.filePath?.startsWith(".derived/") || doc.entityId.startsWith(".derived/"))) {
      return;
    }
    const spaceId = doc.spaceId ?? (doc.scope.startsWith("shared:") ? doc.scope.slice("shared:".length) : null);
    const updatedAt =
      doc.updatedAt instanceof Date
        ? doc.updatedAt.toISOString()
        : typeof doc.updatedAt === "string"
          ? doc.updatedAt
          : new Date().toISOString();
    await q.query(
      `INSERT INTO search_documents (
         tenant, scope, entity_type, entity_id,
         space_id, conversation_id, thread_id, message_id, message_seq,
         file_path, media_type, report_path,
         title, body,
         author_kind, author_id, author_name,
         updated_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18::timestamptz)
       ON CONFLICT (tenant, scope, entity_type, entity_id) DO UPDATE SET
         space_id        = COALESCE(EXCLUDED.space_id, search_documents.space_id),
         conversation_id = COALESCE(EXCLUDED.conversation_id, search_documents.conversation_id),
         thread_id       = COALESCE(EXCLUDED.thread_id, search_documents.thread_id),
         message_id      = COALESCE(EXCLUDED.message_id, search_documents.message_id),
         message_seq     = COALESCE(EXCLUDED.message_seq, search_documents.message_seq),
         file_path       = COALESCE(EXCLUDED.file_path, search_documents.file_path),
         media_type      = COALESCE(EXCLUDED.media_type, search_documents.media_type),
         report_path     = COALESCE(EXCLUDED.report_path, search_documents.report_path),
         title           = CASE WHEN EXCLUDED.title <> '' THEN EXCLUDED.title ELSE search_documents.title END,
         body            = EXCLUDED.body,
         author_kind     = COALESCE(EXCLUDED.author_kind, search_documents.author_kind),
         author_id       = COALESCE(EXCLUDED.author_id, search_documents.author_id),
         author_name     = COALESCE(EXCLUDED.author_name, search_documents.author_name),
         updated_at      = GREATEST(search_documents.updated_at, EXCLUDED.updated_at)`,
      [
        doc.tenant,
        doc.scope,
        doc.entityType,
        doc.entityId,
        spaceId,
        doc.conversationId ?? null,
        doc.threadId ?? null,
        doc.messageId ?? null,
        doc.messageSeq ?? null,
        doc.filePath ?? null,
        doc.mediaType ?? null,
        doc.reportPath ?? null,
        doc.title,
        doc.body,
        doc.authorKind ?? null,
        doc.authorId ?? null,
        doc.authorName ?? null,
        updatedAt,
      ],
    );
  }

  async upsert(doc: SearchDocumentInput): Promise<void> {
    await this.asTenant(doc.tenant, (q) => this.upsertInTx(q, doc));
  }

  async upsertMany(docs: readonly SearchDocumentInput[]): Promise<void> {
    if (docs.length === 0) return;
    const byTenant = new Map<string, SearchDocumentInput[]>();
    for (const d of docs) {
      const list = byTenant.get(d.tenant);
      if (list) list.push(d);
      else byTenant.set(d.tenant, [d]);
    }
    for (const [tenant, batch] of byTenant) {
      await this.asTenant(tenant, async (q) => {
        for (const doc of batch) {
          await this.upsertInTx(q, doc);
        }
      });
    }
  }

  async deleteDocument(tenant: string, scope: string, entityType: IndexedEntityType, entityId: string): Promise<void> {
    await this.asTenant(tenant, async (q) => {
      await q.query(
        `DELETE FROM search_documents
         WHERE tenant = $1 AND scope = $2 AND entity_type = $3 AND entity_id = $4`,
        [tenant, scope, entityType, entityId],
      );
    });
  }

  async deleteThread(tenant: string, spaceId: string, threadId: string): Promise<void> {
    const scope = spaceId.startsWith("shared:") ? spaceId : `shared:${spaceId}`;
    await this.asTenant(tenant, async (q) => {
      await q.query(
        `DELETE FROM search_documents
         WHERE tenant = $1 AND scope = $2
           AND (thread_id = $3 OR (entity_type = 'thread' AND entity_id = $3))`,
        [tenant, scope, threadId],
      );
    });
  }

  async deleteScope(tenant: string, scope: string): Promise<void> {
    await this.asTenant(tenant, async (q) => {
      await q.query(`DELETE FROM search_documents WHERE tenant = $1 AND scope = $2`, [tenant, scope]);
    });
  }

  async search(q: SearchStoreQuery): Promise<SearchStoreResult> {
    const norm = normalizeSearchQuery(q.query);
    if (!norm || q.allowedScopes.length === 0) {
      return { hits: [], totalByCategory: emptyCategoryTotals(), filteredTotal: 0, hasMore: false };
    }

    const prefixTs = buildPrefixTsQuery(norm);
    const likePattern = `%${escapeLike(norm)}%`;
    const useTrgm = norm.length >= 3;
    const scopes = [...new Set(q.allowedScopes)];
    const types = q.types?.length ? [...new Set(q.types)] : null;
    const limit = Math.max(1, Math.min(200, Math.trunc(q.limit)));
    const offset = Math.max(0, Math.trunc(q.offset));

    return this.asTenant(q.tenant, async (client) => {
      // Align pg_trgm word_similarity threshold so `<%` uses the GIN `gin_trgm_ops` index.
      await client.query("SELECT set_config('pg_trgm.word_similarity_threshold', '0.35', true)");

      // Single-pass CTE: materializes matched rows once, computes category counts and ranked page in 1 SQL round-trip,
      // and uses `ts_filter(tsv_*, '{a}')` on the stored tsvector columns instead of 4× runtime `to_tsvector(..., d.title)`.
      const combinedRes = await client.query<{
        counts_json: Record<string, number> | null;
        rows_json: PgSearchRow[] | null;
      }>(
        `WITH q AS (
           SELECT
             websearch_to_tsquery('russian', $3) AS q_ru,
             websearch_to_tsquery('english', $3) AS q_en,
             websearch_to_tsquery('simple', $3)  AS q_simple,
             CASE WHEN $4::text IS NOT NULL THEN to_tsquery('russian', $4) ELSE NULL END AS q_pref_ru,
             CASE WHEN $4::text IS NOT NULL THEN to_tsquery('english', $4) ELSE NULL END AS q_pref_en,
             CASE WHEN $4::text IS NOT NULL THEN to_tsquery('simple', $4)  ELSE NULL END AS q_pref_simple
         ),
         matched AS MATERIALIZED (
           SELECT
             d.tenant, d.scope, d.entity_type, d.entity_id,
             d.space_id, d.conversation_id, d.thread_id, d.message_id, d.message_seq,
             d.file_path, d.media_type, d.report_path,
             d.title, d.body,
             d.author_kind, d.author_id, d.author_name,
             d.updated_at,
             d.tsv_ru, d.tsv_en, d.tsv_simple
           FROM search_documents d
           CROSS JOIN q
           WHERE d.tenant = $1
             AND d.scope = ANY($2::text[])
             AND (d.entity_type <> 'file' OR COALESCE(d.file_path, d.entity_id) NOT LIKE '.derived/%')
             AND (
               (q.q_ru <> ''::tsquery AND d.tsv_ru @@ q.q_ru)
               OR (q.q_en <> ''::tsquery AND d.tsv_en @@ q.q_en)
               OR (q.q_simple <> ''::tsquery AND d.tsv_simple @@ q.q_simple)
               OR (q.q_pref_ru IS NOT NULL AND q.q_pref_ru <> ''::tsquery AND d.tsv_ru @@ q.q_pref_ru)
               OR (q.q_pref_en IS NOT NULL AND q.q_pref_en <> ''::tsquery AND d.tsv_en @@ q.q_pref_en)
               OR (q.q_pref_simple IS NOT NULL AND q.q_pref_simple <> ''::tsquery AND d.tsv_simple @@ q.q_pref_simple)
               OR ($6::boolean AND (d.title % $3 OR d.body % $3 OR $3 <% d.title OR $3 <% d.body))
               OR d.title ILIKE $5 ESCAPE '\\'
               OR d.body ILIKE $5 ESCAPE '\\'
             )
         ),
         counts AS (
           SELECT entity_type, COUNT(*)::int AS cnt
           FROM matched
           GROUP BY entity_type
         ),
         ranked AS (
           SELECT
             m.tenant, m.scope, m.entity_type, m.entity_id,
             m.space_id, m.conversation_id, m.thread_id, m.message_id, m.message_seq,
             m.file_path, m.media_type, m.report_path,
             m.title, m.body,
             m.author_kind, m.author_id, m.author_name,
             m.updated_at,
             (
               GREATEST(
                 CASE WHEN q.q_ru <> ''::tsquery THEN ts_rank_cd(m.tsv_ru, q.q_ru) ELSE 0 END,
                 CASE WHEN q.q_en <> ''::tsquery THEN ts_rank_cd(m.tsv_en, q.q_en) ELSE 0 END,
                 CASE WHEN q.q_simple <> ''::tsquery THEN ts_rank_cd(m.tsv_simple, q.q_simple) ELSE 0 END,
                 CASE WHEN q.q_pref_ru IS NOT NULL AND q.q_pref_ru <> ''::tsquery THEN ts_rank_cd(m.tsv_ru, q.q_pref_ru) * 0.9 ELSE 0 END,
                 CASE WHEN q.q_pref_en IS NOT NULL AND q.q_pref_en <> ''::tsquery THEN ts_rank_cd(m.tsv_en, q.q_pref_en) * 0.9 ELSE 0 END,
                 CASE WHEN q.q_pref_simple IS NOT NULL AND q.q_pref_simple <> ''::tsquery THEN ts_rank_cd(m.tsv_simple, q.q_pref_simple) * 0.9 ELSE 0 END
               ) * 2.0
               + CASE
                   WHEN m.title ILIKE $5 ESCAPE '\\' THEN 2.0
                   WHEN (q.q_ru <> ''::tsquery AND ts_filter(m.tsv_ru, '{a}') @@ q.q_ru)
                     OR (q.q_en <> ''::tsquery AND ts_filter(m.tsv_en, '{a}') @@ q.q_en)
                     OR (q.q_simple <> ''::tsquery AND ts_filter(m.tsv_simple, '{a}') @@ q.q_simple)
                     OR (q.q_pref_simple IS NOT NULL AND q.q_pref_simple <> ''::tsquery AND ts_filter(m.tsv_simple, '{a}') @@ q.q_pref_simple)
                     OR ($6::boolean AND $3 <% m.title)
                   THEN 1.2
                   ELSE 0.0
                 END
               + GREATEST(
                   CASE WHEN $6::boolean THEN word_similarity($3, m.title) * 1.5 ELSE 0 END,
                   CASE WHEN $6::boolean THEN word_similarity($3, m.body) ELSE 0 END
                 )
               + (0.15 / (1.0 + GREATEST(0.0, EXTRACT(EPOCH FROM (now() - m.updated_at)) / 86400.0) / 30.0))
             )::float8 AS score
           FROM matched m
           CROSS JOIN q
           WHERE ($7::text[] IS NULL OR m.entity_type = ANY($7::text[]))
           ORDER BY score DESC, m.updated_at DESC
           LIMIT $8 OFFSET $9
         )
         SELECT
           COALESCE((SELECT jsonb_object_agg(entity_type, cnt) FROM counts), '{}'::jsonb) AS counts_json,
           COALESCE((SELECT jsonb_agg(to_jsonb(r)) FROM ranked r), '[]'::jsonb) AS rows_json`,
        [q.tenant, scopes, norm, prefixTs, likePattern, useTrgm, types, limit, offset],
      );

      const row = combinedRes.rows[0];
      const countsObj = row?.counts_json ?? {};
      const totals = { spaces: 0, chats: 0, threads: 0, files: 0 };
      let filteredTotal = 0;
      const typeSet = types ? new Set(types) : null;
      for (const [entityType, rawCnt] of Object.entries(countsObj)) {
        const cnt = Number(rawCnt ?? 0);
        const et = entityType as IndexedEntityType;
        const cat = categoryOfEntityType(et);
        totals[cat] += cnt;
        if (!typeSet || typeSet.has(et)) {
          filteredTotal += cnt;
        }
      }

      const rawRows = Array.isArray(row?.rows_json) ? row.rows_json : [];
      const hits = rawRows.map((r) => buildSearchHit(toDocRow(r), norm, Number(r.score)));
      return {
        hits,
        totalByCategory: totals,
        filteredTotal,
        hasMore: offset + hits.length < filteredTotal,
      };
    });
  }

  async close(): Promise<void> {
    if (this.ownsPool) {
      await this.pool.end();
    }
  }
}

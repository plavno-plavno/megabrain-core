import type pg from "pg";
import {
  stripAttachmentsForSearch,
  type SearchDocumentInput,
  type WorkspaceSearchStore,
} from "@megabrain/stream";
import { extractSearchText, MAX_INDEX_TEXT_BYTES, truncateUtf8Bytes } from "./text-extract.js";
import type { ObjectStore } from "./store.js";

export interface BackfillScopeRef {
  readonly tenant: string;
  readonly spaceId: string;
}

export interface BackfillPersonalConversation {
  readonly tenant: string;
  readonly userId: string;
  readonly conversationId: string;
  readonly title: string;
  readonly updatedAt: string;
  readonly messages: readonly {
    readonly id: string;
    readonly seq?: number;
    readonly role: "user" | "assistant";
    readonly text: string;
    readonly attachments?: readonly string[];
    readonly updatedAt?: string;
  }[];
}

export interface BackfillSpaceThread {
  readonly tenant: string;
  readonly spaceId: string;
  readonly threadId: string;
  readonly title: string;
  readonly archived?: boolean;
  readonly updatedAt: string;
  readonly messages: readonly {
    readonly id: string;
    readonly seq: number;
    readonly text: string;
    readonly attachments?: readonly string[];
    readonly authorKind?: "user" | "agent";
    readonly authorId?: string;
    readonly authorName?: string;
    readonly ts?: string;
  }[];
}

export interface BackfillTranscriptSource {
  listPersonalConversations?(tenants?: readonly string[]): AsyncIterable<BackfillPersonalConversation> | Promise<readonly BackfillPersonalConversation[]>;
  listSpaceThreads?(tenants?: readonly string[]): AsyncIterable<BackfillSpaceThread> | Promise<readonly BackfillSpaceThread[]>;
}

export interface BackfillFileRow {
  readonly tenant: string;
  readonly space_id: string;
  readonly path: string;
  readonly version_id: string;
  readonly media_type: string;
  readonly author_user: string;
  readonly author_agent: string | null;
  readonly created_at: Date | string;
  readonly artifact_title: string | null;
  readonly derived_version_id: string | null;
  readonly has_report: boolean;
}

export interface BackfillFileSource {
  listScopes(tenants?: readonly string[]): Promise<readonly BackfillScopeRef[]>;
  listScopeFiles(scope: BackfillScopeRef, pageSize: number, afterPath?: string): Promise<readonly BackfillFileRow[]>;
  readObject(tenant: string, spaceId: string, path: string, versionId?: string): Promise<Uint8Array>;
}

export interface BackfillDeps {
  readonly search: WorkspaceSearchStore;
  readonly files?: BackfillFileSource;
  readonly transcripts?: BackfillTranscriptSource;
  readonly tenants?: readonly string[];
  readonly batchSize?: number;
}

export interface BackfillStats {
  readonly filesIndexed: number;
  readonly filesSkipped: number;
  readonly conversationsIndexed: number;
  readonly personalMessagesIndexed: number;
  readonly threadsIndexed: number;
  readonly threadMessagesIndexed: number;
  readonly archivedThreadsSkipped: number;
}

function fileTitleFromPath(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash >= 0 ? path.slice(slash + 1) : path;
}

function pairedReportPath(path: string): string | null {
  return /\.html?$/i.test(path) ? path.replace(/\.html?$/i, ".report.json") : null;
}

function isIndexablePath(path: string): boolean {
  return path.startsWith("inbox/") || path.startsWith("docs/") || path.startsWith("artifacts/");
}

function rawSharedSpaceId(scope: string): string | null {
  return scope.startsWith("shared:") ? scope.slice("shared:".length) : null;
}

/** Creates a PostgreSQL + S3 `BackfillFileSource` that pages active non-deleted files and prefers `.derived/{path}.txt`. */
export function createPgBackfillFileSource(opts: {
  readonly pool: pg.Pool;
  readonly objects: ObjectStore;
  readonly scopes?: readonly BackfillScopeRef[];
}): BackfillFileSource {
  return {
    async listScopes(tenants?: readonly string[]): Promise<readonly BackfillScopeRef[]> {
      if (opts.scopes) {
        return tenants?.length ? opts.scopes.filter((s) => tenants.includes(s.tenant)) : opts.scopes;
      }
      const res = tenants?.length
        ? await opts.pool.query<{ tenant: string; space_id: string }>(
            "SELECT tenant, space_id FROM spaces WHERE tenant = ANY($1::text[]) ORDER BY tenant, space_id",
            [[...tenants]],
          )
        : await opts.pool.query<{ tenant: string; space_id: string }>("SELECT tenant, space_id FROM spaces ORDER BY tenant, space_id");
      return res.rows.map((r) => ({ tenant: r.tenant, spaceId: r.space_id }));
    },

    async listScopeFiles(scope: BackfillScopeRef, pageSize: number, afterPath?: string): Promise<readonly BackfillFileRow[]> {
      const client = await opts.pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('mb.tenant', $1, true), set_config('mb.space', $2, true)", [scope.tenant, scope.spaceId]);
        const res = await client.query<BackfillFileRow>(
          `SELECT
             f.tenant,
             f.space_id,
             f.path,
             f.version_id,
             f.media_type,
             f.author_user,
             f.author_agent,
             f.created_at,
             (SELECT a.title FROM artifacts a WHERE a.file_id = f.id ORDER BY a.created_at DESC LIMIT 1) AS artifact_title,
             (SELECT d.version_id FROM files d WHERE d.path = '.derived/' || f.path || '.txt' AND d.current AND d.deleted_at IS NULL LIMIT 1) AS derived_version_id,
             CASE
               WHEN f.path ~* '\\.html?$' THEN EXISTS(
                 SELECT 1 FROM files r
                 WHERE r.path = regexp_replace(f.path, '\\.html?$', '.report.json', 'i')
                   AND r.current AND r.deleted_at IS NULL
               )
               ELSE false
             END AS has_report
           FROM files f
           WHERE f.tenant = $3
             AND f.space_id = $4
             AND f.current
             AND f.deleted_at IS NULL
             AND f.path NOT LIKE '.derived/%'
             AND ($1::text IS NULL OR f.path > $1)
           ORDER BY f.path ASC
           LIMIT $2`,
          [afterPath ?? null, pageSize, scope.tenant, scope.spaceId],
        );
        await client.query("COMMIT");
        return res.rows;
      } catch (e) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw e;
      } finally {
        client.release();
      }
    },

    async readObject(tenant: string, spaceId: string, path: string, versionId?: string): Promise<Uint8Array> {
      return opts.objects.get(opts.objects.key(tenant, spaceId, path), versionId && versionId !== "null" ? versionId : undefined);
    },
  };
}

/**
 * Idempotent workspace search backfill (`workspace-search` design, decision 7):
 * - Reindexes all active, non-deleted files and artifacts (preferring `.derived/{path}.txt`, never creating `.derived/*` docs).
 * - Reindexes transcripts of active personal conversations and non-archived Space threads.
 * - Safe to run repeatedly: upserts update existing rows in place without creating duplicates.
 */
export async function backfillWorkspaceSearch(deps: BackfillDeps): Promise<BackfillStats> {
  const batchSize = Math.max(1, Math.min(500, deps.batchSize ?? 50));
  let filesIndexed = 0;
  let filesSkipped = 0;
  let conversationsIndexed = 0;
  let personalMessagesIndexed = 0;
  let threadsIndexed = 0;
  let threadMessagesIndexed = 0;
  let archivedThreadsSkipped = 0;

  let pending: SearchDocumentInput[] = [];
  const flush = async (): Promise<void> => {
    if (pending.length === 0) return;
    await deps.search.upsertMany(pending);
    pending = [];
  };
  const enqueue = async (doc: SearchDocumentInput): Promise<void> => {
    pending.push(doc);
    if (pending.length >= batchSize) await flush();
  };

  if (deps.files) {
    const scopes = await deps.files.listScopes(deps.tenants);
    for (const scope of scopes) {
      let afterPath: string | undefined;
      for (;;) {
        const rows = await deps.files.listScopeFiles(scope, batchSize, afterPath);
        if (rows.length === 0) break;
        for (const r of rows) {
          afterPath = r.path;
          if (!isIndexablePath(r.path)) {
            filesSkipped += 1;
            continue;
          }
          let title = r.artifact_title || fileTitleFromPath(r.path);
          let body: string;
          try {
            if (r.derived_version_id !== null) {
              const derivedPath = `.derived/${r.path}.txt`;
              const derivedBytes = await deps.files.readObject(r.tenant, r.space_id, derivedPath, r.derived_version_id);
              body = truncateUtf8Bytes(new TextDecoder("utf-8", { fatal: false }).decode(derivedBytes).trim(), MAX_INDEX_TEXT_BYTES).text;
            } else {
              const bytes = await deps.files.readObject(r.tenant, r.space_id, r.path, r.version_id);
              const extracted = await extractSearchText({ path: r.path, mediaType: r.media_type, bytes });
              if (!r.artifact_title && extracted.title) title = extracted.title;
              body = extracted.text;
            }
          } catch {
            // Keep metadata searchable even if a backing object is transiently unreadable.
            body = "";
          }
          const reportPath = r.has_report ? pairedReportPath(r.path) : null;
          await enqueue({
            tenant: r.tenant,
            scope: r.space_id,
            entityType: "file",
            entityId: r.path,
            spaceId: rawSharedSpaceId(r.space_id),
            filePath: r.path,
            mediaType: r.media_type,
            reportPath,
            title,
            body,
            authorKind: r.author_agent ? "agent" : "user",
            authorId: r.author_agent ?? r.author_user,
            updatedAt: r.created_at,
          });
          filesIndexed += 1;
        }
        if (rows.length < batchSize) break;
      }
    }
  }

  if (deps.transcripts?.listPersonalConversations) {
    const iterable = await deps.transcripts.listPersonalConversations(deps.tenants);
    for await (const conv of iterable) {
      if (deps.tenants?.length && !deps.tenants.includes(conv.tenant)) continue;
      const scope = `personal:${conv.userId}`;
      await enqueue({
        tenant: conv.tenant,
        scope,
        entityType: "conversation",
        entityId: conv.conversationId,
        conversationId: conv.conversationId,
        title: conv.title,
        body: "",
        updatedAt: conv.updatedAt,
      });
      conversationsIndexed += 1;

      for (let i = 0; i < conv.messages.length; i += 1) {
        const m = conv.messages[i]!;
        const body = m.attachments?.length
          ? `${stripAttachmentsForSearch(m.text)}\n${m.attachments.map((p) => p.split("/").pop() ?? p).join(" ")}`.trim()
          : stripAttachmentsForSearch(m.text);
        await enqueue({
          tenant: conv.tenant,
          scope,
          entityType: "personal_message",
          entityId: `${conv.conversationId}:${m.id}`,
          conversationId: conv.conversationId,
          messageId: m.id,
          messageSeq: m.seq ?? i + 1,
          title: conv.title,
          body,
          authorKind: m.role === "assistant" ? "agent" : "user",
          authorId: m.role === "assistant" ? "harness" : conv.userId,
          updatedAt: m.updatedAt ?? conv.updatedAt,
        });
        personalMessagesIndexed += 1;
      }
    }
  }

  if (deps.transcripts?.listSpaceThreads) {
    const iterable = await deps.transcripts.listSpaceThreads(deps.tenants);
    for await (const thr of iterable) {
      if (deps.tenants?.length && !deps.tenants.includes(thr.tenant)) continue;
      if (thr.archived) {
        archivedThreadsSkipped += 1;
        continue;
      }
      const scope = `shared:${thr.spaceId}`;
      await enqueue({
        tenant: thr.tenant,
        scope,
        entityType: "thread",
        entityId: thr.threadId,
        spaceId: thr.spaceId,
        threadId: thr.threadId,
        title: thr.title,
        body: "",
        updatedAt: thr.updatedAt,
      });
      threadsIndexed += 1;

      for (const m of thr.messages) {
        const body = m.attachments?.length
          ? `${stripAttachmentsForSearch(m.text)}\n${m.attachments.map((p) => p.split("/").pop() ?? p).join(" ")}`.trim()
          : stripAttachmentsForSearch(m.text);
        await enqueue({
          tenant: thr.tenant,
          scope,
          entityType: "thread_message",
          entityId: `${thr.threadId}:${m.seq}`,
          spaceId: thr.spaceId,
          threadId: thr.threadId,
          messageId: m.id,
          messageSeq: m.seq,
          title: thr.title,
          body,
          authorKind: m.authorKind ?? null,
          authorId: m.authorId ?? null,
          authorName: m.authorName ?? null,
          updatedAt: m.ts ?? thr.updatedAt,
        });
        threadMessagesIndexed += 1;
      }
    }
  }

  await flush();

  return {
    filesIndexed,
    filesSkipped,
    conversationsIndexed,
    personalMessagesIndexed,
    threadsIndexed,
    threadMessagesIndexed,
    archivedThreadsSkipped,
  };
}

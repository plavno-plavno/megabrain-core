import pg from "pg";
import { ShownMessage } from "@megabrain/contracts";
import type { SpaceUnreadSummary, ThreadNotifyMode, ThreadReader, ThreadSummary } from "@megabrain/contracts";
import {
  compactThreadPreview,
  computeOtherReadWatermark,
  type HistoryKey,
  type HistoryRows,
  type MarkReadInput,
  type MarkReadResult,
  type RecordThreadMessageInput,
  type ThreadReadMeta,
  type ThreadStatePort,
  type UpsertThreadInput,
} from "@megabrain/stream";

/**
 * PostgreSQL (`megabrain`) projection for thread state, unread counters, and `Top-2 Watermark`.
 * Each operation runs inside a transaction with `mb.tenant` to enforce RLS.
 */
export class PostgresThreadStateStore implements ThreadStatePort {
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

  async readHistory(key: HistoryKey, window: { limit: number; beforeSeq?: number }): Promise<HistoryRows | undefined> {
    if (!Number.isInteger(window.limit) || window.limit < 1 || window.limit > 50) return;
    const before = Math.min(window.beforeSeq ?? Number.MAX_SAFE_INTEGER, 2147483648);
    return this.asTenant(key.tenant, async (q) => {
      await q.query("SELECT set_config('mb.space', $1, true), set_config('statement_timeout', '150ms', true)", [key.spaceId]);
      const result = await q.query<{ body: unknown; title: string; latest_msg_at: Date; latest_seq: number }>(
        `SELECT h.body, i.title, i.latest_msg_at, i.latest_seq
         FROM thread_index i JOIN thread_history h USING (tenant, space_id, thread_id)
         WHERE i.tenant=$1 AND i.space_id=$2 AND i.thread_id=$3 AND NOT i.archived
           AND h.stream_cursor=$4 AND h.seq BETWEEN LEAST(i.latest_seq, $5::bigint-1) - $6::int + 1
                                              AND LEAST(i.latest_seq, $5::bigint-1)
         ORDER BY h.seq`,
        [key.tenant, key.spaceId, key.threadId, key.cursor, before, window.limit],
      );
      const first = result.rows[0];
      if (!first) return;
      const end = Math.min(first.latest_seq, before - 1);
      const expected = Math.min(window.limit, end);
      // A gap, an old cursor, or a partial backfill must never be treated as the end of history.
      if (result.rows.length !== expected) return;
      const messages = result.rows.map(({ body }) => ShownMessage.parse(body));
      if (messages.some((m, i) => m.seq !== end - expected + 1 + i ||
          (m.spaceId && m.spaceId !== key.spaceId) || (m.threadId && m.threadId !== key.threadId))) return;
      return { title: first.title, updatedAt: first.latest_msg_at.toISOString(), messageCount: first.latest_seq, messages };
    });
  }

  async saveHistory(key: HistoryKey, count: number, messages: readonly ShownMessage[]): Promise<void> {
    if (!messages.length || messages.length > 50 || !key.cursor || key.cursor === "0-0") return;
    const rows = messages.map((m) => ShownMessage.parse(m));
    if (rows.some((m) => !m.seq || m.seq > count || (m.spaceId && m.spaceId !== key.spaceId) ||
        (m.threadId && m.threadId !== key.threadId))) return;
    await this.asTenant(key.tenant, async (q) => {
      const ids = [key.tenant, key.spaceId, key.threadId];
      await q.query("SELECT set_config('mb.space', $1, true), set_config('statement_timeout', '250ms', true)", [key.spaceId]);
      // Serialize against archive. Do not revive a deleted thread or repair a lagging index here.
      const live = await q.query(
        `SELECT 1 FROM thread_index WHERE tenant=$1 AND space_id=$2 AND thread_id=$3
         AND NOT archived AND latest_seq=$4 FOR SHARE`, [...ids, count],
      );
      if (!live.rowCount) return;
      await q.query(
        `INSERT INTO thread_history (tenant, space_id, thread_id, seq, stream_cursor, body)
         SELECT $1, $2, $3, (msg->>'seq')::int, $4, msg FROM jsonb_array_elements($5::jsonb) msg
         ORDER BY (msg->>'seq')::int
         ON CONFLICT (tenant,space_id,thread_id,seq) DO UPDATE SET
           stream_cursor=EXCLUDED.stream_cursor, body=EXCLUDED.body
         WHERE string_to_array(thread_history.stream_cursor,'-')::bigint[]
             < string_to_array(EXCLUDED.stream_cursor,'-')::bigint[]`,
        [...ids, key.cursor, JSON.stringify(rows)],
      );
    });
  }

  async upsertThread(input: UpsertThreadInput): Promise<void> {
    await this.asTenant(input.tenant, async (q) => {
      await q.query(
        `INSERT INTO thread_index (tenant, space_id, thread_id, title, latest_seq, latest_msg_at, archived, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6::timestamptz, false, now())
         ON CONFLICT (tenant, space_id, thread_id) DO UPDATE
           SET title = CASE WHEN EXCLUDED.title <> '' THEN EXCLUDED.title ELSE thread_index.title END,
               latest_seq = GREATEST(thread_index.latest_seq, EXCLUDED.latest_seq),
               latest_msg_at = GREATEST(thread_index.latest_msg_at, EXCLUDED.latest_msg_at),
               updated_at = now()`,
        [input.tenant, input.spaceId, input.threadId, input.title, input.latestSeq ?? 0, input.updatedAt],
      );
    });
  }

  async recordMessage(input: RecordThreadMessageInput): Promise<MarkReadResult> {
    const preview = compactThreadPreview(input.preview);
    return this.asTenant(input.tenant, async (q) => {
      await q.query(
        `INSERT INTO thread_index (
           tenant, space_id, thread_id, title, latest_seq, latest_msg_at,
           latest_author_kind, latest_author_id, latest_author_name, latest_preview,
           archived, updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7, $8, $9, $10, false, now())
         ON CONFLICT (tenant, space_id, thread_id) DO UPDATE
           SET title = CASE WHEN EXCLUDED.title <> '' THEN EXCLUDED.title ELSE thread_index.title END,
               latest_seq = GREATEST(thread_index.latest_seq, EXCLUDED.latest_seq),
               latest_msg_at = CASE WHEN EXCLUDED.latest_seq >= thread_index.latest_seq THEN EXCLUDED.latest_msg_at ELSE thread_index.latest_msg_at END,
               latest_author_kind = CASE WHEN EXCLUDED.latest_seq >= thread_index.latest_seq THEN EXCLUDED.latest_author_kind ELSE thread_index.latest_author_kind END,
               latest_author_id = CASE WHEN EXCLUDED.latest_seq >= thread_index.latest_seq THEN EXCLUDED.latest_author_id ELSE thread_index.latest_author_id END,
               latest_author_name = CASE WHEN EXCLUDED.latest_seq >= thread_index.latest_seq THEN EXCLUDED.latest_author_name ELSE thread_index.latest_author_name END,
               latest_preview = CASE WHEN EXCLUDED.latest_seq >= thread_index.latest_seq THEN EXCLUDED.latest_preview ELSE thread_index.latest_preview END,
               archived = false,
               updated_at = now()`,
        [
          input.tenant,
          input.spaceId,
          input.threadId,
          input.title ?? input.threadId,
          input.seq,
          input.ts,
          input.author.kind,
          input.author.id,
          input.author.name,
          preview,
        ],
      );

      for (const uid of input.mentionedUserIds ?? []) {
        if (!uid || uid === input.author.id) continue;
        await q.query(
          `INSERT INTO thread_mentions (tenant, space_id, thread_id, user_id, seq, message_id, author_name)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (tenant, space_id, thread_id, user_id, seq) DO NOTHING`,
          [input.tenant, input.spaceId, input.threadId, uid, input.seq, input.messageId, input.author.name],
        );
      }

      if (input.autoReadUserId) {
        return this.markReadInTx(q, {
          tenant: input.tenant,
          spaceId: input.spaceId,
          threadId: input.threadId,
          userId: input.autoReadUserId,
          seq: input.seq,
        });
      }

      const row = await q.query<{ max_read_seq: number; max_read_by_user: string | null; second_read_seq: number }>(
        `SELECT max_read_seq, max_read_by_user, second_read_seq
         FROM thread_index WHERE tenant = $1 AND space_id = $2 AND thread_id = $3`,
        [input.tenant, input.spaceId, input.threadId],
      );
      const t = row.rows[0];
      return {
        userLastReadSeq: 0,
        maxReadSeq: t?.max_read_seq ?? 0,
        maxReadByUser: t?.max_read_by_user ?? null,
        secondReadSeq: t?.second_read_seq ?? 0,
        watermarkChanged: false,
        userCursorAdvanced: false,
      };
    });
  }

  private async markReadInTx(q: pg.PoolClient, input: MarkReadInput): Promise<MarkReadResult> {
    const res = await q.query<{
      user_last_read_seq: number;
      max_read_seq: number;
      max_read_by_user: string | null;
      second_read_seq: number;
      watermark_changed: boolean;
      user_cursor_advanced: boolean;
    }>(
      `WITH prev AS (
         SELECT COALESCE(
           (SELECT last_read_seq FROM thread_read_state WHERE tenant = $1 AND space_id = $2 AND thread_id = $3 AND user_id = $4),
           0
         ) AS prev_seq
       ),
       up AS (
         INSERT INTO thread_read_state (tenant, space_id, thread_id, user_id, last_read_seq, baseline_seq, updated_at)
         VALUES ($1, $2, $3, $4, $5, 0, now())
         ON CONFLICT (tenant, space_id, thread_id, user_id) DO UPDATE
           SET last_read_seq = GREATEST(thread_read_state.last_read_seq, EXCLUDED.last_read_seq),
               updated_at = CASE WHEN EXCLUDED.last_read_seq > thread_read_state.last_read_seq THEN now() ELSE thread_read_state.updated_at END
         RETURNING last_read_seq
       ),
       del_mentions AS (
         DELETE FROM thread_mentions
         WHERE tenant = $1 AND space_id = $2 AND thread_id = $3 AND user_id = $4
           AND seq <= (SELECT last_read_seq FROM up)
       ),
       idx AS (
         UPDATE thread_index t
         SET
           second_read_seq = CASE
             WHEN (SELECT last_read_seq FROM up) > t.max_read_seq AND t.max_read_by_user IS DISTINCT FROM $4
               THEN t.max_read_seq
             WHEN t.max_read_by_user IS DISTINCT FROM $4 AND (SELECT last_read_seq FROM up) > t.second_read_seq
               THEN (SELECT last_read_seq FROM up)
             ELSE t.second_read_seq
           END,
           max_read_by_user = CASE
             WHEN (SELECT last_read_seq FROM up) > t.max_read_seq THEN $4
             ELSE t.max_read_by_user
           END,
           max_read_seq = GREATEST(t.max_read_seq, (SELECT last_read_seq FROM up)),
           updated_at = now()
         WHERE t.tenant = $1 AND t.space_id = $2 AND t.thread_id = $3
           AND (
             (SELECT last_read_seq FROM up) > t.max_read_seq
             OR (t.max_read_by_user IS DISTINCT FROM $4 AND (SELECT last_read_seq FROM up) > t.second_read_seq)
           )
         RETURNING max_read_seq, max_read_by_user, second_read_seq
       )
       SELECT
         (SELECT last_read_seq FROM up) AS user_last_read_seq,
         ((SELECT last_read_seq FROM up) > (SELECT prev_seq FROM prev)) AS user_cursor_advanced,
         COALESCE((SELECT max_read_seq FROM idx), t.max_read_seq, 0) AS max_read_seq,
         COALESCE((SELECT max_read_by_user FROM idx), t.max_read_by_user) AS max_read_by_user,
         COALESCE((SELECT second_read_seq FROM idx), t.second_read_seq, 0) AS second_read_seq,
         EXISTS(SELECT 1 FROM idx) AS watermark_changed
       FROM (SELECT 1) dummy
       LEFT JOIN thread_index t ON t.tenant = $1 AND t.space_id = $2 AND t.thread_id = $3`,
      [input.tenant, input.spaceId, input.threadId, input.userId, input.seq],
    );

    const row = res.rows[0];
    return {
      userLastReadSeq: row?.user_last_read_seq ?? input.seq,
      maxReadSeq: row?.max_read_seq ?? 0,
      maxReadByUser: row?.max_read_by_user ?? null,
      secondReadSeq: row?.second_read_seq ?? 0,
      watermarkChanged: Boolean(row?.watermark_changed),
      userCursorAdvanced: Boolean(row?.user_cursor_advanced),
    };
  }

  async markRead(input: MarkReadInput): Promise<MarkReadResult> {
    return this.asTenant(input.tenant, (q) => this.markReadInTx(q, input));
  }

  async setNotifyMode(input: {
    readonly tenant: string;
    readonly spaceId: string;
    readonly threadId: string;
    readonly userId: string;
    readonly mode: ThreadNotifyMode;
  }): Promise<void> {
    await this.asTenant(input.tenant, async (q) => {
      await q.query(
        `INSERT INTO thread_read_state (tenant, space_id, thread_id, user_id, last_read_seq, baseline_seq, notify_mode, updated_at)
         VALUES ($1, $2, $3, $4, 0, 0, $5, now())
         ON CONFLICT (tenant, space_id, thread_id, user_id) DO UPDATE
           SET notify_mode = EXCLUDED.notify_mode`,
        [input.tenant, input.spaceId, input.threadId, input.userId, input.mode],
      );
    });
  }

  async archiveThread(input: { readonly tenant: string; readonly spaceId: string; readonly threadId: string }): Promise<void> {
    await this.asTenant(input.tenant, async (q) => {
      await q.query(
        `UPDATE thread_index SET archived = true, updated_at = now()
         WHERE tenant = $1 AND space_id = $2 AND thread_id = $3`,
        [input.tenant, input.spaceId, input.threadId],
      );
      await q.query("SELECT set_config('mb.space', $1, true)", [input.spaceId]);
      await q.query("DELETE FROM thread_history WHERE tenant=$1 AND space_id=$2 AND thread_id=$3",
        [input.tenant, input.spaceId, input.threadId]);
      await q.query(
        `DELETE FROM thread_mentions WHERE tenant = $1 AND space_id = $2 AND thread_id = $3`,
        [input.tenant, input.spaceId, input.threadId],
      );
    });
  }

  async listThreads(input: {
    readonly tenant: string;
    readonly spaceId: string;
    readonly userId: string;
    readonly limit?: number;
  }): Promise<ThreadSummary[]> {
    return this.asTenant(input.tenant, async (q) => {
      const res = await q.query<{
        thread_id: string;
        space_id: string;
        title: string;
        updated_at: Date | string;
        latest_seq: number;
        latest_preview: string | null;
        last_read_seq: number;
        unread_count: number;
        unread_mentions: number;
        other_read_watermark: number;
        notify_mode: ThreadNotifyMode;
      }>(
        `SELECT
           t.thread_id,
           t.space_id,
           t.title,
           t.latest_msg_at AS updated_at,
           t.latest_seq,
           t.latest_preview,
           COALESCE(r.last_read_seq, 0)::int AS last_read_seq,
           GREATEST(0, t.latest_seq - GREATEST(COALESCE(r.last_read_seq, 0), COALESCE(r.baseline_seq, 0)))::int AS unread_count,
           (
             SELECT COUNT(*)::int FROM thread_mentions m
             WHERE m.tenant = t.tenant AND m.space_id = t.space_id AND m.thread_id = t.thread_id
               AND m.user_id = $3 AND m.seq > GREATEST(COALESCE(r.last_read_seq, 0), COALESCE(r.baseline_seq, 0))
           ) AS unread_mentions,
           CASE WHEN t.max_read_by_user = $3 THEN t.second_read_seq ELSE t.max_read_seq END::int AS other_read_watermark,
           COALESCE(r.notify_mode, 'all') AS notify_mode
         FROM thread_index t
         LEFT JOIN thread_read_state r
           ON r.tenant = t.tenant AND r.space_id = t.space_id AND r.thread_id = t.thread_id AND r.user_id = $3
         WHERE t.tenant = $1 AND t.space_id = $2 AND NOT t.archived
         ORDER BY t.latest_msg_at DESC
         LIMIT $4`,
        [input.tenant, input.spaceId, input.userId, input.limit ?? 500],
      );

      return res.rows.map((r) => ({
        id: r.thread_id,
        spaceId: r.space_id,
        title: r.title,
        updatedAt: typeof r.updated_at === "string" ? r.updated_at : r.updated_at.toISOString(),
        messageCount: r.latest_seq,
        latestSeq: r.latest_seq,
        unreadCount: r.unread_count,
        unreadMentions: r.unread_mentions,
        lastReadSeq: r.last_read_seq,
        otherReadWatermark: r.other_read_watermark,
        notifyMode: r.notify_mode,
        ...(r.latest_preview ? { lastPreview: r.latest_preview } : {}),
      }));
    });
  }

  async getThreadReadMeta(input: {
    readonly tenant: string;
    readonly spaceId: string;
    readonly threadId: string;
    readonly userId: string;
  }): Promise<ThreadReadMeta> {
    return this.asTenant(input.tenant, async (q) => {
      const res = await q.query<{
        last_read_seq: number;
        max_read_seq: number;
        max_read_by_user: string | null;
        second_read_seq: number;
      }>(
        `SELECT
           COALESCE(r.last_read_seq, 0)::int AS last_read_seq,
           COALESCE(t.max_read_seq, 0)::int AS max_read_seq,
           t.max_read_by_user,
           COALESCE(t.second_read_seq, 0)::int AS second_read_seq
         FROM (SELECT 1) dummy
         LEFT JOIN thread_index t ON t.tenant = $1 AND t.space_id = $2 AND t.thread_id = $3
         LEFT JOIN thread_read_state r ON r.tenant = $1 AND r.space_id = $2 AND r.thread_id = $3 AND r.user_id = $4`,
        [input.tenant, input.spaceId, input.threadId, input.userId],
      );
      const row = res.rows[0];
      return {
        lastReadSeq: row?.last_read_seq ?? 0,
        otherReadWatermark: computeOtherReadWatermark(
          input.userId,
          row?.max_read_seq ?? 0,
          row?.max_read_by_user ?? null,
          row?.second_read_seq ?? 0,
        ),
      };
    });
  }

  async getSpaceUnreadSummaries(input: {
    readonly tenant: string;
    readonly userId: string;
    readonly spaceIds: readonly string[];
  }): Promise<SpaceUnreadSummary[]> {
    if (input.spaceIds.length === 0) return [];
    return this.asTenant(input.tenant, async (q) => {
      const res = await q.query<{
        space_id: string;
        unread_count: number;
        unread_mentions: number;
        latest_msg_at: Date | string | null;
      }>(
        `SELECT
           t.space_id,
           SUM(
             CASE
               WHEN COALESCE(r.notify_mode, 'all') = 'muted' THEN 0
               WHEN COALESCE(r.notify_mode, 'all') = 'mentions' THEN COALESCE(mc.cnt, 0)
               ELSE GREATEST(0, t.latest_seq - GREATEST(COALESCE(r.last_read_seq, 0), COALESCE(r.baseline_seq, 0)))
             END
           )::int AS unread_count,
           COALESCE(SUM(mc.cnt), 0)::int AS unread_mentions,
           MAX(t.latest_msg_at) AS latest_msg_at
         FROM thread_index t
         LEFT JOIN thread_read_state r
           ON r.tenant = t.tenant AND r.space_id = t.space_id AND r.thread_id = t.thread_id AND r.user_id = $3
         LEFT JOIN (
           SELECT space_id, thread_id, COUNT(*)::int AS cnt
           FROM thread_mentions
           WHERE tenant = $1 AND user_id = $3 AND space_id = ANY($2::text[])
           GROUP BY space_id, thread_id
         ) mc ON mc.space_id = t.space_id AND mc.thread_id = t.thread_id
         WHERE t.tenant = $1 AND t.space_id = ANY($2::text[]) AND NOT t.archived
         GROUP BY t.space_id`,
        [input.tenant, [...input.spaceIds], input.userId],
      );
      const byId = new Map(res.rows.map((r) => [r.space_id, r]));
      return input.spaceIds.map((sid) => {
        const r = byId.get(sid);
        return {
          spaceId: sid,
          unreadCount: r?.unread_count ?? 0,
          unreadMentions: r?.unread_mentions ?? 0,
          ...(r?.latest_msg_at
            ? { latestMsgAt: typeof r.latest_msg_at === "string" ? r.latest_msg_at : r.latest_msg_at.toISOString() }
            : {}),
        };
      });
    });
  }

  async listReaders(input: {
    readonly tenant: string;
    readonly spaceId: string;
    readonly threadId: string;
    readonly seq: number;
    readonly limit?: number;
  }): Promise<ThreadReader[]> {
    return this.asTenant(input.tenant, async (q) => {
      const res = await q.query<{ user_id: string; updated_at: Date | string }>(
        `SELECT user_id, updated_at
         FROM thread_read_state
         WHERE tenant = $1 AND space_id = $2 AND thread_id = $3 AND last_read_seq >= $4
         ORDER BY updated_at DESC
         LIMIT $5`,
        [input.tenant, input.spaceId, input.threadId, input.seq, input.limit ?? 100],
      );
      return res.rows.map((r) => ({
        userId: r.user_id,
        readAt: typeof r.updated_at === "string" ? r.updated_at : r.updated_at.toISOString(),
      }));
    });
  }

  async close(): Promise<void> {
    if (this.ownsPool) {
      await this.pool.end();
    }
  }
}

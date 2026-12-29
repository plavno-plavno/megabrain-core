import { extract, type Attachment } from "./media.js";
import type { Pool, PoolClient } from "pg";
import type { Event, Mode } from "./telegram.js";

export interface Connection {
  tenant: string;
  id: string;
  mode: Mode;
  telegramUser: number;
}
export interface Selection {
  chat: string;
  since: number;
}
export interface Inbox {
  download?: (a: Attachment) => Promise<Buffer>;
  selections(): Promise<Selection[]>;
  offset(): Promise<number>;
  commit(events: Event[], offset?: number): Promise<void>;
}

const active = "state='active' AND valid_until > clock_timestamp()";

export class Store implements Inbox {
  download?: (a: Attachment) => Promise<Buffer>;
  constructor(
    private readonly pool: Pool,
    readonly connection: Connection,
    private readonly managed?: { refresh(): Promise<unknown>; setUnavailable?(value: boolean): void },
  ) {}

  private async transaction<T>(action: (db: PoolClient) => Promise<T>): Promise<T> {
    const db = await this.pool.connect();
    try {
      await db.query("BEGIN");
      await db.query("SELECT set_config('mb.tenant', $1, true)", [this.connection.tenant]);
      const value = await action(db);
      await db.query("COMMIT");
      return value;
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    } finally {
      db.release();
    }
  }

  private get params() {
    const { tenant, id, mode, telegramUser } = this.connection;
    return [tenant, id, mode, telegramUser];
  }

  async selections(): Promise<Selection[]> {
    return this.transaction(async (db) => {
      const { rows } = await db.query<Selection>(
        `
        SELECT chat_id::text AS chat, extract(epoch from min(history_from))::float8 AS since
        FROM meridian_connectors.bindings JOIN meridian_connectors.sessions USING (tenant,connection_id)
        WHERE tenant=$1 AND connection_id=$2 AND mode=$3 AND telegram_user=$4 AND ${active}
        GROUP BY chat_id ORDER BY chat_id`,
        this.params,
      );
      return rows;
    });
  }

  async offset(): Promise<number> {
    return this.transaction(async (db) => {
      const { rows } = await db.query(
        `
        SELECT next_offset FROM meridian_connectors.sessions
        WHERE tenant=$1 AND connection_id=$2 AND mode=$3 AND telegram_user=$4`,
        this.params,
      );
      if (!rows.length) throw new Error("unknown_session");
      return Number(rows[0].next_offset);
    });
  }

  async commit(events: Event[], offset?: number): Promise<void> {
    if (events.length) await this.managed?.refresh();
    // Split large batches before downloads. Only the final transaction advances the
    // provider cursor, so an interrupted batch can safely replay earlier revisions.
    let attachments = 0;
    const split = events.findIndex((e) => e.kind === "text" && !!e.attachment && ++attachments > 4);
    if (split > 0) {
      await this.commit(events.slice(0, split));
      return this.commit(events.slice(split), offset);
    }
    const batch = events.map((event) => ({ ...event }));
    let mediaBytes = 0;
    for (const event of batch) {
      if (event.kind !== "text") continue;
      delete event.extracted;
      if (!event.attachment || !this.download) continue;
      const a = event.attachment;
      const permit = await this.transaction(async (db) =>
        db.query(
          `SELECT 1 FROM meridian_connectors.bindings
        WHERE tenant=$1 AND connection_id=$2 AND chat_id=$3 AND $4=ANY(media) AND ${active}
        AND history_from<=to_timestamp($5) LIMIT 1`,
          [this.connection.tenant, this.connection.id, event.chat, a.kind, event.sent],
        ),
      );
      if (!permit.rowCount) continue;
      try {
        const bytes = await this.download(a);
        mediaBytes += bytes.length;
        event.extracted = await extract(a, bytes);
      } catch {
        console.error("meridian-connectors: media extraction unavailable");
      }
    }
    if (mediaBytes) await this.managed?.refresh();
    await this.transaction(async (db) => {
      const { rowCount } = await db.query(
        `
        UPDATE meridian_connectors.sessions SET last_sync=now(), next_offset=coalesce($5,next_offset)
        WHERE tenant=$1 AND connection_id=$2 AND mode=$3 AND telegram_user=$4`,
        [...this.params, offset],
      );
      if (!rowCount) throw new Error("unknown_session");
      for (const event of batch) await this.apply(db, event);
    });
    this.managed?.setUnavailable?.(false);
  }

  private async apply(db: PoolClient, event: Event) {
    const keys = [this.connection.tenant, this.connection.id, event.chat];
    if (event.kind === "lost") {
      await db.query(
        `
        WITH revoked AS (
          UPDATE meridian_connectors.bindings SET state='revoked', generation=generation+1
          WHERE tenant=$1 AND connection_id=$2 AND chat_id=$3 AND state <> 'revoked'
          RETURNING tenant,binding_id,generation
        )
        INSERT INTO meridian_connectors.outbox(tenant,binding_id,generation,operation)
        SELECT tenant,binding_id,generation-1,'lost' FROM revoked`,
        keys,
      );
      return;
    }
    const msg = event.kind === "text" ? event : undefined;
    if (msg?.attachment && !msg.extracted && !msg.text) return;
    const attachment = msg?.extracted ? msg.attachment : undefined;
    // Lock current grants in the same transaction as the checkpoint. Keep a tombstone
    // even when history has not arrived yet. Cleanup also applies while paused.
    await db.query(
      `
      WITH allowed AS (
        SELECT tenant,binding_id,generation,($12::text IS NULL OR $12=ANY(media)) AS permitted FROM meridian_connectors.bindings
        WHERE tenant=$1 AND connection_id=$2 AND chat_id=$3 AND ($12::text IS NULL OR $12=ANY(media) OR length($16::text)>0)
          AND ((${active} AND history_from <= to_timestamp($4)) OR ($5 AND state IN ('active','paused')))
        FOR UPDATE
      ), changed AS (
        INSERT INTO meridian_connectors.messages AS old
          (tenant,binding_id,generation,message_key,revision,deleted,author,sent,body,reply_key,media_kind,media_name,media_mime,media_data)
        SELECT tenant,binding_id,generation,$6,$7,$5,$8,$4::bigint,CASE WHEN permitted THEN $9 ELSE $16 END,$10,
          CASE WHEN permitted THEN $12 END,CASE WHEN permitted THEN $13 END,
          CASE WHEN permitted THEN $14 END,CASE WHEN permitted THEN $15::bytea END FROM allowed
        ON CONFLICT (tenant,binding_id,generation,message_key) DO UPDATE SET
          indexed_id=NULL,terms=NULL,embedding=NULL,revision=excluded.revision,deleted=excluded.deleted,author=excluded.author,
          media_kind=excluded.media_kind,media_name=excluded.media_name,media_mime=excluded.media_mime,media_data=excluded.media_data,sent=excluded.sent,body=excluded.body,reply_key=excluded.reply_key
        WHERE NOT old.deleted AND (excluded.deleted OR excluded.revision > old.revision)
        RETURNING tenant,binding_id,generation,message_key,revision
      )
      INSERT INTO meridian_connectors.outbox(tenant,binding_id,generation,message_key,revision,operation)
      SELECT tenant,binding_id,generation,message_key,revision,$11 FROM changed`,
      [
        ...keys,
        msg?.sent,
        !msg,
        event.key,
        msg?.revision ?? 0,
        msg?.author,
        msg?.extracted ? msg.text + "\n" + attachment?.name + "\n" + msg.extracted.text : msg?.text,
        msg?.reply,
        event.kind,
        attachment?.kind,
        attachment?.name,
        msg?.extracted?.mime,
        msg?.extracted?.bytes,
        msg?.text,
      ],
    );
  }
}

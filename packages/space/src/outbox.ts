/**
 * Space Transactional Outbox (`space_outbox` → Redpanda `mb.space.events` / ingest trigger)
 * ensuring eventual consistency between primary OLTP Space DB and optional separate Context DB.
 */
import type pg from "pg";
import { SpaceEvent } from "@megabrain/contracts";

/** Inserts a strictly validated metadata-only `SpaceEvent` inside the caller's Space DB transaction. */
export async function insertSpaceOutbox(q: pg.PoolClient, raw: SpaceEvent): Promise<void> {
  const event = SpaceEvent.parse(raw);
  await q.query(
    `INSERT INTO space_outbox (tenant, scope, event_type, payload)
     VALUES ($1, $2, $3, $4::jsonb)`,
    [event.tenant, event.scope, event.event, JSON.stringify(event)],
  );
}

export interface SpaceOutboxRow {
  readonly id: number;
  readonly event: SpaceEvent;
}

export interface SpaceOutboxSink {
  publish(event: SpaceEvent): Promise<void>;
}

/**
 * Polls unpublished rows from `space_outbox` with `FOR UPDATE SKIP LOCKED`, publishes them via `sink`,
 * and marks `published_at = now()`. Safe under multiple concurrent instances.
 */
export class SpaceOutboxRelay {
  private timer: NodeJS.Timeout | undefined;
  private running = false;

  constructor(
    private readonly pool: pg.Pool,
    private readonly tenant: string,
    private readonly sink: SpaceOutboxSink,
    private readonly opts?: { readonly batchSize?: number; readonly pollMs?: number },
  ) {}

  async drainOnce(): Promise<{ published: number; failed: number }> {
    const batchSize = this.opts?.batchSize ?? 50;
    const client = await this.pool.connect();
    let published = 0;
    let failed = 0;
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('mb.tenant', $1, true)", [this.tenant]);
      const res = await client.query<{ id: string | number; payload: unknown }>(
        `SELECT id, payload
         FROM space_outbox
         WHERE tenant = $1 AND published_at IS NULL
         ORDER BY id ASC
         LIMIT $2
         FOR UPDATE SKIP LOCKED`,
        [this.tenant, batchSize],
      );
      for (const row of res.rows) {
        const id = Number(row.id);
        try {
          const event = SpaceEvent.parse(row.payload);
          await this.sink.publish(event);
          await client.query(`UPDATE space_outbox SET published_at = now(), attempts = attempts + 1, last_error = NULL WHERE id = $1`, [id]);
          published += 1;
        } catch (err) {
          const msg = (err instanceof Error ? err.message : String(err)).slice(0, 500);
          await client.query(`UPDATE space_outbox SET attempts = attempts + 1, last_error = $2 WHERE id = $1`, [id, msg]);
          failed += 1;
        }
      }
      await client.query("COMMIT");
      return { published, failed };
    } catch (e) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  start(): void {
    if (this.timer) return;
    const pollMs = this.opts?.pollMs ?? 1500;
    this.timer = setInterval(() => {
      if (this.running) return;
      this.running = true;
      void this.drainOnce()
        .catch(() => undefined)
        .finally(() => {
          this.running = false;
        });
    }, pollMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}

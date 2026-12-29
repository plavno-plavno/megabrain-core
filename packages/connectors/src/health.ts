import type { Pool } from "pg";

// Counts and timings only. No connection, tenant, chat or session identifiers.
export class Health {
  private checked = 0;
  private lastOK = false;
  private failures = 0;
  private pending = 0;
  private oldest = 0;
  private relayPoll = 0;

  constructor(
    readonly locked: boolean,
    private readonly sessions: () => number,
    private readonly relayExpected: boolean,
  ) {}

  polled() {
    this.relayPoll = Date.now();
  }

  async check(pool: Pool, tenant: string) {
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      await db.query("SELECT set_config('mb.tenant',$1,true)", [tenant]);
      const { rows } = await db.query(
        `SELECT count(*) AS pending, extract(epoch FROM now() - min(created_at)) AS oldest
         FROM meridian_connectors.outbox WHERE tenant=$1 AND processed_at IS NULL`,
        [tenant],
      );
      await db.query("COMMIT");
      this.pending = Number(rows[0].pending);
      this.oldest = Math.max(0, Math.floor(Number(rows[0].oldest)));
      this.checked = Date.now();
      this.lastOK = true;
    } catch (e) {
      await db.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      db.release();
    }
  }

  failed() {
    this.lastOK = false;
    this.failures++;
  }

  snapshot() {
    const relay = !this.relayExpected || Date.now() - this.relayPoll < 30000;
    const unavailable = this.sessions();
    const registry = this.lastOK && Date.now() - this.checked < 45000;
    return {
      ready: registry && relay && !unavailable && this.oldest < 300,
      locked: this.locked,
      registry,
      relay,
      unavailable,
      pending: this.pending,
      oldestSeconds: this.oldest,
      failures: this.failures,
    };
  }

  metrics() {
    const s = this.snapshot();
    return (
      [
        "meridian_connectors_ready " + Number(s.ready),
        "meridian_connectors_locked " + Number(s.locked),
        "meridian_connectors_registry_up " + Number(s.registry),
        "meridian_connectors_relay_up " + Number(s.relay),
        "meridian_connectors_sessions_unavailable " + s.unavailable,
        "meridian_connectors_pending " + s.pending,
        "meridian_connectors_oldest_pending_seconds " + s.oldestSeconds,
        "meridian_connectors_reconcile_failures_total " + s.failures,
      ].join("\n") + "\n"
    );
  }
}

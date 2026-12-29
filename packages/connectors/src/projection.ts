import { mediaKinds } from "./media.js";
import { z } from "zod";
import type { Pool } from "pg";
import { trustedBase } from "./bao.js";

const source = z.object({
  id: z.uuid(),
  tenant: z.string(),
  owner: z.string(),
  connection: z.uuid(),
  audience: z.string(),
  telegramUser: z.string().regex(/^\d+$/),
  chat: z.string().regex(/^-?\d+$/),
  mode: z.enum(["bot", "account"]),
  state: z.enum(["pending", "active", "paused", "revoked", "deleted"]),
  externalModels: z.boolean().default(false),
  permit: z.uuid().nullable(),
  until: z.iso.datetime().nullable(),
  since: z.iso.datetime(),
  days: z.number().int(),
  media: mediaKinds,
});
export const snapshot = z.object({
  sources: z.array(source),
  policy: z.object({ bot: z.boolean(), account: z.boolean(), allowAccountSharing: z.boolean().optional() }),
});
export type Snapshot = z.infer<typeof snapshot>;
export type RequestRegistry = (command: object) => Promise<unknown>;
export function registry(base: string, token: string, tenant: string): RequestRegistry {
  const url = trustedBase(base) + "/internal/v1/connectors";
  return async (command) => {
    const res = await fetch(url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ ...command, tenant }),
    });
    if (!res.ok)
      throw new Error(res.status === 404 ? "not_found" : res.status === 403 ? "forbidden" : "registry_unavailable");
    return res.json();
  };
}
export type BotIdentity = { id: string; telegramUser: number };
export class Projection {
  private tail = Promise.resolve();
  constructor(
    readonly pool: Pool,
    readonly tenant: string,
    readonly call: RequestRegistry,
    readonly bot?: BotIdentity,
  ) {}
  refresh() {
    const run = this.tail.then(async () => {
      const current = snapshot.parse(await this.call({ op: "snapshot" }));
      if (current.sources.some((s) => s.tenant !== this.tenant)) throw new Error("foreign_tenant");
      const db = await this.pool.connect();
      try {
        await db.query("BEGIN");
        await db.query("SELECT set_config('mb.tenant',$1,true)", [this.tenant]);
        const session = async (id: string, mode: string, user: string) => {
          await db.query(
            `INSERT INTO meridian_connectors.sessions(tenant,connection_id,mode,telegram_user)
            VALUES($1,$2,$3,$4) ON CONFLICT(tenant,connection_id) DO NOTHING`,
            [this.tenant, id, mode, user],
          );
          const saved = await db.query(
            "SELECT 1 FROM meridian_connectors.sessions WHERE tenant=$1 AND connection_id=$2 AND mode=$3 AND telegram_user=$4",
            [this.tenant, id, mode, user],
          );
          if (!saved.rowCount) throw new Error("session_mismatch");
        };
        if (this.bot && current.policy.bot) await session(this.bot.id, "bot", String(this.bot.telegramUser));
        // In managed deployments the registry is authoritative for this tenant.
        await db.query(
          `UPDATE meridian_connectors.bindings SET state='pending'
          WHERE tenant=$1 AND state IN ('active','paused') AND NOT (binding_id=ANY($2::uuid[]))`,
          [this.tenant, current.sources.map((s) => s.id)],
        );
        for (const s of current.sources.filter((s) => s.state === "deleted" || s.state === "revoked")) {
          if (s.state === "deleted") {
            await db.query("DELETE FROM meridian_connectors.bindings WHERE tenant=$1 AND binding_id=$2", [
              this.tenant,
              s.id,
            ]);
          } else {
            await db.query(
              `UPDATE meridian_connectors.bindings SET state='revoked',generation=generation+1
              WHERE tenant=$1 AND binding_id=$2 AND state<>'revoked'`,
              [this.tenant, s.id],
            );
          }
        }
        for (const s of current.sources) {
          if (s.state === "deleted" || s.state === "revoked") continue;
          if (s.mode === "bot" && (this.bot?.id !== s.connection || String(this.bot.telegramUser) !== s.telegramUser))
            continue;
          await session(s.connection, s.mode, s.telegramUser);
          await db.query(
            `INSERT INTO meridian_connectors.bindings AS b
            (tenant,binding_id,connection_id,chat_id,owner_id,audience,state,permit_id,valid_until,history_from,media)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
            ON CONFLICT(tenant,binding_id) DO UPDATE SET
            media=excluded.media,state=excluded.state,permit_id=excluded.permit_id,valid_until=excluded.valid_until,history_from=excluded.history_from
            WHERE b.state<>'revoked' AND b.owner_id=excluded.owner_id AND b.audience=excluded.audience
              AND b.connection_id=excluded.connection_id AND b.chat_id=excluded.chat_id
              AND (b.media,b.state,b.permit_id,b.valid_until,b.history_from) IS DISTINCT FROM
                  (excluded.media,excluded.state,excluded.permit_id,excluded.valid_until,excluded.history_from)`,
            [s.tenant, s.id, s.connection, s.chat, s.owner, s.audience, s.state, s.permit, s.until, s.since, s.media],
          );
        }
        await db.query(
          `UPDATE meridian_connectors.messages m SET embedding=NULL, terms=NULL, indexed_id=NULL,media_data=NULL,body=CASE WHEN media_kind IS NULL THEN m.body ELSE '' END
          FROM meridian_connectors.bindings b WHERE b.tenant=$1 AND b.state='revoked'
          AND m.tenant=b.tenant AND m.binding_id=b.binding_id AND (m.indexed_id IS NOT NULL OR m.media_data IS NOT NULL)`,
          [this.tenant],
        );
        const { rows } = await db.query(
          `SELECT binding_id,state,last_sync FROM meridian_connectors.bindings
          JOIN meridian_connectors.sessions USING (tenant,connection_id) WHERE tenant=$1`,
          [this.tenant],
        );
        await db.query("COMMIT");
        return {
          ...current,
          sources: current.sources.map((s) => {
            const local = rows.find((r) => r.binding_id === s.id);
            return {
              ...s,
              lost: local?.state === "revoked" && !["revoked", "deleted"].includes(s.state),
              state: local?.state === "revoked" ? ("revoked" as const) : s.state,
              lastSync: local?.last_sync ?? null,
            };
          }),
        };
      } catch (e) {
        await db.query("ROLLBACK");
        throw e;
      } finally {
        db.release();
      }
    });
    this.tail = run.then(
      () => {},
      () => {},
    );
    return run.then(async (result) => {
      // Losing access in Telegram is terminal locally. Propagate that state
      // back to Cortex so a fresh authorization can be registered.
      for (const s of result.sources) {
        if (s.lost) {
          await this.call({
            op: "revoke",
            owner: s.owner,
            id: s.id,
            ...(s.audience.startsWith("shared:") ? { space: s.audience.slice(7) } : {}),
          });
        }
      }
      return result;
    });
  }
}

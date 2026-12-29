import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Store } from "./store.js";
import type { Event } from "./telegram.js";

const url = process.env.MB_CONNECTORS_TEST_DB;
describe.skipIf(!url)("PostgreSQL inbox", () => {
  const pool = new Pool({ connectionString: url });
  const tenant = randomUUID();
  const user = Math.floor(Math.random() * 1e12) + 1;
  const session = { tenant, id: "test", mode: "bot" as const, telegramUser: user };
  const store = new Store(pool, session);
  const event: Event = {
    chat: "-123",
    kind: "text",
    author: "user:45",
    key: "bot:10",
    sent: 200,
    revision: 200,
    text: "a",
  };
  beforeAll(async () => {
    await pool.query(await readFile(new URL("../schema.sql", import.meta.url), "utf8"));
    await pool.query(
      "INSERT INTO meridian_connectors.sessions(tenant,connection_id,mode,telegram_user) VALUES($1,'test','bot',$2)",
      [tenant, user],
    );
    await pool.query(
      `INSERT INTO meridian_connectors.bindings
      (tenant,connection_id,chat_id,owner_id,audience,state,history_from,permit_id,valid_until)
      SELECT $1,'test',-123,'u',s,s,to_timestamp(100),'test',now()+interval '1 hour'
      FROM unnest(ARRAY['active','paused','pending']) AS s`,
      [tenant],
    );
  });
  afterAll(async () => {
    await pool.query("DELETE FROM meridian_connectors.bindings WHERE tenant=$1", [tenant]);
    await pool.query("DELETE FROM meridian_connectors.sessions WHERE tenant=$1", [tenant]);
    await pool.end();
  });
  it("enforces tenant isolation with an unprivileged PostgreSQL role", async () => {
    const role = "mc_test_" + tenant.replaceAll("-", "");
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      await db.query(`CREATE ROLE ${role} NOLOGIN`);
      await db.query(`GRANT USAGE ON SCHEMA meridian_connectors TO ${role}`);
      await db.query(`GRANT SELECT ON ALL TABLES IN SCHEMA meridian_connectors TO ${role}`);
      await db.query(`SET LOCAL ROLE ${role}`);
      const count = async () => (await db.query("SELECT * FROM meridian_connectors.bindings")).rowCount;
      await db.query("SELECT set_config('mb.tenant',$1,true)", [randomUUID()]);
      expect(await count()).toBe(0);
      await db.query("SELECT set_config('mb.tenant',$1,true)", [tenant]);
      expect(await count()).toBe(3);
    } finally {
      await db.query("ROLLBACK");
      db.release();
    }
  });
  it("checks identity, history and policy, commits progress exactly with data and outbox", async () => {
    expect(await store.selections()).toEqual([{ chat: "-123", since: 100 }]);
    await expect(new Store(pool, { ...session, tenant: randomUUID() }).commit([event])).rejects.toThrow(
      "unknown_session",
    );
    await expect(store.commit([event, { ...event, chat: "invalid" }], 6)).rejects.toThrow();
    expect(await store.offset()).toBe(0);
    const messages = async () =>
      (await pool.query("SELECT body FROM meridian_connectors.messages WHERE tenant=$1", [tenant])).rows;
    expect(await messages()).toEqual([]);
    await store.commit([event, event, { ...event, chat: "3" }, { ...event, key: "older", sent: 99 }], 7);
    await store.commit([{ ...event, revision: 201, text: "b" }, event], 8);
    expect(await new Store(pool, session).offset()).toBe(8);
    expect(await messages()).toEqual([{ body: "b" }]);
    const outbox = await pool.query("SELECT * FROM meridian_connectors.outbox WHERE tenant=$1", [tenant]);
    expect(outbox.rows).toHaveLength(2);
    expect(outbox.rows[0]).not.toHaveProperty("body");
    await store.commit([{ kind: "delete", chat: event.chat, key: event.key }, event]);
    expect((await messages()).every((m) => m.body === null)).toBe(true);
    await pool.query("UPDATE meridian_connectors.bindings SET valid_until=now() WHERE tenant=$1", [tenant]);
    await store.commit([{ ...event, key: "expired" }]);
    expect((await messages()).every((m) => m.body === null)).toBe(true);
    await store.commit([{ kind: "lost", chat: event.chat }]);
    const revoked = await pool.query("SELECT state FROM meridian_connectors.bindings WHERE tenant=$1", [tenant]);
    expect(revoked.rows.every((r) => r.state === "revoked")).toBe(true);
  });
});

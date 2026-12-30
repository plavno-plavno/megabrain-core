import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { expect, it } from "vitest";
import { publishTaskBatch } from "./task-outbox.js";

// Opt-in. Requires the connectors stand with infra/stand/task-events installed.
it.runIf(process.env.MB_TEST_TASK_OUTBOX === "1")("PostgreSQL: откат ERP и повтор с исходным eventId после потери ответа", async () => {
  const tenant = "probe_" + randomUUID();
  const db = new Pool({
    host: "127.0.0.1",
    port: Number(process.env.DEMO_DB_PORT ?? 15433),
    user: "erp_owner",
    password: process.env.DEMO_DB_PASSWORD,
    database: "erp",
    max: 2,
  });
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query("INSERT INTO erp.products (sku,name,price) VALUES ($1,'test',1)", [tenant]);
    await client.query("INSERT INTO erp.stock VALUES ($1,'MSK',3)", [tenant]);
    await client.query("UPDATE erp.stock SET qty=qty WHERE sku=$1", [tenant]);
    const check = "SELECT source FROM mb_tasks.outbox WHERE object_key=$1";
    expect((await client.query(check, [tenant])).rows).toEqual([{ source: "warehouse" }]);
    expect((await db.query(check, [tenant])).rows).toEqual([]);
    await client.query("ROLLBACK");
    expect((await client.query(check, [tenant])).rows).toEqual([]);

    await db.query("INSERT INTO mb_tasks.outbox(tenant,source,object_key) VALUES ($1,'orders',$1),($2,'orders',$1)", [
      tenant,
      tenant + "b",
    ]);
    let first: string | undefined;
    await expect(
      publishTaskBatch(db, tenant, async ([msg]) => {
        first = msg!.value;
        throw Error("lost ack");
      }),
    ).rejects.toThrow("lost ack");
    expect(
      await publishTaskBatch(db, tenant, async (messages) => {
        expect(messages).toHaveLength(1);
        expect(messages[0]!.value).toBe(first);
      }),
    ).toBe(1);
    expect((await db.query(check, [tenant])).rowCount).toBe(1);
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
    await db.query("DELETE FROM mb_tasks.outbox WHERE tenant IN ($1,$2) AND object_key=$1", [tenant, tenant + "b"]);
    await db.end();
  }
});

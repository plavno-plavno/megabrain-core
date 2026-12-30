import type { Pool } from "pg";
import { TaskEvent } from "@megabrain/contracts";

export function taskTopic(tenant: string) {
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(tenant)) throw new Error("Invalid tenant for task outbox");
  return "mb.in." + tenant + ".tasks";
}

type Message = { topic: string; key: string; value: string };

// DELETE holds row locks until the broker acknowledges the batch. A failed send or a
// lost SQL connection rolls it back. After a lost ack retries keep the same eventId.
export async function publishTaskBatch(db: Pool, tenant: string, send: (messages: Message[]) => Promise<unknown>) {
  const topic = taskTopic(tenant);
  const client = await db.connect();
  let discard = false;
  try {
    await client.query("BEGIN");
    const result = await client.query(
      `DELETE FROM mb_tasks.outbox
       WHERE tenant=$1 AND seq IN (SELECT seq FROM mb_tasks.outbox WHERE tenant=$1 ORDER BY seq LIMIT 64)
       RETURNING event_id AS "eventId", source AS name, object_key AS object`,
      [tenant],
    );
    const messages = result.rows.map((row) => {
      const event = TaskEvent.parse(row);
      return { topic, key: JSON.stringify([event.name, event.object]), value: JSON.stringify(event) };
    });
    if (messages.length) await send(messages);
    await client.query("COMMIT");
    return messages.length;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}

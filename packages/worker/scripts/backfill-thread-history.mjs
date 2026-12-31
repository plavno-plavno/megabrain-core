// Run with the worker's database role. No message text or tenant identifiers in output.
import { isDeepStrictEqual } from "node:util";
import { Client, Connection } from "@temporalio/client";
import { PostgresThreadStateStore } from "@megabrain/space";
import { RedisStreamPort } from "@megabrain/stream";
import { spaceThreadWorkflowId, threadSnapshotQuery } from "@megabrain/workflows";

const tenant = process.env.MB_TENANT;
if (!tenant || !process.env.MB_SPACE_DB || !process.env.MB_REDIS_URL || !process.env.MB_TEMPORAL_NAMESPACE)
  throw Error("Set MB_TENANT, MB_SPACE_DB, MB_REDIS_URL and MB_TEMPORAL_NAMESPACE");
const checkOnly = process.argv.includes("--check");
const db = new PostgresThreadStateStore(process.env.MB_SPACE_DB);
const redis = new RedisStreamPort({ redis: process.env.MB_REDIS_URL });
const connection = await Connection.connect({ address: process.env.MB_TEMPORAL_ADDRESS ?? "127.0.0.1:7233" });
const client = new Client({ connection, namespace: process.env.MB_TEMPORAL_NAMESPACE });
const stats = { threads: 0, skipped: 0, pages: 0, messages: 0, mismatched: 0 };
const times = [];
try {
  const q = await db.pool.connect();
  let rows;
  try {
    await q.query("BEGIN READ ONLY");
    await q.query("SELECT set_config('mb.tenant',$1,true)", [tenant]);
    ({ rows } = await q.query(`SELECT space_id,thread_id FROM thread_index
      WHERE tenant=$1 AND NOT archived AND latest_seq>0 ORDER BY latest_msg_at DESC LIMIT 100`, [tenant]));
  } finally {
    await q.query("ROLLBACK");
    q.release();
  }
  for (const { space_id: spaceId, thread_id: threadId } of rows) {
    const stream = spaceThreadWorkflowId(tenant, spaceId, threadId);
    const cursor = await redis.lastCursor(stream);
    if (!cursor) { stats.skipped++; continue; }
    const key = { tenant, spaceId, threadId, cursor };
    const handle = client.workflow.getHandle(stream);
    let beforeSeq;
    for (let i = 0; i < 200; i++) {
      const window = { limit: 50, beforeSeq };
      const snap = await connection.withDeadline(Date.now() + 20000, () => handle.query(threadSnapshotQuery, window));
      if (!snap.ready || snap.archived || snap.spaceId !== spaceId || snap.threadId !== threadId || snap.activeRuns.length ||
          !snap.messages.length || cursor !== await redis.lastCursor(stream)) { stats.skipped++; break; }
      if (!checkOnly) await db.saveHistory(key, snap.messageCount, snap.messages);
      const start = performance.now();
      const page = await db.readHistory(key, window);
      times.push(performance.now() - start);
      if (!page || !isDeepStrictEqual(page.messages, snap.messages) || page.messageCount !== snap.messageCount) {
        stats.mismatched++;
        break;
      }
      if (i === 0) stats.threads++;
      stats.pages++;
      stats.messages += page.messages.length;
      if (!snap.hasOlder) break;
      const next = page.messages[0].seq;
      if (!next || next >= beforeSeq) throw Error("Invalid history cursor");
      beforeSeq = next;
    }
  }
  console.log(JSON.stringify({ ...stats, sqlMs: times.map((t) => +t.toFixed(2)) }));
  if (stats.mismatched) process.exitCode = 1;
} finally {
  await Promise.all([db.close(), redis.close(), connection.close()]);
}

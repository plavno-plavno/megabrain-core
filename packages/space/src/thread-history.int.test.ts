import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { expect, it } from "vitest";
import { PostgresThreadStateStore } from "./thread-state.js";

it("only serves complete, scoped, current rows and removes them on archive", async () => {
  const admin = new pg.Client({ connectionString: process.env.MB_SPACE_ADMIN_DB ?? "postgres://temporal:temporal@127.0.0.1:15432/megabrain" });
  await admin.connect();
  const store = new PostgresThreadStateStore(process.env.MB_SPACE_DB ?? "postgres://megabrain_space:megabrain_space@127.0.0.1:15432/megabrain");
  const key = { tenant: randomUUID(), spaceId: "spc_a", threadId: "thr_a", cursor: "100-0" };
  const rows = Array.from({ length: 105 }, (_, i) => ({
    seq: i + 1, id: "m" + i, text: "original " + i, role: "user" as const, addressedAgentIds: ["a"],
    versions: ["private"],
  }));
  try {
    for (const name of ["003_thread_state", "009_thread_history"]) {
      await admin.query(await readFile(new URL("./migrations/core/" + name + ".sql", import.meta.url), "utf8"));
    }
    await store.upsertThread({ ...key, title: "Demo", latestSeq: 105, updatedAt: new Date().toISOString() });
    await store.saveHistory(key, 105, rows.slice(56));
    expect(await store.readHistory(key, { limit: 50 })).toBeUndefined();
    await store.saveHistory(key, 105, rows.slice(55));
    await store.saveHistory(key, 105, rows.slice(5,55));
    const last = await store.readHistory(key, { limit: 50 });
    expect(last?.messages).toHaveLength(50);
    expect(last?.messages[0]).toEqual({ id: "m55", role: "user", text: "original 55", seq: 56, addressedAgentIds: ["a"] });
    expect((await store.readHistory(key, { limit: 50, beforeSeq: 56 }))?.messages.at(-1)?.seq).toBe(55);
    for (const other of [{ tenant: "elsewhere" }, { spaceId: "spc_b" }, { threadId: "thr_b" }, { cursor: "100-1" }]) {
      expect(await store.readHistory({ ...key, ...other }, { limit: 50 })).toBeUndefined();
    }
    const newer = { ...key, cursor: "101-0" };
    await store.saveHistory(newer, 105, [{ ...rows[104]!, text: "changed", revision: 2 }]);
    await store.saveHistory(key, 105, rows.slice(55));
    expect(await store.readHistory(key, { limit: 50 })).toBeUndefined();
    expect((await store.readHistory(newer, { limit: 1 }))?.messages[0]?.text).toBe("changed");
    // Bypass application predicates to exercise RLS with the normal service role.
    const q = await store.pool.connect();
    try {
      await q.query("BEGIN");
      await q.query("SELECT set_config('mb.tenant',$1,true),set_config('mb.space','spc_b',true)", [key.tenant]);
      expect((await q.query("SELECT 1 FROM thread_history WHERE tenant=$1", [key.tenant])).rowCount).toBe(0);
    } finally {
      await q.query("ROLLBACK");
      q.release();
    }
    await store.archiveThread(key);
    await store.saveHistory(newer, 105, rows.slice(55));
    expect((await admin.query("SELECT 1 FROM thread_history WHERE tenant=$1", [key.tenant])).rowCount).toBe(0);
  } finally {
    await admin.query("DELETE FROM thread_index WHERE tenant=$1", [key.tenant]);
    await admin.end();
    await store.close();
  }
});

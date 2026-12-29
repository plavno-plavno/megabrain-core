import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { expect, it, vi } from "vitest";

const database = process.env.MB_CONNECTORS_TEST_DB;
it.skipIf(!database)("runs both sources without Electron and recovers from a process restart", async () => {
  const pool = new Pool({ connectionString: database });
  const root = await mkdtemp(join(tmpdir(), "meridian-connectors-"));
  const tenant = randomUUID();
  const file = join(root, "sessions.json");
  const bot = Math.floor(Math.random() * 1e12) + 10;
  const account = bot + 1;
  try {
    await pool.query(await readFile(new URL("../schema.sql", import.meta.url), "utf8"));
    await pool.query(
      `INSERT INTO meridian_connectors.sessions(tenant,connection_id,mode,telegram_user)
      VALUES ($1,'a','account',$2), ($1,'b','bot',$3)`,
      [tenant, account, bot],
    );
    await pool.query(
      `INSERT INTO meridian_connectors.bindings
      (tenant,connection_id,chat_id,owner_id,audience,state,history_from,permit_id,valid_until)
      SELECT tenant,connection_id,-1000000000007,'u','personal:u','active',to_timestamp(100),'test',now()+interval '1 hour'
      FROM meridian_connectors.sessions WHERE tenant=$1`,
      [tenant],
    );
    await writeFile(
      file,
      JSON.stringify([
        {
          id: "a",
          mode: "account",
          tenant,
          telegramUser: account,
          apiId: 1,
          apiHash: "test",
          encryptionKey: Buffer.alloc(32, 1).toString("base64"),
        },
        { id: "b", mode: "bot", tenant, telegramUser: bot, token: bot + ":test" },
      ]),
    );
    for (let restart = 0; restart < 2; restart++) {
      const child = spawn(process.execPath, ["--import", "./test/providers.mjs", "./dist/main.js"], {
        cwd: fileURLToPath(new URL("../", import.meta.url)),
        stdio: ["ignore", "ignore", "pipe"],
        env: {
          MB_CONNECTORS_DB: database,
          MB_CONNECTORS_ROOT: root,
          MB_CONNECTORS_CONFIG: file,
          TEST_RESTART: String(restart),
          TEST_BOT_ID: String(bot),
          TEST_ACCOUNT_ID: String(account),
        },
      });
      const exited = once(child, "exit");
      let errors = "";
      child.stderr.on("data", (chunk) => {
        errors += String(chunk);
      });
      try {
        await vi.waitFor(
          async () => {
            const { rows } = await pool.query(
              `SELECT mode,next_offset,last_sync FROM meridian_connectors.sessions
            WHERE tenant=$1 ORDER BY mode`,
              [tenant],
            );
            expect(rows[0].last_sync).toBeTruthy();
            expect(rows[1].last_sync).toBeTruthy();
            expect(rows[1].next_offset).toBe(String(42 + restart));
            const outbox = await pool.query(
              "SELECT message_key FROM meridian_connectors.outbox WHERE tenant=$1 ORDER BY id",
              [tenant],
            );
            expect(outbox.rows.map((r) => r.message_key)).toEqual(
              restart ? ["server:11", "server:11", "server:12"] : ["server:11", "server:11"],
            );
          },
          { timeout: 5000 },
        );
      } finally {
        child.kill("SIGTERM");
        const deadline = setTimeout(() => child.kill("SIGKILL"), 3000);
        const [code] = await exited;
        clearTimeout(deadline);
        expect(errors).toBe("");
        expect(code).toBe(0);
      }
      await pool.query("UPDATE meridian_connectors.sessions SET last_sync=NULL WHERE tenant=$1", [tenant]);
    }
  } finally {
    await pool.query("DELETE FROM meridian_connectors.bindings WHERE tenant=$1", [tenant]);
    await pool.query("DELETE FROM meridian_connectors.sessions WHERE tenant=$1", [tenant]);
    await pool.end();
    await rm(root, { recursive: true, force: true });
  }
});

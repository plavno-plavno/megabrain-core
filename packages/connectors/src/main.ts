import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { Pool } from "pg";
import { manage } from "./http.js";
import { config, supervise } from "./service.js";

async function main() {
  const { MB_CONNECTORS_DB: database, MB_CONNECTORS_CONFIG: file, MB_CONNECTORS_ROOT: root } = process.env;
  const managed = process.env.MB_CONNECTORS_PORT !== undefined;
  if (!database || managed === Boolean(file) || !root || !isAbsolute(root) || process.env.DEBUG)
    throw new Error("invalid_config");
  process.umask(0o077);
  const sessions = file ? config.parse(JSON.parse(await readFile(file, "utf8"))) : [];
  const stop = new AbortController();
  process.once("SIGTERM", () => stop.abort());
  process.once("SIGINT", () => stop.abort());
  const pool = new Pool({
    connectionString: database,
    max: managed ? 64 : sessions.length + 5,
    connectionTimeoutMillis: 5000,
  });
  pool.on("error", () => console.error("meridian-connectors: database unavailable"));
  try {
    if (managed) return await manage(pool, root, stop.signal);
    await Promise.all(sessions.map((s) => supervise(pool, s, root, stop.signal)));
  } finally {
    await pool.end();
  }
}

main().catch(() => {
  console.error("meridian-connectors: startup failed");
  process.exitCode = 1;
});

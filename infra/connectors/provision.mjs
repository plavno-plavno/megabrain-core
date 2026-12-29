// Dedicated to the loopback stand. Never import credentials from a Telegram account.
import process from "node:process";
import { randomBytes } from "node:crypto";
import { readFile, mkdir, writeFile, rename } from "node:fs/promises";
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { resolve, join } from "node:path";
import { parseEnv, promisify } from "node:util";
import { fileURLToPath } from "node:url";
const { fetch, console, AbortSignal } = globalThis;
const core = fileURLToPath(new globalThis.URL("../../", import.meta.url));
const { Client } = createRequire(core + "packages/connectors/package.json")("pg");
const secret = () => randomBytes(32).toString("hex");
const run = promisify(execFile);
const state = resolve(process.argv[2]);
const cortex = resolve(core, "../megabrain-cortex");
const database = "meridian_connectors";
const role = "meridian_connectors";
process.umask(0o077);
const config = async (file) => parseEnv(await readFile(file, "utf8"));
const save = async (file, body) => {
  const name = join(state, file);
  await writeFile(name + ".new", body, { mode: 0o600 });
  await rename(name + ".new", name);
};
async function main() {
  const {
    MB_TENANT: tenant,
    POSTGRES_PASSWORD: password,
    POSTGRES_PORT: port,
    OPENBAO_PORT: bao,
    OPENBAO_ROOT_TOKEN: root,
  } = await config(process.env.MB_STAND_ENV || join(core, "infra/stand/.env"));
  const api = await config(join(cortex, ".env"));
  if (
    !root ||
    !password ||
    tenant !== api.CORTEX_TENANT ||
    !/^[-\w]+$/.test(tenant) ||
    ![port, bao, api.APP_PORT].every((x) => /^\d{1,5}$/.test(x)) ||
    api.DATABASE_PORT !== port
  )
    throw new Error("stand mismatch");
  const path = "meridian-connectors/" + tenant;
  const vault = async (url, body, token = root, optional = false) => {
    const r = await fetch("http://127.0.0.1:" + bao + "/v1/" + url, {
      method: body ? "POST" : "GET",
      headers: { "X-Vault-Token": token, "content-type": "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(8000),
      body: body ? JSON.stringify(body) : undefined,
    });
    if (optional && r.status === 404) return null;
    if (!r.ok) throw new Error("OpenBao " + r.status);
    return r.status === 204 ? null : r.json();
  };
  const admin = { host: "127.0.0.1", port: Number(port), user: "temporal", password, connectionTimeoutMillis: 5000 };
  const db = new Client({ ...admin, database: "postgres" });
  const kv = await vault("secret/data/" + path + "/runtime", null, root, true);
  const stored = kv?.data?.data;
  let runtime = stored;
  const name = "meridian-connectors-stand";
  await db.connect();
  try {
    const existing = await db.query(
      "SELECT rolname,rolsuper,rolbypassrls,rolcreatedb,rolcreaterole FROM pg_roles WHERE rolname=$1",
      [role],
    );
    const r = existing.rows[0];
    if (r && (r.rolsuper || r.rolbypassrls || r.rolcreatedb || r.rolcreaterole)) throw new Error("unsafe role");
    const exists = (await db.query("SELECT 1 FROM pg_database WHERE datname=$1", [database])).rowCount;
    if (!stored) {
      const marker = await readFile(join(state, "owner"), "utf8").catch(() => "");
      if (marker !== path && (exists || r)) throw new Error("pre-existing resources");
      await mkdir(state, { recursive: true, mode: 0o700 });
      await save("owner", path);
      const dbPass = secret();
      await db.query(
        `${r ? "ALTER" : "CREATE"} ROLE meridian_connectors LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${dbPass}'`,
      );
      if (!exists) await db.query("CREATE DATABASE meridian_connectors");
      await db.query("REVOKE ALL ON DATABASE meridian_connectors FROM PUBLIC");
      await db.query("GRANT CONNECT ON DATABASE meridian_connectors TO meridian_connectors");
      const { stdout } = await run("npm", ["run", "-s", "account", "--", "create", name, "internal:connectors"], {
        cwd: cortex,
      });
      const cortexToken = stdout.trim().split("\n").at(-1);
      if (!cortexToken || cortexToken.length < 36) throw new Error("Cortex provisioning");
      const prior = await config(join(state, "core.env")).catch(() => ({}));
      runtime = {
        MB_CONNECTORS_DB: "postgres://" + role + ":" + dbPass + "@127.0.0.1:" + port + "/" + database,
        MB_CONNECTORS_CORTEX_TOKEN: cortexToken,
        MB_CONNECTORS_TOKEN: prior.MB_CONNECTORS_TOKEN ?? secret(),
        MB_CONNECTORS_INDEX_TOKEN: prior.MB_CONNECTORS_INDEX_TOKEN ?? secret(),
      };
      await vault("secret/data/" + path + "/runtime", { options: { cas: 0 }, data: runtime });
    } else if (!r || !exists) throw new Error("incomplete database");
  } finally {
    await db.end();
  }
  const schema = new Client({ ...admin, database });
  await schema.connect();
  try {
    await schema.query(await readFile(join(core, "packages/connectors/schema.sql"), "utf8"));
    await schema.query(
      "GRANT USAGE ON SCHEMA meridian_connectors TO meridian_connectors; GRANT SELECT,INSERT,UPDATE ON ALL TABLES IN SCHEMA meridian_connectors TO meridian_connectors; GRANT DELETE ON meridian_connectors.bindings TO meridian_connectors",
    );
  } finally {
    await schema.end();
  }
  await mkdir(join(state, "sessions"), { recursive: true, mode: 0o700 });
  await mkdir(join(state, "auth"), { recursive: true, mode: 0o700 });
  await vault("sys/policies/acl/" + name, {
    policy: `
    path "secret/data/${path}/runtime" { capabilities = ["read"] }
    path "auth/token/renew-self" { capabilities = ["update"] }
    path "auth/token/lookup-self" { capabilities = ["read"] }`,
  });
  const tokenFile = join(state, "auth/token");
  const old = await readFile(tokenFile, "utf8").catch(() => "");
  let valid = false;
  if (old && stored) {
    try {
      await vault("secret/data/" + path + "/runtime", null, old);
      await vault("auth/token/renew-self", {}, old);
      valid = true;
    } catch {
      /* An expired service token must be replaced. */
    }
  }
  if (!valid) {
    const response = await vault("auth/token/create-orphan", {
      policies: [name],
      period: "24h",
      no_default_policy: true,
    });
    await save("auth/token", response.auth.client_token);
  }
  if (![runtime.MB_CONNECTORS_TOKEN, runtime.MB_CONNECTORS_INDEX_TOKEN].every((t) => /^[a-f0-9]{64}$/.test(t)))
    throw new Error("unexpected runtime");
  const listen = 18541;
  await save(
    "core.env",
    `MB_CONNECTORS_PORT=${listen}
MB_CONNECTORS_TOKEN=${runtime.MB_CONNECTORS_TOKEN}
MB_CONNECTORS_INDEX_TOKEN=${runtime.MB_CONNECTORS_INDEX_TOKEN}
`,
  );
  await save(
    "compose.env",
    `CONNECTORS_STATE=${state}
MB_TENANT=${tenant}
MB_CONNECTORS_PORT=${listen}
APP_PORT=${api.APP_PORT}
OPENBAO_PORT=${bao}
STAND_UID=${process.getuid()}
STAND_GID=${process.getgid()}
`,
  );
  console.log("Connector database and scoped OpenBao access ready. Telegram is locked.");
}
main().catch((error) => {
  console.error(
    "Provisioning failed",
    error.code ?? error.name,
    error.stack?.split("\n").find((line) => line.trim().startsWith("at ") && line.includes("/provision.mjs")) ?? "",
  );
  process.exitCode = 1;
});

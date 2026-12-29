import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { URL, fileURLToPath } from "node:url";
import assert from "node:assert/strict";
export const stand = fileURLToPath(new URL("../../../../infra/stand/", import.meta.url));
export const cortex = fileURLToPath(new URL("../../../../../megabrain-cortex/", import.meta.url));
const cfg = parseEnv(readFileSync(cortex + ".env", "utf8"));
assert.equal(cfg.CORTEX_TENANT, "acme");
assert.equal(cfg.APP_PORT, "3100");
export function sql(statement, db = "cortex") {
  const demo = db === "erp";
  return execFileSync(
    "docker",
    [
      "exec",
      "-i",
      demo ? "megabrain-stand-demo-db-1" : "megabrain-stand-postgres-1",
      "psql",
      "-XqAt",
      "-v",
      "ON_ERROR_STOP=1",
      "-U",
      demo ? "erp_owner" : "temporal",
      "-d",
      db,
    ],
    { encoding: "utf8", input: statement },
  ).trim();
}
export const quote = (v) => "'" + String(v).replaceAll("'", "''") + "'";
export const query = (q, db) => JSON.parse(sql("SELECT coalesce(json_agg(x),'[]') FROM (" + q + ") x", db));
export async function http(base, path, method = "GET", body, token) {
  const r = await globalThis.fetch(base + path, {
    method,
    redirect: "error",
    signal: globalThis.AbortSignal.timeout(30000),
    headers: { ...(token ? { authorization: "Bearer " + token } : {}), ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  if (!r.ok) throw Error(method + " " + path + " " + r.status + " " + (path.includes("login") ? "" : text.slice(0, 950)));
  return text ? JSON.parse(text) : null;
}
export const host = "http://127.0.0.1:3100";
export async function withOperator(fn) {
  const { token, user } = await http(host, "/api/v1/auth/email/login", "POST", {
    email: cfg.CORTEX_OPERATOR_EMAIL,
    password: cfg.CORTEX_OPERATOR_PASSWORD,
  });
  const api = (path, method, body) => http(host + "/api/v1", path, method, body, token);
  try {
    return await fn(api, user.id);
  } finally {
    await api("/auth/logout", "POST");
  }
}
export const spaceBase = "http://127.0.0.1:18480/v1";
export const provision = (room) =>
  http(
    spaceBase,
    "/spaces",
    "POST",
    { tenant: "acme", kind: "shared", spaceId: "shared:" + room.id, quotaBytes: Number(room.quota_bytes) },
    cfg.CORTEX_SPACE_TOKEN,
  );
export const rooms = () =>
  Object.fromEntries(
    query("SELECT id,slug,owner_id,quota_bytes FROM space WHERE tenant='acme' AND status='active' AND slug like 'tervia-%'").map((s) => [
      s.slug.slice(7),
      s,
    ]),
  );
export const profiles = () =>
  Object.fromEntries(
    query(`SELECT id,split_part(email,'@',1) as k FROM "user" WHERE email like '%@tervia.example'`).map((x) => [x.k, "user:" + x.id]),
  );

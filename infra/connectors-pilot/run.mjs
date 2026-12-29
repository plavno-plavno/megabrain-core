import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { connectorsRoute } from "../../packages/gateway/dist/connectors.js";
import { mergeExternalChat } from "../../packages/space/dist/external-chat.js";
import { startRegistry } from "./registry.mjs";
import { prepareDatabase, prepareVault, secret, withPipeline } from "./services.mjs";

const { URL, process, console, setTimeout, clearTimeout, fetch, AbortSignal } = globalThis;
const cleanup = [];
const defer = (fn) => cleanup.push(fn);
const tenant = randomUUID();
const [run, db, bao, broker, rootToken] = readFileSync(0, "utf8").trim().split("\n");
const stages = [];
let stage = "initialization";
let child,
  interrupted = false;
for (const sig of ["SIGINT", "SIGTERM"])
  process.once(sig, () => {
    interrupted = true;
    child?.kill("SIGTERM");
  });
function step(name) {
  stage = name;
  console.log("• " + stage);
  stages.push({ name, at: new Date().toISOString() });
}
async function waitFor(probe, ms = 25000) {
  const end = Date.now() + ms;
  while (Date.now() < end && !interrupted) {
    if (child?.exitCode != null || child?.signalCode) throw new Error("Connector exited unexpectedly");
    const value = await probe();
    if (value) return value;
    await sleep(100);
  }
  throw new Error("Timeout or cancellation");
}
async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}
async function stop(signal = "SIGTERM") {
  if (!child) return;
  const current = child;
  child = undefined;
  if (current.exitCode !== null || current.signalCode) return;
  const exit = once(current, "exit");
  current.kill(signal);
  const timer = setTimeout(() => current.kill("SIGKILL"), 6000);
  const [code, ended] = await exit.finally(() => clearTimeout(timer));
  if (signal === "SIGTERM") assert.equal(code, 0);
  else assert.equal(ended, signal);
}
async function exercise() {
  assert.match(run, /^meridian-pilot-[a-f0-9-]{36}$/);
  assert.equal(new URL(db).hostname, "127.0.0.1");
  assert.match(bao, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.match(broker, /^127\.0\.0\.1:\d+$/);
  step("PostgreSQL, restricted role and OpenBao KV");
  const { connection, pool } = await prepareDatabase(db, defer);
  const vault = await prepareVault(bao, tenant, rootToken);
  const root = await mkdtemp(join(tmpdir(), "meridian-pilot-"));
  defer(() => rm(root, { recursive: true, force: true }));
  const fixture = { messages: [], expectedOffset: 0 };
  async function publish() {
    await writeFile(join(root, "next"), JSON.stringify(fixture), { mode: 0o600 });
    await rename(join(root, "next"), join(root, "fixture.json"));
  }
  await publish();
  step("Cortex registry and Gateway");
  const serviceKey = secret(),
    indexKey = secret(),
    cortexKey = secret(),
    userKey = secret();
  const { registry, url, audit } = await startRegistry(db, tenant, cortexKey, defer);
  const reserve = createServer();
  const port = await listen(reserve);
  await new Promise((resolve) => reserve.close(resolve));
  const gateway = createServer(
    connectorsRoute(
      {
        verifier: { verifySession: async (key) => (key === userKey ? { tenant, sub: "user:7", sid: "pilot" } : null) },
        spaceAccess: { getMember: async (_tenant, space) => (space === "pilot" ? { role: "editor" } : null) },
      },
      port,
      serviceKey,
    ),
  );
  const gatewayPort = await listen(gateway);
  defer(() => new Promise((resolve) => gateway.close(resolve)));
  const call = async (op, fields = {}, expected = 200) => {
    const response = await fetch("http://127.0.0.1:" + gatewayPort + "/v1/connectors", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(7000),
      headers: { authorization: "Bearer " + userKey, "content-type": "application/json" },
      body: JSON.stringify({ space: "pilot", command: { op, ...fields } }),
    });
    const body = await response.json();
    if (response.status !== expected)
      throw new Error("Gateway " + op + " status " + response.status + " expected " + expected);
    return body;
  };
  process.env.MB_CONNECTORS_PORT = String(port);
  process.env.MB_CONNECTORS_INDEX_TOKEN = indexKey;
  const env = {
    MB_CONNECTORS_PORT: String(port),
    MB_CONNECTORS_INDEX_TOKEN: indexKey,
    MB_CONNECTORS_TOKEN: serviceKey,
    MB_TENANT: tenant,
    MB_CONNECTORS_ROOT: root,
    MB_CONNECTORS_DB: connection,
    MB_CONNECTORS_BOT: "1",
    MB_CONNECTORS_CORTEX_URL: url,
    MB_CONNECTORS_CORTEX_TOKEN: cortexKey,
    MB_VAULT_ADDR: bao,
    MB_VAULT_TOKEN: vault.token,
    MB_CONNECTORS_LOCAL_MODELS: "1",
  };
  async function start() {
    child = spawn(
      process.execPath,
      ["--import", "./infra/connectors-pilot/telegram.mjs", "packages/connectors/dist/main.js"],
      { env, stdio: ["ignore", "ignore", "inherit"] },
    );
    await waitFor(async () => {
      try {
        return await call("list");
      } catch {
        return false;
      }
    }, 8000);
  }
  defer(() => stop());
  await start();
  const policy = await registry.settings();
  assert.equal(policy.account || policy.bot || policy.externalModels, false);
  await call("begin", { mode: "account" }, 403);
  await call("begin", { mode: "bot" }, 403);
  await registry.configure("user:1", {
    ...policy,
    account: true,
    allowAccountSharing: true,
    bot: true,
    historyDays: 3,
  });
  step("Synthetic QR, second factor and chat selection");
  const login = await call("begin", { mode: "account" });
  const status = async (id, expected) =>
    waitFor(async () => {
      const state = await call("status", { id });
      return state.stage === expected && state;
    }, 8000);
  await status(login.id, "qr");
  fixture.scanned = true;
  await publish();
  await status(login.id, "password");
  await call("password", { id: login.id, password: "synthetic" });
  await status(login.id, "ready");
  const { chats } = await call("chats", { id: login.id });
  const chat = chats[0].id;
  await call("select", { id: login.id, chats: [chat], days: 30, media: [] });
  assert.equal(await vault.keyStatus(login.id), 200);
  step("One-time group link and administrator confirmation");
  const bot = await call("begin", { mode: "bot" });
  fixture.code = new URL(bot.link).searchParams.get("startgroup");
  await publish();
  assert.equal((await status(bot.id, "confirm")).chat, chat);
  await call("confirm", { id: bot.id, chat, media: [] });
  await call("confirm", { id: bot.id, chat, media: [] }, 404);
  const sources = (await call("list")).sources;
  assert.equal(sources.length, 2);
  assert.equal(sources.find((s) => s.mode === "account").days, 3);
  assert.ok(sources.every((s) => s.state === "pending"));
  const count = async () =>
    Number((await pool.query("SELECT count(*) AS n FROM meridian_connectors.messages")).rows[0].n);
  assert.equal(await count(), 0);
  step("Scoped approval and denial of external models");
  for (const source of sources) {
    const grant = {
      audience: "shared:pilot",
      chat: String(chat),
      media: [],
      until: new Date(Date.now() + 300000).toISOString(),
      purpose: "telegram-context",
      provider: "fixture-only",
      participants: "fixture-only",
      externalModels: false,
    };
    await assert.rejects(registry.review("user:1", source.id, { ...grant, externalModels: true }), { status: 403 });
    await registry.review("user:1", source.id, grant);
  }
  const search = async (query, scope = "shared:pilot") => {
    const result = await mergeExternalChat(
      { hits: [], degraded: false, containsSharedContext: false },
      { op: "search", tenant, scope, query, limit: 8 },
      8,
    );
    assert.equal(result.degraded, false);
    return result.hits;
  };
  const indexed = async (n) =>
    waitFor(async () => {
      const { rows } = await pool.query(
        "SELECT count(*) AS n FROM meridian_connectors.messages WHERE indexed_id IS NOT NULL",
      );
      return Number(rows[0].n) === n;
    });
  step("Redpanda and Temporal indexing without Electron");
  await withPipeline(tenant, broker, async () => {
    const date = Math.ceil(Date.now() / 1000);
    fixture.messages.push({ id: 11, date, text: "syntheticbefore" });
    await publish();
    await indexed(2);
    assert.equal((await search("syntheticbefore")).length, 1);
    assert.equal((await search("syntheticbefore", "shared:other")).length, 0);
    step("Crash, missed update and replay from the two providers");
    await stop("SIGKILL");
    fixture.expectedOffset = 12;
    fixture.messages.push({ id: 12, date: date + 1, text: "syntheticafter", historyOnly: true });
    await publish();
    await start();
    await indexed(4);
    assert.equal(await count(), 4);
    const copies = await pool.query(
      "SELECT binding_id, array_agg(message_key ORDER BY message_key) AS ids FROM meridian_connectors.messages GROUP BY binding_id",
    );
    assert.equal(copies.rows.length, 2);
    for (const row of copies.rows) assert.deepEqual(row.ids, ["server:11", "server:12"]);
    const sessions = (await pool.query("SELECT mode,next_offset,last_sync FROM meridian_connectors.sessions")).rows;
    assert.equal(sessions.length, 2);
    assert.ok(sessions.every((s) => s.last_sync));
    assert.equal(sessions.find((s) => s.mode === "bot").next_offset, "13");
    const hits = await search("syntheticafter");
    assert.equal(hits.length, 1);
    const { sourceId, versionId } = hits[0];
    assert.match((await call("fragment", { sourceId, versionId })).text, /syntheticafter/);
    step("Revoke one route and verify independent access via the other");
    const victim = sources.find((s) => sourceId.includes(s.id));
    await call("revoke", { id: victim.id });
    await call("fragment", { sourceId, versionId }, 404);
    const remaining = await search("syntheticafter");
    assert.equal(remaining.length, 1);
    assert.notEqual(remaining[0].sourceId, sourceId);
    step("Policy rollback, purge, session key destruction and audit");
    await registry.configure("user:1", policy);
    assert.equal((await search("syntheticafter")).length, 0);
    for (const source of sources) await call("delete", { id: source.id });
    await waitFor(async () => (await vault.keyStatus(login.id)) === 404, 15000);
    assert.equal(await count(), 0);
    for (const table of ["bindings", "outbox"]) {
      assert.equal((await pool.query("SELECT count(*) AS n FROM meridian_connectors." + table)).rows[0].n, "0");
    }
    const records = await audit();
    assert.ok(records.some((r) => r.action === "connectors.revoke"));
    assert.equal(records.filter((r) => r.action === "connectors.delete").length, 2);
    assert.doesNotMatch(JSON.stringify(records), /syntheticbefore|syntheticafter|tg:\/\/login|fixture-only/);
    assert.equal(JSON.stringify(records).includes(fixture.code), false);
  });
}

let failed = false;
try {
  await exercise();
} catch (error) {
  failed = true;
  console.error(
    "Failed at",
    stage,
    error.name,
    error.code ?? "",
    error.stack?.split("\n").find((line) => line.includes("at ") && line.includes("connectors-pilot/")) ?? "",
  );
} finally {
  for (const fn of cleanup.reverse()) {
    try {
      await fn();
    } catch (error) {
      failed = true;
      console.error("Cleanup failed", error.name);
    }
  }
}
console.log(JSON.stringify({ run, synthetic: true, liveAuthorized: false, stages, passed: !failed }));
if (failed) process.exitCode = 1;

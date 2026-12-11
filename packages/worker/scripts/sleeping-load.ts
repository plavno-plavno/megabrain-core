// Task 14.3 (risk 9): 10,000 sleeping workflows on the test bench — harnesses and watches. Resource usage and wakeup latency.
// Run after `pnpm build`: node --experimental-strip-types scripts/sleeping-load.ts [harnesses] [watches]
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { Agent } from "undici";
import { S3BlobStore, ScriptedLanguageModel, webFetchTool } from "@megabrain/activities";
import type { WatchSpec } from "@megabrain/contracts";
import { startStub } from "@megabrain/cortex-stub";
import { userMessageSignal, wakeSignal } from "@megabrain/workflows";
import { createRuntime } from "../dist/runtime.js";

const HARNESSES = Number(process.argv[2] ?? 5000);
const WATCHES = Number(process.argv[3] ?? 5000);
const CONCURRENCY = 100;
const tag = randomUUID().slice(0, 6);
const log = (s: string) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${s}`);

const docker = (): string =>
  execFileSync("docker", ["stats", "--no-stream", "--format", "{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}"], { encoding: "utf8" })
    .split("\n")
    .filter((l) => /temporal|postgres|redis/.test(l) && !/ui|admin/.test(l))
    .map((l) => `    ${l}`)
    .join("\n");
const pgSize = (): string =>
  execFileSync("docker", ["compose", "-f", "infra/stand/compose.yaml", "--env-file", "infra/stand/.env", "exec", "-T", "postgres", "psql", "-U", "temporal", "-tAc", "SELECT pg_size_pretty(sum(pg_database_size(datname))) FROM pg_database WHERE datname LIKE 'temporal%'"], { encoding: "utf8", cwd: "../.." }).trim();
const rss = () => `${Math.round(process.memoryUsage().rss / 1048576)} MiB`;
const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((xs.length * p) / 100))] ?? 0;
async function pool<T>(items: T[], fn: (x: T) => Promise<void>): Promise<void> {
  let i = 0;
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (i < items.length) await fn(items[i++] as T);
  }));
}

const page = createServer((_q, res) => res.writeHead(200, { "content-type": "text/html" }).end("<p>Цены обычные</p>"));
await new Promise<void>((r) => page.listen(0, "127.0.0.1", r));
const port = (page.address() as AddressInfo).port;
// 1000 domains with 5 watches each: the shared per-domain limit (10 per minute) does not throttle the run, matching different real-world sites.
const urlOf = (i: number) => `http://shop-${i % 1000}.example.test:${port}/promo`;
const toLocal = (_h: string, o: unknown, cb?: unknown) => {
  const done = (typeof o === "function" ? o : cb) as (e: null, a: unknown, f?: number) => void;
  if (typeof o === "object" && o !== null && (o as { all?: boolean }).all) done(null, [{ address: "127.0.0.1", family: 4 }]);
  else done(null, "127.0.0.1", 4);
};
const users = Array.from({ length: HARNESSES }, (_, i) => `load-${tag}-${i}`);
const stub = await startStub((c) => {
  const proto = c.users["user:42"];
  for (const u of users) c.users[u] = { ...(proto as object), email: `${u}@example.com` } as typeof proto;
});
const s3 = { endpoint: "http://127.0.0.1:18333", bucket: "megabrain", accessKeyId: "megabrain", secretAccessKey: "megabrain-dev-secret" };
await new S3BlobStore({ bucket: s3.bucket, config: { endpoint: s3.endpoint, credentials: { accessKeyId: s3.accessKeyId, secretAccessKey: s3.secretAccessKey } } }).putText("blob://specs/harness/1/instructions.md", "Ты помощник.");
const model = new ScriptedLanguageModel((o) => (o.tools?.length ? { text: ["Ок."] } : { text: ['{"matched":false,"evidence":""}'] }));
const rt = await createRuntime(
  {
    temporalAddress: "127.0.0.1:7233",
    namespace: "acme",
    buildId: "load",
    redisUrl: "redis://127.0.0.1:16379",
    cortexUrl: stub.baseUrl,
    cortexToken: stub.technicalToken,
    s3,
    vault: { address: "http://127.0.0.1:18200", token: "dev-root" },
    mcpConnections: [],
    harnessTaskQueue: `harness-${tag}`,
    farmTaskQueue: `farm-${tag}`,
    unversioned: true,
    smtp: { host: "127.0.0.1", port: 11025, from: "megabrain@example.com" },
    watchModel: { provider: "fake", id: "fake" },
  },
  { modelResolver: () => model, webFetch: webFetchTool({ dispatcher: new Agent({ connect: { lookup: toLocal as never } }) }) },
);
// A worker crash fails the run rather than hanging.
rt.run().catch((e: unknown) => {
  log(`ВОРКЕР УПАЛ: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
log(`Перед стартом: воркер ${rt ? rss() : ""}, Postgres Temporal ${pgSize()}\n${docker()}`);

// --- Start ---
let t = Date.now();
await pool(users, async (u) => {
  await rt.client.workflow.execute("provisionUserWorkflow", { taskQueue: `harness-${tag}`, workflowId: `provision/acme/${u}`, args: [{ tenant: "acme", userId: u }] });
});
log(`${HARNESSES} harness'ов запущено за ${((Date.now() - t) / 1000).toFixed(0)} с`);
t = Date.now();
const watchIds = Array.from({ length: WATCHES }, (_, i) => `watch/acme/load-${tag}-${i}`);
const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
await pool(watchIds, async (id) => {
  const url = urlOf(Number(id.split("-").pop()));
  const spec: WatchSpec = {
    id,
    owner: { tenant: "acme", userId: users[0] ?? "user:42" },
    title: "load",
    target: { kind: "web", url },
    // All wake up almost simultaneously after 4 minutes: burst wakeup check; 30 s jitter.
    schedule: { interval: "4m", jitter: "30s" },
    condition: "скидка",
    onMatch: { then: "stop" },
    exit: { expiresAt, maxConsecutiveErrors: 5 },
    budget: { maxLlmCalls: 5 },
    model: { provider: "fake", id: "fake" },
  };
  await rt.client.workflow.start("watchWorkflow", { taskQueue: `harness-${tag}`, workflowId: id, args: [{ spec }] });
});
log(`${WATCHES} наблюдений запущено за ${((Date.now() - t) / 1000).toFixed(0)} с`);
const watchStart = Date.now();

// All sleeping: harnesses wait for input, watches wait for a timer.
await delay(30_000);
log(`Спят ${HARNESSES + WATCHES} workflow: воркер ${rss()}, Postgres Temporal ${pgSize()}\n${docker()}`);

// --- Waking a single harness with input: latency to response ---
const replyLatency: number[] = [];
const sample = users.slice(0, 200);
await pool(sample, async (u) => {
  const key = `harness/acme/${u}`;
  const cursor = await rt.stream.lastCursor(key);
  const s = Date.now();
  await rt.client.workflow.getHandle(key).signal(userMessageSignal, { clientMessageId: randomUUID(), text: "привет" });
  for (;;) {
    const r = await rt.stream.readAfter(key, cursor);
    if (r.records.some((x) => x.event.type === "assistant.message")) break;
    await delay(20);
  }
  replyLatency.push(Date.now() - s);
});
log(`Реплика спящему harness'у → ответ (200 шт., по 100 одновременно): p50 ${pct(replyLatency, 50)} мс, p95 ${pct(replyLatency, 95)} мс, max ${pct(replyLatency, 100)} мс`);

// --- Mass wakeup: signal to all harnesses ---
t = Date.now();
await pool(users, async (u) => {
  await rt.client.workflow.getHandle(`harness/acme/${u}`).signal(wakeSignal);
});
log(`Сигнал «разбудить» ${HARNESSES} harness'ам доставлен за ${((Date.now() - t) / 1000).toFixed(1)} с`);

// --- Timer-driven wakeup of watches ---
const checksOf = async () => {
  let second = 0;
  for (const id of watchIds.filter((_, i) => i % 50 === 0)) {
    const st = await rt.client.workflow.getHandle(id).query<{ checks: number }>("watchState");
    if (st.checks >= 2) second += 1;
  }
  return second * 50;
};
const firstWake = watchStart + 4 * 60_000;
await delay(Math.max(0, firstWake - Date.now()));
log(`Таймеры наблюдений срабатывают (разброс 30 с): воркер ${rss()}\n${docker()}`);
let done = 0;
const wakeStart = Date.now();
while (done < WATCHES && Date.now() - wakeStart < 180_000) {
  await delay(10_000);
  done = await checksOf();
  log(`  вторая проверка выполнена ≈ у ${done} из ${WATCHES}`);
}
log(`${done >= WATCHES ? "Все наблюдения сделали" : `Вторую проверку сделали ≈ ${done} из ${WATCHES} наблюдений`} за ${((Date.now() - firstWake) / 1000).toFixed(0)} с от момента пробуждения; воркер ${rss()}, Postgres Temporal ${pgSize()}`);

// --- Cleanup ---
t = Date.now();
await pool([...users.map((u) => `harness/acme/${u}`), ...watchIds], async (id) => {
  await rt.client.workflow.getHandle(id).terminate("load test done").catch(() => undefined);
});
log(`Уборка за ${((Date.now() - t) / 1000).toFixed(0)} с`);
await rt.shutdown();
await stub.close();
page.close();

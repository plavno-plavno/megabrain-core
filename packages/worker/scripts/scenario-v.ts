// Task 12.9: concept scenario V on the test bench — cortex stub, real DeepSeek model, email in Mailpit.
// Run after `pnpm build`: node --env-file=../../.env.local --experimental-strip-types scripts/scenario-v.ts
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { Agent } from "undici";
import { S3BlobStore, webFetchTool } from "@megabrain/activities";
import { startStub } from "@megabrain/cortex-stub";
import { decideApprovalUpdate, userMessageSignal } from "@megabrain/workflows";
import { createRuntime } from "../dist/runtime.js";

const tag = randomUUID().slice(0, 8);
let pageText = "Канцтовары: цены обычные. Акций нет.";
const page = createServer((_req, res) => {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`<html><head><title>Магазин</title></head><body><h1>Акции</h1><p>${pageText}</p><footer>Обновлено: ${new Date().toISOString()}</footer></body></html>`);
});
await new Promise<void>((r) => page.listen(0, "127.0.0.1", r));
// Hostname is routed to the local server by the test dispatcher; internal URL address validation remains enabled.
const url = `http://shop.example.test:${(page.address() as AddressInfo).port}/promo`;
const toLocal = (_h: string, o: unknown, cb?: unknown) => {
  const done = (typeof o === "function" ? o : cb) as (e: null, a: unknown, f?: number) => void;
  if (typeof o === "object" && o !== null && (o as { all?: boolean }).all) done(null, [{ address: "127.0.0.1", family: 4 }]);
  else done(null, "127.0.0.1", 4);
};

const stub = await startStub((c) => {
  for (const a of Object.values(c.agents)) for (const v of Object.values(a.versions)) v.model = { provider: "deepseek", id: "deepseek-flash", reasoning: "low" };
});
const s3 = { endpoint: "http://127.0.0.1:18333", bucket: "megabrain", accessKeyId: "megabrain", secretAccessKey: "megabrain-dev-secret" };
const blobs = new S3BlobStore({ bucket: s3.bucket, config: { endpoint: s3.endpoint, credentials: { accessKeyId: s3.accessKeyId, secretAccessKey: s3.secretAccessKey } } });
await blobs.putText(
  "blob://specs/harness/1/instructions.md",
  "Ты персональный помощник сотрудника компании. Просьбы следить за страницей и сообщить, когда что-то произойдёт, оформляй через create_watch. Отвечай по-русски, кратко.",
);
const rt = await createRuntime(
  {
    temporalAddress: "127.0.0.1:7233",
    namespace: "acme",
    buildId: "scenario",
    redisUrl: "redis://127.0.0.1:16379",
    cortexUrl: stub.baseUrl,
    cortexToken: stub.technicalToken,
    s3,
    vault: { address: "http://127.0.0.1:18200", token: "dev-root" },
    deepseek: { apiKey: process.env.DEEPSEEK_API_KEY as string },
    mcpConnections: [],
    harnessTaskQueue: `harness-${tag}`,
    farmTaskQueue: `farm-${tag}`,
    unversioned: true,
    smtp: { host: "127.0.0.1", port: 11025, from: "megabrain@example.com" },
    // For test runs: interval in seconds instead of an hour.
    watchQuotas: { maxActive: 20, minInterval: "5s", maxLifetimeDays: 90, maxLlmCalls: 20, defaultInterval: "10s" },
    watchModel: { provider: "deepseek", id: "deepseek-flash" },
  },
  { webFetch: webFetchTool({ dispatcher: new Agent({ connect: { lookup: toLocal as never } }) }) },
);
void rt.run();
const user = "user:42";
const key = `harness/acme/${user}`;
await rt.client.workflow.getHandle(key).terminate("scenario setup").catch(() => undefined);
await rt.redis.del(rt.stream.key(key), "mb:presence:acme:user:42");
const t0 = Date.now();
await rt.client.workflow.execute("provisionUserWorkflow", { taskQueue: `harness-${tag}`, workflowId: `provision/acme/${user}/${tag}`, args: [{ tenant: "acme", userId: user }] });
const h = rt.client.workflow.getHandle(key);
type Ev = { type: string; text?: string; tool?: string; status?: string; requestId?: string; args?: unknown; taskId?: string; title?: string; summary?: string; body?: string };
const events = async () => (await rt.stream.readAfter(key, undefined)).records.map((r) => r.event as Ev);
const until = async (fn: (ev: Ev[]) => Ev | undefined, ms: number): Promise<Ev> => {
  const deadline = Date.now() + ms;
  for (;;) {
    const hit = fn(await events());
    if (hit) return hit;
    if (Date.now() > deadline) throw new Error("timeout");
    await delay(300);
  }
};
const at = () => `${((Date.now() - t0) / 1000).toFixed(1)} s`;

await h.signal(userMessageSignal, { clientMessageId: randomUUID(), text: `Следи за страницей ${url} и сообщи, когда появится скидка на канцтовары. Проверяй каждые 10 секунд, до конца года.` });
const req = await until((ev) => ev.find((e) => e.type === "approval.request" && e.tool === "create_watch"), 120_000);
console.log(`[${at()}] approval.request create_watch: ${JSON.stringify(req.args)}`);
await h.executeUpdate(decideApprovalUpdate, { args: [{ requestId: req.requestId as string, decisionId: randomUUID(), decision: "approve", userId: user }] });
const reply = await until((ev) => ev.find((e) => e.type === "assistant.message"), 120_000);
console.log(`[${at()}] assistant: ${reply.text?.replace(/\n/g, " ")}`);
const started = await until((ev) => ev.find((e) => e.type === "task.update" && e.taskId?.startsWith("watch/") && e.status === "running"), 30_000);
const watchId = started.taskId as string;
console.log(`[${at()}] watch started ${watchId}`);
await delay(25_000);
const mid = await rt.client.workflow.getHandle(watchId).query<{ checks: number; llmCalls: number }>("watchState");
console.log(`[${at()}] без изменений: проверок ${mid.checks}, вызовов модели ${mid.llmCalls}`);
pageText = "Канцтовары: скидка 25% на всё до воскресенья!";
console.log(`[${at()}] страница изменилась`);
const done = (await rt.client.workflow.getHandle(watchId).result()) as { status: string; checks: number; llmCalls: number; matches: { evidence: string }[] };
console.log(`[${at()}] итог: ${done.status}, проверок ${done.checks}, вызовов модели ${done.llmCalls}, подтверждение: ${done.matches[0]?.evidence}`);
const mails = (await (await fetch(`http://127.0.0.1:18025/api/v1/search?query=${encodeURIComponent(`to:user42@example.com`)}`)).json()) as { messages: { Subject: string; Snippet: string; Created: string }[] };
const mail = mails.messages.find((m) => Date.parse(m.Created) >= t0);
console.log(`[${at()}] письмо: ${mail ? `«${mail.Subject}» — ${mail.Snippet}` : "нет"}`);
await h.terminate("scenario done");
await rt.shutdown();
await stub.close();
page.close();

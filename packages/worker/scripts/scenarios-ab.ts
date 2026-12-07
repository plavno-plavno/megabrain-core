// Задача 9.8: сценарии А и Б концепта на стенде с заглушкой cortex и настоящей моделью DeepSeek.
// Запуск после `pnpm build`: node --env-file=../../.env.local --experimental-strip-types scripts/scenarios-ab.ts
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { S3BlobStore, startTestMcpServer } from "@megabrain/activities";
import { startStub } from "@megabrain/cortex-stub";
import { userMessageSignal } from "@megabrain/workflows";
import { createRuntime } from "../dist/runtime.js";

const tag = randomUUID().slice(0, 8);
const secret = `erp-${tag}`;
await fetch(`http://127.0.0.1:18200/v1/secret/data/mcp/erp-${tag}`, {
  method: "POST",
  headers: { "x-vault-token": "dev-root", "content-type": "application/json" },
  body: JSON.stringify({ data: { token: secret } }),
});
const erp = await startTestMcpServer(secret);
const stub = await startStub((c) => {
  c.connections["mcp:erp"] = { url: erp.url, transport: "streamable-http", auth: { mode: "service_account", secretRef: `mcp/erp-${tag}#token` } };
  for (const a of Object.values(c.agents)) for (const v of Object.values(a.versions)) v.model = { provider: "deepseek", id: "deepseek-flash", reasoning: "low" };
});
const s3 = { endpoint: "http://127.0.0.1:18333", bucket: "megabrain", accessKeyId: "megabrain", secretAccessKey: "megabrain-dev-secret" };
const blobs = new S3BlobStore({ bucket: s3.bucket, config: { endpoint: s3.endpoint, credentials: { accessKeyId: s3.accessKeyId, secretAccessKey: s3.secretAccessKey } } });
await blobs.putText(
  "blob://specs/harness/1/instructions.md",
  "Ты персональный помощник сотрудника компании. Короткие вопросы решай сам, используя инструменты. " +
    "Длинные задачи (обзоры, исследования, сбор данных из многих источников) поручай агенту фермы через run_agent и сразу сообщай, что запустил. Отвечай по-русски, кратко.",
);
for (const v of [7, 8]) {
  await blobs.putText(`blob://specs/supplier-monitor/${v}/instructions.md`, "Ты агент мониторинга поставщиков. Выполни задачу и дай итог в 3–5 пунктах. Если данных нет, придумай правдоподобный учебный пример и пометь его как пример.");
}
const rt = await createRuntime({
  temporalAddress: "127.0.0.1:7233",
  namespace: "acme",
  buildId: "scenario",
  redisUrl: "redis://127.0.0.1:16379",
  cortexUrl: stub.baseUrl,
  cortexToken: stub.technicalToken,
  s3,
  vault: { address: "http://127.0.0.1:18200", token: "dev-root" },
  deepseek: { apiKey: process.env.DEEPSEEK_API_KEY as string },
  mcpConnections: ["mcp:erp"],
  harnessTaskQueue: `harness-${tag}`,
  farmTaskQueue: `farm-${tag}`,
  unversioned: true,
});
void rt.run();
const user = "user:42";
const key = `harness/acme/${user}`;
await rt.client.workflow.getHandle(key).terminate("scenario setup").catch(() => undefined);
await rt.stream.redis.del(rt.stream.key(key));
const t0 = Date.now();
await rt.client.workflow.execute("provisionUserWorkflow", { taskQueue: `harness-${tag}`, workflowId: `provision/acme/${user}/${tag}`, args: [{ tenant: "acme", userId: user }] });
const h = rt.client.workflow.getHandle(key);

async function ask(text: string, until: (events: { type: string; text?: string; tool?: string; status?: string }[]) => boolean, ms = 180_000) {
  const start = Date.now();
  const cursor = await rt.stream.lastCursor(key);
  await h.signal(userMessageSignal, { clientMessageId: randomUUID(), text });
  for (;;) {
    const r = await rt.stream.readAfter(key, cursor);
    const ev = r.records.map((x) => x.event as { type: string; text?: string; tool?: string; status?: string });
    if (until(ev)) return { ev, ms: Date.now() - start };
    if (Date.now() - start > ms) return { ev, ms: Date.now() - start, timeout: true };
    await delay(300);
  }
}
const show = (label: string, r: Awaited<ReturnType<typeof ask>>) => {
  console.log(`\n=== ${label} (${(r.ms / 1000).toFixed(1)} s${"timeout" in r ? ", TIMEOUT" : ""})`);
  const deltas = r.ev.filter((e) => e.type === "assistant.delta").length;
  for (const e of r.ev) {
    if (e.type === "assistant.delta") continue;
    if (e.type === "tool.started" || e.type === "tool.finished") console.log(`  [${e.type}] ${e.tool}${e.status ? "" : ""}`);
    else if (e.type === "task.update") console.log(`  [task.update] ${e.status}`);
    else console.log(`  [${e.type}] ${(e.text ?? "").replace(/\n/g, " ").slice(0, 400)}`);
  }
  console.log(`  фрагментов стрима: ${deltas}`);
};

const a = await ask("Сколько у нас на складе позиции A-1?", (ev) => ev.some((e) => e.type === "assistant.message"));
show("Сценарий А: быстрый вопрос", a);
const b = await ask("Собери обзор поставщиков по категории «канцтовары» и сравни их условия.", (ev) =>
  ev.some((e) => e.type === "assistant.message" && (e.text ?? "").startsWith("Задача")),
);
show("Сценарий Б: длинная задача", b);
console.log(`\nERP вызовы: ${JSON.stringify(Object.fromEntries(erp.calls))}; всего ${((Date.now() - t0) / 1000).toFixed(1)} s`);
await h.terminate("scenario done");
await rt.shutdown();
await erp.close();
await stub.close();

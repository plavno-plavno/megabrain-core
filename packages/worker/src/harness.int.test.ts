import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { S3BlobStore, ScriptedLanguageModel, startTestMcpServer, type ScriptedReply, type TestMcpServer } from "@megabrain/activities";
import type { StreamEvent } from "@megabrain/contracts";
import { startStub, type RunningStub } from "@megabrain/cortex-stub";
import { snapshotQuery, userMessageSignal } from "@megabrain/workflows";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRuntime, type Runtime } from "./runtime.js";

// Задачи 9.1–9.5, 9.7 на стенде: настоящие Temporal, Redis, S3, OpenBao, заглушка cortex, тестовый MCP-сервер ERP
// и сценарная модель (детерминированные ответы). Сценарий А концепта — «Сколько на складе позиции X».
const env = {
  temporal: process.env.TEMPORAL_ADDRESS ?? "127.0.0.1:7233",
  ns: process.env.MB_TENANT ?? "acme",
  redis: process.env.MB_REDIS_URL ?? "redis://127.0.0.1:16379",
  s3: process.env.MB_S3_ENDPOINT ?? "http://127.0.0.1:18333",
  vault: process.env.MB_VAULT_ADDR ?? "http://127.0.0.1:18200",
};
const s3 = { endpoint: env.s3, bucket: "megabrain", accessKeyId: "megabrain", secretAccessKey: "megabrain-dev-secret", prefix: `test/${process.pid}-${Date.now()}/` };  // свой префикс: тесты не трогают тексты стенда (platform/)

type Prompt = LanguageModelV4CallOptions["prompt"];
const lastMessage = (p: Prompt) => p[p.length - 1];
const lastUserText = (p: Prompt): string => {
  const m = [...p].reverse().find((x) => x.role === "user");
  return m && Array.isArray(m.content) ? m.content.map((c) => ("text" in c ? c.text : "")).join("") : "";
};
const toolNames = (o: LanguageModelV4CallOptions) => (o.tools ?? []).map((t) => ("name" in t ? t.name : ""));
const toolResultText = (p: Prompt) => JSON.stringify(lastMessage(p));

/** Сценарная модель: по последней реплике решает, какой инструмент вызвать, по результату — что ответить. */
function script(o: LanguageModelV4CallOptions): ScriptedReply {
  const last = lastMessage(o.prompt);
  const user = lastUserText(o.prompt);
  if (last?.role === "user") {
    if (user.includes("складе")) return { toolCalls: [{ id: `c-${randomUUID().slice(0, 6)}`, name: "mcp_erp_stock_get", input: { sku: "A-1" } }] };
    if (user.includes("агенты")) return { toolCalls: [{ id: `c-${randomUUID().slice(0, 6)}`, name: "list_agents", input: {} }] };
    // Harness делегирует (у него есть run_agent), агент фермы выполняет задачу сам.
    if (user.includes("обзор поставщиков") && toolNames(o).includes("run_agent")) {
      return { toolCalls: [{ id: `c-${randomUUID().slice(0, 6)}`, name: "run_agent", input: { agentId: "supplier-monitor", task: "Собери обзор поставщиков категории Y" } }] };
    }
    if (user.includes("обзор поставщиков")) return { text: ["Обзор готов: 3 поставщика."] };
    return { text: ["Принято."] };
  }
  const r = toolResultText(o.prompt);
  if (r.includes("qty")) return { text: ["На складе ", "5 шт. позиции A-1."] };
  if (r.includes("supplier-monitor") && r.includes("agents")) return { text: ["Доступен агент supplier-monitor."] };
  if (r.includes("started")) return { text: ["Запустил, сообщу, когда будет готово."] };
  return { text: ["Готово."] };
}

describe("harness: сквозной на стенде", () => {
  const tag = randomUUID().slice(0, 8);
  const secretPath = `mcp/erp-${tag}`;
  const secret = `erp-secret-${tag}`;
  const model = new ScriptedLanguageModel(script);
  let stub: RunningStub;
  let erp: TestMcpServer;
  let rt: Runtime;
  const events = (key: string): Promise<StreamEvent[]> => rt.stream.readAfter(key, undefined).then((r) => r.records.map((x) => x.event));
  const until = async (fn: () => Promise<boolean>, ms = 60_000) => {
    const deadline = Date.now() + ms;
    while (!(await fn())) {
      if (Date.now() > deadline) throw new Error("timeout");
      await delay(200);
    }
  };

  beforeAll(async () => {
    await fetch(`${env.vault}/v1/secret/data/${secretPath}`, {
      method: "POST",
      headers: { "x-vault-token": "dev-root", "content-type": "application/json" },
      body: JSON.stringify({ data: { token: secret } }),
    });
    erp = await startTestMcpServer(secret);
    stub = await startStub((c) => {
      c.connections["mcp:erp"] = { url: erp.url, transport: "streamable-http", auth: { mode: "service_account", secretRef: `${secretPath}#token` } };
      // Пользователь без доступа к ERP — для проверки набора инструментов по роли.
      c.users["user:7"] = { ...(c.users["user:7"] as NonNullable<(typeof c.users)[string]>), deniedTools: ["mcp:erp/stock.get", "mcp:erp/items.search"] };
    });
    const blobs = new S3BlobStore({ bucket: s3.bucket, prefix: s3.prefix, config: { endpoint: s3.endpoint, credentials: { accessKeyId: s3.accessKeyId, secretAccessKey: s3.secretAccessKey } } });
    for (const [agent, versions] of [["harness", [1]], ["supplier-monitor", [7, 8]]] as const) {
      for (const v of versions) await blobs.putText(`blob://specs/${agent}/${v}/instructions.md`, `Ты агент ${agent}. Отвечай кратко.`);
    }
    rt = await createRuntime(
      {
        temporalAddress: env.temporal,
        namespace: env.ns,
        buildId: "test",
        redisUrl: env.redis,
        cortexUrl: stub.baseUrl,
        cortexToken: stub.technicalToken,
        s3,
        vault: { address: env.vault, token: "dev-root" },
        mcpConnections: ["mcp:erp"],
        harnessTaskQueue: `harness-${tag}`,
        farmTaskQueue: `farm-${tag}`,
        unversioned: true,
      },
      { modelResolver: () => model },
    );
    // Следы прошлых прогонов: harness'ы тех же пользователей, их потоки и присутствие устройств.
    for (const u of ["user:42", "user:7"]) {
      await rt.client.workflow.getHandle(`harness/acme/${u}`).terminate("test setup").catch(() => undefined);
      await rt.stream.redis.del(rt.stream.key(`harness/acme/${u}`), `mb:presence:acme:${u}`);
    }
    void rt.run();
  }, 120_000);

  afterAll(async () => {
    for (const u of ["user:42", "user:7"]) await rt.client.workflow.getHandle(`harness/acme/${u}`).terminate("test done").catch(() => undefined);
    await rt?.shutdown();
    await erp?.close();
    await stub?.close();
  }, 60_000);

  it("harness: Подготовка пользователя и Повторный запуск — один harness на пользователя", async () => {
    const first = await rt.client.workflow.execute("provisionUserWorkflow", { taskQueue: `harness-${tag}`, workflowId: `provision/acme/user:42/${tag}`, args: [{ tenant: "acme", userId: "user:42" }] });
    expect(first.harnessWorkflowId).toBe("harness/acme/user:42");
    const again = await rt.client.workflow.execute("provisionUserWorkflow", { taskQueue: `harness-${tag}`, workflowId: `provision/acme/user:42/${tag}-2`, args: [{ tenant: "acme", userId: "user:42" }] });
    expect(again.harnessStarted).toBe(false);
    const d = await rt.client.workflow.getHandle("harness/acme/user:42").describe();
    expect(d.status.name).toBe("RUNNING");
  }, 60_000);

  it("harness: Сценарий А, Быстрый вопрос — вопрос про остаток идёт в ERP по MCP и ответ приходит стримом", async () => {
    const h = rt.client.workflow.getHandle("harness/acme/user:42");
    await h.signal(userMessageSignal, { clientMessageId: `a-${tag}`, text: "Сколько у нас на складе позиции A-1?" });
    await until(async () => (await events("harness/acme/user:42")).some((e) => e.type === "assistant.message" && e.text.includes("5 шт.")));
    const ev = await events("harness/acme/user:42");
    expect(ev.filter((e) => e.type === "assistant.delta").length).toBeGreaterThan(0);
    expect(ev.some((e) => e.type === "tool.started" && e.tool === "mcp:erp/stock.get")).toBe(true);
    expect(erp.calls.get("stock.get")).toBe(1);
  }, 60_000);

  it("harness: Десктоп онлайн и Десктоп офлайн (device-tools-bridge: Реплика с десктопа) — локальные инструменты только у устройства текущей реплики", async () => {
    await rt.presence.announce("acme", "user:42", {
      deviceId: "dev-1",
      capabilities: ["fs.search", "fs.read"],
      roots: [{ id: "r1", name: "Договоры", path: "/home/u/Договоры" }],
      gatewayId: "g",
      connectionId: "c",
      updatedAt: Date.now(),
    });
    const h = rt.client.workflow.getHandle("harness/acme/user:42");
    const before = model.calls.length;
    await h.signal(userMessageSignal, { clientMessageId: `b-${tag}`, text: "привет с десктопа", deviceId: "dev-1" });
    await until(async () => model.calls.length > before);
    expect(toolNames(model.calls[before] as LanguageModelV4CallOptions)).toEqual(expect.arrayContaining(["fs_search", "fs_read"]));
    const mid = model.calls.length;
    await h.signal(userMessageSignal, { clientMessageId: `c-${tag}`, text: "привет с телефона" });
    await until(async () => model.calls.length > mid);
    expect(toolNames(model.calls[mid] as LanguageModelV4CallOptions).some((n) => n.startsWith("fs_"))).toBe(false);
  }, 60_000);

  it("harness: Роль без доступа к подключению — инструментов подключения в наборе нет", async () => {
    await rt.client.workflow.execute("provisionUserWorkflow", { taskQueue: `harness-${tag}`, workflowId: `provision/acme/user:7/${tag}`, args: [{ tenant: "acme", userId: "user:7" }] });
    const before = model.calls.length;
    await rt.client.workflow.getHandle("harness/acme/user:7").signal(userMessageSignal, { clientMessageId: `d-${tag}`, text: "привет" });
    await until(async () => model.calls.slice(before).some((c) => toolNames(c).includes("list_agents")));
    const call = model.calls.slice(before).find((c) => toolNames(c).includes("list_agents")) as LanguageModelV4CallOptions;
    expect(toolNames(call).some((n) => n.startsWith("mcp_erp"))).toBe(false);
  }, 60_000);

  it("harness: Список доступных агентов и Запрос списка — недоступные агенты не попадают в список", async () => {
    const h = rt.client.workflow.getHandle("harness/acme/user:42");
    await h.signal(userMessageSignal, { clientMessageId: `e-${tag}`, text: "какие агенты есть?" });
    await until(async () => (await events("harness/acme/user:42")).some((e) => e.type === "assistant.message" && e.text.includes("supplier-monitor")));
    const snap = await h.query(snapshotQuery);
    const result = JSON.stringify(snap.messages.filter((m) => m.role === "tool" && m.tool === "list_agents").at(-1));
    expect(result).toContain("supplier-monitor");
    expect(result).not.toContain("stopped-agent");
  }, 60_000);

  it("harness: Запуск агента фермы, Длинная задача, Задача завершилась и Результат фермы возвращается в harness — диалог не блокируется, итог приходит", async () => {
    const h = rt.client.workflow.getHandle("harness/acme/user:42");
    await h.signal(userMessageSignal, { clientMessageId: `f-${tag}`, text: "Собери обзор поставщиков по категории Y" });
    await until(async () => (await events("harness/acme/user:42")).some((e) => e.type === "assistant.message" && e.text.startsWith("Запустил")));
    await until(async () => (await events("harness/acme/user:42")).some((e) => e.type === "assistant.message" && e.text.includes("Обзор готов")));
    const ev = await events("harness/acme/user:42");
    const updates = ev.filter((e) => e.type === "task.update");
    expect(updates.map((u) => u.status)).toEqual(expect.arrayContaining(["running", "completed"]));
    const taskId = updates[0]?.type === "task.update" ? updates[0].taskId : "";
    const d = await rt.client.workflow.getHandle(taskId).describe();
    expect(d.searchAttributes.owner).toEqual(["user:42"]);
  }, 90_000);
});

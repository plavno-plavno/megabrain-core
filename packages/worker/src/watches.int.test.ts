import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { Agent } from "undici";
import { ScriptedLanguageModel, ToolError, watchTools, webFetchTool, type ToolCallContext, type ToolHandler } from "@megabrain/activities";
import type { WatchQuotas, WatchState } from "@megabrain/contracts";
import { startStub, type RunningStub } from "@megabrain/cortex-stub";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRuntime, type Runtime } from "./runtime.js";

// Tasks 12.2, 12.8, 12.9 on the stand: create_watch with quotas and initial fetch, list/cancel via search attributes,
// end-to-end cycle: page changes -> model without tools -> email notification (Mailpit).
const MAILPIT = "http://127.0.0.1:18025";
const s3 = { endpoint: "http://127.0.0.1:18333", bucket: "megabrain", accessKeyId: "megabrain", secretAccessKey: "megabrain-dev-secret", prefix: `test/${process.pid}-${Date.now()}/` };  // dedicated prefix: tests do not touch stand texts (platform/)
const quotas: WatchQuotas = { maxActive: 3, minInterval: "1s", maxLifetimeDays: 90, maxLlmCalls: 5, defaultInterval: "2s" };

describe("watches: наблюдения на стенде", () => {
  const tag = randomUUID().slice(0, 8);
  const user = "user:42";
  let stub: RunningStub;
  let rt: Runtime;
  let page: Server;
  let base: string;
  let pageText = "Цены обычные";
  const toolsSeen: number[] = [];
  let tools: Record<string, ToolHandler>;
  const ctx = (userId = user): ToolCallContext => {
    const id = randomUUID();
    return { runId: `run-${id}`, workflowId: `harness/acme/${userId}`, toolCallId: id, idempotencyKey: `harness/acme/${userId}/${id}`, tenant: "acme", userId, agentId: "harness", signal: new AbortController().signal, heartbeat: () => undefined };
  };
  const create = (input: Record<string, unknown>, c = ctx()) => tools.create_watch?.execute("create_watch", { interval: "2s", until: new Date(Date.now() + 86_400_000).toISOString(), condition: "Объявлена скидка", ...input }, c) as Promise<{ watchId: string }>;
  const fails = async (p: Promise<unknown>): Promise<string> => {
    const e = await p.then(() => undefined, (x: unknown) => x);
    expect(e).toBeInstanceOf(ToolError);
    return (e as ToolError).code;
  };

  const model = new ScriptedLanguageModel((o) => {
    toolsSeen.push((o.tools ?? []).length);
    const prompt = JSON.stringify(o.prompt);
    return { text: [prompt.includes("Скидка 20%") ? '{"matched":true,"evidence":"Скидка 20% на всё"}' : '{"matched":false,"evidence":""}'] };
  });

  beforeAll(async () => {
    page = createServer((req, res) => {
      if (req.url?.startsWith("/missing")) return void res.writeHead(404).end("no");
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`<html><head><title>Акция</title></head><body><p>${pageText}</p></body></html>`);
    });
    await new Promise<void>((r) => page.listen(0, "127.0.0.1", r));
    // Hostname instead of IP: URL validation blocks internal addresses, while the test dispatcher routes the hostname to the local server.
    base = `http://shop.example.test:${(page.address() as AddressInfo).port}`;
    stub = await startStub();
    const toLocal = (_host: string, opts: unknown, cb?: unknown) => {
      const done = (typeof opts === "function" ? opts : cb) as (e: null, a: unknown, f?: number) => void;
      const all = typeof opts === "object" && opts !== null && (opts as { all?: boolean }).all;
      if (all) done(null, [{ address: "127.0.0.1", family: 4 }]);
      else done(null, "127.0.0.1", 4);
    };
    const webFetch = webFetchTool({ dispatcher: new Agent({ connect: { lookup: toLocal as never } }) });
    rt = await createRuntime(
      {
        temporalAddress: "127.0.0.1:7233",
        namespace: "acme",
        buildId: "test",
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
        watchQuotas: quotas,
        watchModel: { provider: "fake", id: "fake" },
      },
      { modelResolver: () => model, webFetch },
    );
    // Watches from previous runs must not exhaust the quota.
    for await (const wf of rt.client.workflow.list({ query: `tenant = 'acme' AND owner = '${user}' AND kind = 'watch' AND ExecutionStatus = 'Running'` })) {
      await rt.client.workflow.getHandle(wf.workflowId).terminate("test setup").catch(() => undefined);
    }
    await rt.redis.del("mb:presence:acme:user:42");
    void rt.run();
    tools = Object.fromEntries(watchTools({ client: rt.client, webFetch, taskQueue: `harness-${tag}`, model: { provider: "fake", id: "fake" }, quotas }).map((t) => [t.name, t]));
  }, 120_000);

  afterAll(async () => {
    for await (const wf of rt.client.workflow.list({ query: `tenant = 'acme' AND owner = '${user}' AND kind = 'watch' AND ExecutionStatus = 'Running'` })) {
      await rt.client.workflow.getHandle(wf.workflowId).terminate("test done").catch(() => undefined);
    }
    await rt?.shutdown();
    await stub?.close();
    page?.close();
  }, 60_000);

  it("watches: Цель вне этапа 1 — создание с целью mcp отклоняется", async () => {
    expect(await fails(create({ url: `${base}/promo`, kind: "mcp" }))).toBe("unsupported_target");
  });

  it("notifications: Запрошен неподдерживаемый канал — создание отклоняется с перечнем доступных каналов", async () => {
    const e = await create({ url: `${base}/promo`, channel: "whatsapp" }).then(() => undefined, (x: unknown) => x);
    expect(e).toBeInstanceOf(ToolError);
    expect((e as ToolError).code).toBe("unsupported_channel");
    expect((e as ToolError).message).toContain("available: email");
  });

  it("watches: Интервал меньше минимального — создание отклоняется", async () => {
    expect(await fails(create({ url: `${base}/promo`, interval: "500ms" }))).toBe("quota_interval");
  });

  it("watches: Срок больше максимума роли — создание отклоняется", async () => {
    expect(await fails(create({ url: `${base}/promo`, until: new Date(Date.now() + 200 * 86_400_000).toISOString() }))).toBe("quota_lifetime");
  });

  it("watches: Цель недоступна при создании — наблюдение не создаётся", async () => {
    expect(await fails(create({ url: `${base}/missing` }))).toBe("target_unavailable");
  });

  it("watches: Внутренний адрес — создание отклоняется", async () => {
    const guarded = watchTools({ client: rt.client, webFetch: webFetchTool(), taskQueue: `harness-${tag}`, model: { provider: "fake", id: "fake" }, quotas });
    const code = await fails(guarded.find((t) => t.name === "create_watch")?.execute("create_watch", { url: `${base}/promo`, interval: "2s", condition: "x" }, ctx()) as Promise<unknown>);
    expect(["blocked_address", "target_unavailable"]).toContain(code);
  });

  it("watches: Повторный запрос создания — остаётся одно наблюдение", async () => {
    const c = ctx();
    const a = await create({ url: `${base}/promo`, interval: "1h" }, c);
    const b = await create({ url: `${base}/promo`, interval: "1h" }, c);
    expect(b.watchId).toBe(a.watchId);
    const runs: string[] = [];
    for await (const wf of rt.client.workflow.list({ query: `WorkflowId = '${a.watchId}'` })) runs.push(wf.runId);
    expect(runs).toHaveLength(1);
    await tools.cancel_watch?.execute("cancel_watch", { watchId: a.watchId }, ctx());
  });

  it("watches: Запрос статуса, Отмена владельцем и чужое наблюдение (harness: Список наблюдений, Отмена наблюдения)", async () => {
    const { watchId } = await create({ url: `${base}/promo`, interval: "1h" });
    const deadline = Date.now() + 20_000;
    let listed: WatchState | undefined;
    while (!listed?.lastCheckAt && Date.now() < deadline) {
      listed = ((await tools.list_watches?.execute("list_watches", {}, ctx())) as { watches: WatchState[] }).watches.find((w) => w.id === watchId);
      await delay(300);
    }
    expect(listed).toMatchObject({ status: "active", checks: 1, url: `${base}/promo` });
    expect(listed?.lastCheckAt).not.toBeNull();
    // Another user cannot view or cancel it.
    expect(await fails(tools.cancel_watch?.execute("cancel_watch", { watchId }, ctx("user:7")) as Promise<unknown>)).toBe("not_found");
    await tools.cancel_watch?.execute("cancel_watch", { watchId }, ctx());
    const result = (await rt.client.workflow.getHandle(watchId).result()) as WatchState;
    expect(result.status).toBe("cancelled");
  }, 60_000);

  it("watches: Превышено число активных наблюдений — создание отклоняется с указанием квоты", async () => {
    const ids: string[] = [];
    for (let i = 0; i < quotas.maxActive; i += 1) ids.push((await create({ url: `${base}/promo`, interval: "1h" })).watchId);
    // Temporal visibility catches up with a delay.
    const deadline = Date.now() + 15_000;
    let code = "";
    while (Date.now() < deadline) {
      code = await create({ url: `${base}/promo`, interval: "1h" }).then(
        (r) => {
          ids.push(r.watchId);
          return "created";
        },
        (e: unknown) => (e instanceof ToolError ? e.code : String(e)),
      );
      if (code === "quota_active") break;
      await delay(500);
    }
    expect(code).toBe("quota_active");
    for (const id of ids) await tools.cancel_watch?.execute("cancel_watch", { watchId: id }, ctx());
    await delay(1_500);
  }, 60_000);

  it("watches: Сценарий В — страница изменилась, условие выполнено, письмо владельцу, модель без инструментов", async () => {
    pageText = "Цены обычные";
    const { watchId } = await create({ url: `${base}/promo`, interval: "2s", title: `Скидка ${tag}` });
    await delay(3_000);
    pageText = "Скидка 20% на всё";
    const result = (await rt.client.workflow.getHandle(watchId).result()) as WatchState;
    expect(result.status).toBe("matched");
    expect(result.matches[0]?.evidence).toContain("Скидка 20%");
    expect(result.llmCalls).toBe(2);
    expect(toolsSeen.every((n) => n === 0)).toBe(true);
    const mails = (await (await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`subject:"Скидка ${tag}"`)}`)).json()) as { messages: { To: { Address: string }[] }[] };
    expect(mails.messages).toHaveLength(1);
    expect(mails.messages[0]?.To[0]?.Address).toBe("user42@example.com");
    const ev = (await rt.stream.readAfter("harness/acme/user:42", undefined)).records.map((r) => r.event);
    expect(ev.some((e) => e.type === "task.update" && e.taskId === watchId && e.status === "completed")).toBe(true);
  }, 90_000);
});

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { StreamEventDraft, WatchSpec } from "@megabrain/contracts";
import { defineSearchAttributeKey, SearchAttributeType } from "@temporalio/common";
import { TestWorkflowEnvironment } from "@temporalio/testing";
import { Worker } from "@temporalio/worker";
import { toolTaskQueue } from "../agent/dispatch.js";
import type { NotifyActivities, WatchActivities } from "../watch/watch-workflow.js";

export interface WatchTestOptions {
  /** Ответ проверки по номеру проверки (с 1): текст страницы или ошибка. */
  readonly page: (check: number) => { text: string } | { error: string } | { retryAfterMs: number } | { throw: string };
  /** Вердикт модели по тексту страницы. */
  readonly verdict?: (text: string) => { matched: boolean; evidence: string };
  /**
   * Локальный dev-сервер с настоящим временем вместо пропуска времени: на тестовом сервере с пропуском
   * остановка воркера ждёт конца долгого опроса, поэтому перезапуск воркеров проверяется здесь.
   */
  readonly realTime?: boolean;
}

export interface WatchTestEnv {
  readonly env: TestWorkflowEnvironment;
  readonly taskQueue: string;
  readonly checks: number[];
  readonly evaluations: string[];
  readonly notifications: Parameters<NotifyActivities["notifyOwner"]>[0][];
  readonly published: StreamEventDraft[];
  /** Останавливает все воркеры и поднимает новые: состояние наблюдения должно пережить это. */
  restartWorkers(): Promise<void>;
  teardown(): Promise<void>;
}

const workflowsPath = fileURLToPath(
  new URL(existsSync(fileURLToPath(new URL("../workflows/index.ts", import.meta.url))) ? "../workflows/index.ts" : "../workflows/index.js", import.meta.url),
);

const TEST_SEARCH_ATTRIBUTES = ["tenant", "owner", "kind", "status", "agent", "space"].map((name) =>
  defineSearchAttributeKey(name, SearchAttributeType.KEYWORD),
);

/** Окружение с пропуском времени: часы тестового сервера идут вперёд, пока workflow спит. */
export async function createWatchTestEnv(opts: WatchTestOptions): Promise<WatchTestEnv> {
  const env = opts.realTime
    ? await TestWorkflowEnvironment.createLocal({ server: { searchAttributes: TEST_SEARCH_ATTRIBUTES } })
    : await TestWorkflowEnvironment.createTimeSkipping();
  if (!opts.realTime) {
    await env.connection.operatorService
      .addSearchAttributes({
        namespace: "default",
        searchAttributes: { tenant: 2, owner: 2, kind: 2, status: 2, agent: 2, space: 2 },
      })
      .catch((e: unknown) => {
        const msg = e instanceof Error ? e.message : String(e);
        if (!msg.includes("AlreadyExists")) throw e;
      });
  }
  const taskQueue = `watch-test-${randomUUID().slice(0, 8)}`;
  const checks: number[] = [];
  const evaluations: string[] = [];
  const notifications: WatchTestEnv["notifications"] = [];
  const published: StreamEventDraft[] = [];
  const texts = new Map<string, string>();
  const watchActs: WatchActivities = {
    async checkWatchTarget({ check }) {
      checks.push(check);
      const p = opts.page(check);
      if ("error" in p) return { ok: false, error: p.error };
      if ("retryAfterMs" in p) return { ok: false, error: "rate_limited", retryAfterMs: p.retryAfterMs };
      if ("throw" in p) throw new Error(p.throw);
      const ref = `ref-${check}`;
      texts.set(ref, p.text);
      return { ok: true, hash: p.text.replace(/\s+/g, " ").trim(), ref };
    },
    async evaluateWatchCondition({ ref }) {
      const text = texts.get(ref) ?? "";
      evaluations.push(text);
      return opts.verdict ? opts.verdict(text) : { matched: false, evidence: "" };
    },
  };
  const notifyActs: NotifyActivities = {
    async notifyOwner(input) {
      notifications.push(input);
      return { delivered: "client" };
    },
  };
  const conn = env.nativeConnection;
  const start = () => Promise.all([
    Worker.create({ connection: conn, taskQueue, workflowsPath }),
    Worker.create({ connection: conn, taskQueue: toolTaskQueue("web-fetch"), activities: watchActs }),
    Worker.create({ connection: conn, taskQueue: toolTaskQueue("llm"), activities: watchActs }),
    Worker.create({ connection: conn, taskQueue: toolTaskQueue("notify"), activities: notifyActs }),
    Worker.create({ connection: conn, taskQueue: toolTaskQueue("system"), activities: { async publishStream(p: { events: StreamEventDraft[] }) { published.push(...p.events); } } }),
  ]);
  let workers = await start();
  let running = Promise.allSettled(workers.map((w) => w.run()));
  return {
    env,
    taskQueue,
    checks,
    evaluations,
    notifications,
    published,
    async restartWorkers() {
      for (const w of workers) if (w.getState() === "RUNNING") w.shutdown();
      await running;
      workers = await start();
      running = Promise.allSettled(workers.map((w) => w.run()));
    },
    async teardown() {
      for (const w of workers) if (w.getState() === "RUNNING") w.shutdown();
      await running;
      await env.teardown();
    },
  };
}

/** Спека наблюдения для тестов: проверка раз в час, срок — 30 дней от «сейчас» тестового сервера. */
export function watchSpec(overrides: Partial<WatchSpec> = {}, nowMs = Date.now()): WatchSpec {
  return {
    id: `watch/acme/${randomUUID().slice(0, 8)}`,
    owner: { tenant: "acme", userId: "user:42" },
    title: "Акция на странице",
    target: { kind: "web", url: "https://shop.example.com/promo" },
    schedule: { interval: "1h" },
    condition: "На странице объявлена скидка",
    onMatch: { then: "stop" },
    exit: { expiresAt: new Date(nowMs + 30 * 86_400_000).toISOString(), maxConsecutiveErrors: 3 },
    budget: { maxLlmCalls: 10 },
    model: { provider: "fake", id: "fake" },
    ...overrides,
  };
}

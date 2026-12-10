import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { AgentEvent, StreamEventDraft } from "@megabrain/contracts";
import { defineSearchAttributeKey, SearchAttributeType } from "@temporalio/common";
import { TestWorkflowEnvironment } from "@temporalio/testing";
import { Worker } from "@temporalio/worker";
import { toolTaskQueue } from "../agent/dispatch.js";
import type { ModelActivities, RunActivities } from "../agent/agent-workflow.js";
import type { AgentRunInput, ChatMessageData, ModelResponseData, RunSetup, RunTool, ToolOutcomeData } from "../agent/types.js";

/** Шаг поддельной модели: ответ по запросу (видит сообщения и инструменты). */
export type ModelScript = (request: Parameters<ModelActivities["callModel"]>[0]["request"], call: number) => ModelResponseData & { object?: unknown };

export interface AgentTestOptions {
  readonly setup?: Partial<RunSetup>;
  readonly tools?: readonly RunTool[];
  readonly turnTools?: readonly RunTool[];
  readonly model: ModelScript;
  /** Исполнение инструмента; по умолчанию `{ ok: true, output: { ok: true } }`. */
  readonly executeTool?: (input: { tool: string; input: unknown; toolCallId: string }) => Promise<ToolOutcomeData> | ToolOutcomeData;
  readonly currentAgentVersion?: () => number | null;
  /** Подмена `prepareRun` (например, отказ cortex для новой версии). */
  readonly onPrepare?: (input: Parameters<RunActivities["prepareRun"]>[0], setup: RunSetup) => RunSetup | Promise<RunSetup>;
  /** Динамическая конфигурация тестового сервера, например `limit.historyCount.suggestContinueAsNew=40`. */
  readonly dynamicConfig?: readonly string[];
}

export interface AgentTestEnv {
  readonly env: TestWorkflowEnvironment;
  readonly published: StreamEventDraft[];
  readonly modelCalls: Parameters<ModelActivities["callModel"]>[0][];
  readonly toolCalls: { tool: string; input: unknown; toolCallId: string }[];
  readonly prepareCalls: Parameters<RunActivities["prepareRun"]>[0][];
  readonly transcripts: Map<string, ChatMessageData[]>;
  /** События `mb.agent.events`, отданные вместе с публикациями в поток. */
  readonly agentEvents: AgentEvent[];
  /** Уведомления владельцу, отправленные через очередь `notify`. */
  readonly notifications: { notificationId: string; title: string; body: string }[];
  readonly taskQueue: string;
  /** Выполняет код; воркеры workflow и всех очередей инструментов уже работают в фоне. */
  run<T>(fn: () => Promise<T>): Promise<T>;
  /** Останавливает все воркеры и запускает новые — как перезапуск процессов воркеров. */
  restartWorkers(pauseMs?: number): Promise<void>;
  teardown(): Promise<void>;
}

export const DEFAULT_SETUP: RunSetup = {
  agent: { id: "supplier-monitor", version: 7 },
  model: { provider: "fake", id: "fake" },
  system: "Ты тестовый агент.",
  tools: [],
  limits: { maxSteps: 10, maxTokens: 100_000, timeoutMs: 60 * 60_000 },
};

export function tool(key: string, overrides: Partial<RunTool> = {}): RunTool {
  return { key, description: key, inputSchema: { type: "object" }, approval: "never", risk: "read", source: key.startsWith("mcp:") ? "mcp" : "registry", ...overrides };
}

export function reply(text: string, tokens = 10): ModelResponseData {
  return { text, toolCalls: [], finishReason: "stop", usage: { inputTokens: tokens, outputTokens: 0, totalTokens: tokens } };
}

export function callTools(calls: { id: string; tool: string; input?: unknown }[], tokens = 10): ModelResponseData {
  return {
    text: "",
    toolCalls: calls.map((c) => ({ id: c.id, tool: c.tool, input: c.input ?? {} })),
    finishReason: "tool-calls",
    usage: { inputTokens: tokens, outputTokens: 0, totalTokens: tokens },
  };
}

export function lastUserText(messages: readonly ChatMessageData[]): string {
  const m = [...messages].reverse().find((x) => x.role === "user");
  return m && m.role === "user" ? m.content : "";
}

// Из исходников (тесты) — `index.ts`, из сборки (скрипты записи историй) — `index.js`.
const workflowsPath = fileURLToPath(
  new URL(existsSync(fileURLToPath(new URL("../workflows/index.ts", import.meta.url))) ? "../workflows/index.ts" : "../workflows/index.js", import.meta.url),
);

const TEST_SEARCH_ATTRIBUTES = ["tenant", "owner", "kind", "status", "agent", "space"].map((name) =>
  defineSearchAttributeKey(name, SearchAttributeType.KEYWORD),
);

/** Окружение для тестов цикла агента: локальный сервер Temporal, подменённые модель и инструменты. */
export async function createAgentTestEnv(opts: AgentTestOptions): Promise<AgentTestEnv> {
  const env = await TestWorkflowEnvironment.createLocal({
    server: {
      searchAttributes: TEST_SEARCH_ATTRIBUTES,
      ...(opts.dynamicConfig?.length ? { extraArgs: opts.dynamicConfig.flatMap((v) => ["--dynamic-config-value", v]) } : {}),
    },
  });
  const published: StreamEventDraft[] = [];
  const modelCalls: AgentTestEnv["modelCalls"] = [];
  const toolCalls: AgentTestEnv["toolCalls"] = [];
  const prepareCalls: AgentTestEnv["prepareCalls"] = [];
  const taskQueue = `agent-test-${randomUUID().slice(0, 8)}`;
  const setup: RunSetup = { ...DEFAULT_SETUP, ...opts.setup, tools: opts.tools ?? opts.setup?.tools ?? [] };
  const transcripts = new Map<string, ChatMessageData[]>();
  const notifications: AgentTestEnv["notifications"] = [];
  const agentEvents: AgentEvent[] = [];

  const runActivities: RunActivities = {
    async prepareRun(input) {
      prepareCalls.push(input);
      const base = { ...setup, agent: { id: input.agentId, version: input.version } };
      return opts.onPrepare ? opts.onPrepare(input, base) : base;
    },
    async turnTools() {
      return [...(opts.turnTools ?? [])];
    },
    async publishStream(p) {
      published.push(...p.events);
      agentEvents.push(...(p.agentEvents ?? []));
    },
    async storeTranscript({ runId, messages }) {
      const ref = `blob://transcripts/${runId}/${transcripts.size}`;
      transcripts.set(ref, [...messages]);
      return ref;
    },
    async loadTranscript({ ref }) {
      return transcripts.get(ref) ?? [];
    },
    async currentAgentVersion() {
      return opts.currentAgentVersion?.() ?? null;
    },
    async finishRun() {},
    async confirmUpload(input) {
      return { path: "inbox/uploaded", result: input.result };
    },
  };
  let modelCall = 0;
  const modelActivities: ModelActivities = {
    async callModel(input) {
      modelCalls.push(input);
      return opts.model(input.request, modelCall++);
    },
  };
  const toolActs = {
    async executeTool(input: { tool: string; input: unknown; toolCallId: string }) {
      toolCalls.push({ tool: input.tool, input: input.input, toolCallId: input.toolCallId });
      return opts.executeTool ? opts.executeTool(input) : { ok: true as const, output: { ok: true } };
    },
  };

  const conn = env.nativeConnection;
  const createWorkers = () =>
    Promise.all([
      Worker.create({ connection: conn, taskQueue, workflowsPath }),
      Worker.create({ connection: conn, taskQueue: toolTaskQueue("system"), activities: runActivities }),
      Worker.create({ connection: conn, taskQueue: toolTaskQueue("llm"), activities: modelActivities }),
      ...(["mcp", "web-fetch", "docs", "space", "device"] as const).map((q) =>
        Worker.create({ connection: conn, taskQueue: toolTaskQueue(q), activities: toolActs }),
      ),
      Worker.create({
        connection: conn,
        taskQueue: toolTaskQueue("notify"),
        activities: {
          async notifyOwner(n: { notificationId: string; title: string; body: string }) {
            notifications.push(n);
            return { delivered: "client" };
          },
        },
      }),
    ]);
  // Воркеры работают в фоне всё время жизни окружения; `restartWorkers` имитирует перезапуск процессов.
  let workers = await createWorkers();
  let running = Promise.allSettled(workers.map((w) => w.run()));
  const stopWorkers = async () => {
    for (const w of workers) if (w.getState() === "RUNNING") w.shutdown();
    await running;
  };

  return {
    env,
    published,
    modelCalls,
    toolCalls,
    prepareCalls,
    transcripts,
    notifications,
    agentEvents,
    taskQueue,
    run: <T>(fn: () => Promise<T>): Promise<T> => fn(),
    async restartWorkers(pauseMs = 0) {
      await stopWorkers();
      if (pauseMs) await new Promise((r) => setTimeout(r, pauseMs));
      workers = await createWorkers();
      running = Promise.allSettled(workers.map((w) => w.run()));
    },
    async teardown() {
      await stopWorkers();
      await env.teardown();
    },
  };
}

/** Вход запуска для тестов. */
export function runInput(overrides: Partial<AgentRunInput> = {}): AgentRunInput {
  return {
    runId: `run-${randomUUID().slice(0, 8)}`,
    kind: "farm",
    tenant: "acme",
    userId: "user:42",
    agentId: "supplier-monitor",
    agentVersion: 7,
    task: "Проверь остаток A-1",
    ...overrides,
  };
}

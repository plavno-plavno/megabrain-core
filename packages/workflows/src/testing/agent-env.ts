import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { AgentEvent, ContextSearchHit, StreamEventDraft } from "@megabrain/contracts";
import type { ReportUsageResponse } from "@megabrain/contracts/cortex";
import { defineSearchAttributeKey, SearchAttributeType } from "@temporalio/common";
import { TestWorkflowEnvironment } from "@temporalio/testing";
import { Worker } from "@temporalio/worker";
import { toolTaskQueue } from "../agent/dispatch.js";
import type { SpaceThreadActivities } from "../space/space-thread-workflow.js";
import type { ModelActivities, RunActivities } from "../agent/agent-workflow.js";
import type { AgentRunInput, ChatMessageData, ModelResponseData, RunSetup, RunTool, StreamPublish, ToolOutcomeData } from "../agent/types.js";

/** Fake model step: response to a request (sees messages and tools). */
export type ModelScript = (request: Parameters<ModelActivities["callModel"]>[0]["request"], call: number) => ModelResponseData & { object?: unknown };

export interface AgentTestOptions {
  readonly dispatchSpaceAgentRun?: SpaceThreadActivities["dispatchSpaceAgentRun"];
  readonly setup?: Partial<RunSetup>;
  readonly tools?: readonly RunTool[];
  readonly turnTools?: readonly RunTool[];
  readonly model: ModelScript;
  /** Tool execution; defaults to `{ ok: true, output: { ok: true } }`. */
  readonly executeTool?: (input: {
    tool: string;
    input: unknown;
    toolCallId: string;
    spaceId?: string;
    threadId?: string;
    streamKey?: string;
  }) => Promise<ToolOutcomeData> | ToolOutcomeData;
  readonly currentAgentVersion?: () => number | null;
  /** `prepareRun` override (e.g., cortex failure for a new version). */
  readonly onPrepare?: (input: Parameters<RunActivities["prepareRun"]>[0], setup: RunSetup) => RunSetup | Promise<RunSetup>;
  /** `checkQuota` override for lightweight pre-turn quota tests (`preturn-lightweight-quota-v1`). */
  readonly onCheckQuota?: (input: Parameters<RunActivities["checkQuota"]>[0]) => Promise<{ quota?: RunSetup["quota"] }> | { quota?: RunSetup["quota"] };
  /** `reportRunUsage` override for quota accounting tests (defaults to `null`). */
  readonly onReportUsage?: (input: Parameters<RunActivities["reportRunUsage"]>[0]) => Promise<ReportUsageResponse | null> | ReportUsageResponse | null;
  /** Ambient context retrieval override for `retrieveContext` activity (defaults to empty hits). */
  readonly onRetrieveContext?: (input: {
    runId: string;
    query: string;
    threadId?: string;
    turnSeq?: number;
    limit?: number;
  }) => Promise<{ hits: ContextSearchHit[]; degraded: boolean; degradedReason?: string; containsSharedContext: boolean }>;
  /** Dynamic test server configuration, e.g., `limit.historyCount.suggestContinueAsNew=40`. */
  readonly dynamicConfig?: readonly string[];
}

export interface AgentTestEnv {
  readonly env: TestWorkflowEnvironment;
  readonly published: StreamEventDraft[];
  readonly streamPublishes: StreamPublish[];
  readonly modelCalls: Parameters<ModelActivities["callModel"]>[0][];
  readonly toolCalls: {
    tool: string;
    input: unknown;
    toolCallId: string;
    spaceId?: string;
    threadId?: string;
    streamKey?: string;
  }[];
  readonly prepareCalls: Parameters<RunActivities["prepareRun"]>[0][];
  readonly checkQuotaCalls: Parameters<RunActivities["checkQuota"]>[0][];
  readonly usageReports: Parameters<RunActivities["reportRunUsage"]>[0][];
  readonly transcripts: Map<string, ChatMessageData[]>;
  /** `mb.agent.events` events emitted alongside stream publications. */
  readonly agentEvents: AgentEvent[];
  /** Owner notifications sent via the `notify` queue. */
  readonly notifications: { notificationId: string; title: string; body: string }[];
  readonly taskQueue: string;
  /** Runs the code; workflow and all tool queue workers are already running in the background. */
  run<T>(fn: () => Promise<T>): Promise<T>;
  /** Stops all workers and starts new ones — simulating a worker process restart. */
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

// From source (tests) — `index.ts`, from build (history recording scripts) — `index.js`.
const workflowsPath = fileURLToPath(
  new URL(existsSync(fileURLToPath(new URL("../workflows/index.ts", import.meta.url))) ? "../workflows/index.ts" : "../workflows/index.js", import.meta.url),
);

const TEST_SEARCH_ATTRIBUTES = ["tenant", "owner", "kind", "status", "agent", "space"].map((name) =>
  defineSearchAttributeKey(name, SearchAttributeType.KEYWORD),
);

/** Environment for agent loop tests: local Temporal server, mocked model and tools. */
export async function createAgentTestEnv(opts: AgentTestOptions): Promise<AgentTestEnv> {
  const env = await TestWorkflowEnvironment.createLocal({
    server: {
      searchAttributes: TEST_SEARCH_ATTRIBUTES,
      ...(opts.dynamicConfig?.length ? { extraArgs: opts.dynamicConfig.flatMap((v) => ["--dynamic-config-value", v]) } : {}),
    },
  });
  const published: StreamEventDraft[] = [];
  const streamPublishes: StreamPublish[] = [];
  const modelCalls: AgentTestEnv["modelCalls"] = [];
  const toolCalls: AgentTestEnv["toolCalls"] = [];
  const prepareCalls: AgentTestEnv["prepareCalls"] = [];
  const checkQuotaCalls: AgentTestEnv["checkQuotaCalls"] = [];
  const usageReports: AgentTestEnv["usageReports"] = [];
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
    async checkQuota(input) {
      checkQuotaCalls.push(input);
      if (opts.onCheckQuota) return opts.onCheckQuota(input);
      return setup.quota ? { quota: setup.quota } : {};
    },
    async reportRunUsage(input) {
      usageReports.push(input);
      return opts.onReportUsage ? opts.onReportUsage(input) : null;
    },
    async turnTools() {
      return [...(opts.turnTools ?? [])];
    },
    async publishStream(p) {
      streamPublishes.push(p);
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
    async executeTool(input: {
      tool: string;
      input: unknown;
      toolCallId: string;
      spaceId?: string;
      threadId?: string;
      streamKey?: string;
    }) {
      toolCalls.push({
        tool: input.tool,
        input: input.input,
        toolCallId: input.toolCallId,
        ...(input.spaceId ? { spaceId: input.spaceId } : {}),
        ...(input.threadId ? { threadId: input.threadId } : {}),
        ...(input.streamKey ? { streamKey: input.streamKey } : {}),
      });
      return opts.executeTool ? opts.executeTool(input) : { ok: true as const, output: { ok: true } };
    },
  };

  const conn = env.nativeConnection;
  const createWorkers = () =>
    Promise.all([
      Worker.create({ connection: conn, taskQueue, workflowsPath }),
      Worker.create({ connection: conn, taskQueue: toolTaskQueue("system"), activities: { ...runActivities, ...toolActs, ...(opts.dispatchSpaceAgentRun ? { dispatchSpaceAgentRun: opts.dispatchSpaceAgentRun } : {}) } }),
      Worker.create({ connection: conn, taskQueue: toolTaskQueue("llm"), activities: { ...modelActivities, ...toolActs } }),
      ...(["mcp", "web-fetch", "docs", "device", "sandbox"] as const).map((q) =>
        Worker.create({ connection: conn, taskQueue: toolTaskQueue(q), activities: toolActs }),
      ),
      Worker.create({
        connection: conn,
        taskQueue: toolTaskQueue("space"),
        activities: {
          ...toolActs,
          async retrieveContext(input: { runId: string; query: string; threadId?: string; turnSeq?: number; limit?: number }) {
            return opts.onRetrieveContext
              ? opts.onRetrieveContext(input)
              : { hits: [], degraded: false, containsSharedContext: false };
          },
        },
      }),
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
  // Workers run in the background for the environment lifetime; `restartWorkers` simulates process restarts.
  let workers = await createWorkers();
  let running = Promise.allSettled(workers.map((w) => w.run()));
  const stopWorkers = async () => {
    for (const w of workers) if (w.getState() === "RUNNING") w.shutdown();
    await running;
  };

  return {
    env,
    published,
    streamPublishes,
    modelCalls,
    toolCalls,
    prepareCalls,
    checkQuotaCalls,
    usageReports,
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

/** Run input for tests. */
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

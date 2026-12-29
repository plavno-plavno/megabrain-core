import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { HistoryAndWorkflowId } from "@temporalio/client";
import { defineSearchAttributeKey, SearchAttributeType } from "@temporalio/common";
import { historyFromJSON } from "@temporalio/common/proto-utils";
import { TestWorkflowEnvironment } from "@temporalio/testing";
import { Worker } from "@temporalio/worker";
import { describe, expect, it } from "vitest";
import { toolTaskQueue } from "./agent/dispatch.js";
import { cancelSignal, snapshotQuery, userMessageSignal } from "./agent/messages.js";
import type { ContextEmbedActivities, ContextIngestActivities } from "./context/ingest-workflow.js";
import { ingestSourceWorkflowId, reindexContextWorkflowId } from "./context/ingest-workflow.js";
import { spaceThreadWorkflowId, threadMessageSignal, type SpaceThreadActivities } from "./space/space-thread-workflow.js";
import { createAgentTestEnv, reply, runInput, tool } from "./testing/agent-env.js";

// Replay check for saved histories (design, decision 13). Rules for modifying loop code and how
// to record new histories — docs/workflow-versioning.md. Test fails on an incompatible change.
// Every history in test-histories/<workflow type>/ must replay with the current code without mismatches.
const historiesDir = fileURLToPath(new URL("../test-histories/", import.meta.url));
const workflowsPath = fileURLToPath(new URL("./workflows/index.ts", import.meta.url));

async function loadHistories(): Promise<HistoryAndWorkflowId[]> {
  const result: HistoryAndWorkflowId[] = [];
  for (const type of await readdir(historiesDir, { withFileTypes: true })) {
    if (!type.isDirectory()) continue;
    for (const file of await readdir(`${historiesDir}${type.name}`)) {
      if (!file.endsWith(".json")) continue;
      const history = historyFromJSON(JSON.parse(await readFile(`${historiesDir}${type.name}/${file}`, "utf8")));
      // Filename is the original workflow ID (encodeURIComponent): code may depend on the ID, so replay must use it.
      result.push({ workflowId: decodeURIComponent(file.slice(0, -".json".length)), history });
    }
  }
  return result;
}

describe("workflows: воспроизведение сохранённых историй", () => {
  it("каждая сохранённая история воспроизводится текущим кодом", async () => {
    const histories = await loadHistories();
    expect(histories.length).toBeGreaterThan(0);
    const failures: string[] = [];
    for await (const result of Worker.runReplayHistories({ workflowsPath }, histories)) {
      if (result.error) failures.push(`${result.workflowId}: ${result.error.message}`);
    }
    expect(failures).toEqual([]);
  }, 120_000);

  it("ingestSourceWorkflow и spaceThreadWorkflow детерминированно воспроизводятся через Worker.runReplayHistory (Stage 2)", async () => {
    const env = await TestWorkflowEnvironment.createLocal({
      server: {
        searchAttributes: ["tenant", "owner", "kind", "status", "agent", "space"].map((name) =>
          defineSearchAttributeKey(name, SearchAttributeType.KEYWORD),
        ),
      },
    });
    try {
      const wfQueue = `replay-stage2-${randomUUID().slice(0, 8)}`;
      const spaceIngestActs: ContextIngestActivities = {
        async extractAndChunkSource(input) {
          return {
            skipped: false,
            sha256: input.sha256 ?? "a".repeat(64),
            versionId: input.versionId ?? "v1",
            title: "memo.md",
            chunks: [
              {
                chunkIndex: 0,
                parentId: "sec:0",
                modality: "text",
                title: "memo.md",
                sectionPath: "Введение",
                body: "Тестовый текст",
                embeddingInput: "[Контекст: Space]\nТестовый текст",
                anchor: { kind: "doc", heading: "Введение" },
              },
            ],
          };
        },
        async commitIndexedChunks(input) {
          return { chunkCount: input.chunks.length };
        },
        async markIndexFailed() {},
        async cleanupStagingObjects() {},
        async deleteIndexedSource() {},
        async ensureGenerationIndex() {},
        async listTenantSources() {
          return [];
        },
        async listReadySourcesCursor(input) {
          if (input.cursor) return { items: [], nextCursor: null };
          return {
            items: [
              { scope: "shared:spc_1", sourceKind: "file", sourceId: "docs/memo.md", versionId: "v1", sha256: "a".repeat(64) },
            ],
            nextCursor: null,
          };
        },
        async activateGeneration() {
          return { previousGeneration: 0 };
        },
      };
      const embedActs: ContextEmbedActivities = {
        async embedTexts() {
          return { enabled: false, embeddings: [], model: "lexical", dimensions: 0, generation: 0 };
        },
      };
      const threadActs: SpaceThreadActivities = {
        async dispatchSpaceAgentRun() {
          return { runId: "r-1", agentId: "a-1", agentVersion: 1, agentTitle: "Agent" };
        },
        async publishStream() {},
        async storeTranscript() {
          return "blob://t/1";
        },
        async loadTranscript() {
          return [];
        },
        async scheduleThreadSummary() {},
      };

      const wfWorker = await Worker.create({ connection: env.nativeConnection, namespace: env.namespace, taskQueue: wfQueue, workflowsPath });
      const spaceWorker = await Worker.create({ connection: env.nativeConnection, namespace: env.namespace, taskQueue: toolTaskQueue("space"), activities: spaceIngestActs });
      const embedWorker = await Worker.create({ connection: env.nativeConnection, namespace: env.namespace, taskQueue: toolTaskQueue("embed"), activities: embedActs });
      const sysWorker = await Worker.create({ connection: env.nativeConnection, namespace: env.namespace, taskQueue: toolTaskQueue("system"), activities: threadActs });

      let ingestId = "";
      let reindexId = "";
      let threadId = "";
      let ingestHistory;
      let reindexHistory;
      let threadHistory;
      await wfWorker.runUntil(() =>
        spaceWorker.runUntil(() =>
          embedWorker.runUntil(() =>
            sysWorker.runUntil(async () => {
              ingestId = ingestSourceWorkflowId("acme", "shared:spc_1", "docs/memo.md", `v1-${randomUUID().slice(0, 6)}`);
              const ingestHandle = await env.client.workflow.start("ingestSourceWorkflow", {
                workflowId: ingestId,
                taskQueue: wfQueue,
                args: [
                  {
                    event: "file.upserted",
                    tenant: "acme",
                    scope: "shared:spc_1",
                    sourceKind: "file",
                    sourceId: "docs/memo.md",
                    versionId: "v1",
                    sha256: "a".repeat(64),
                  },
                ],
              });
              await ingestHandle.result();
              ingestHistory = await ingestHandle.fetchHistory();

              reindexId = `${reindexContextWorkflowId("acme", 2)}-replay-${randomUUID().slice(0, 6)}`;
              const reindexHandle = await env.client.workflow.start("reindexContextWorkflow", {
                workflowId: reindexId,
                taskQueue: wfQueue,
                args: [{ tenant: "acme", generation: 2, dimensions: 64, model: "bge-m3", concurrency: 2 }],
              });
              await reindexHandle.result();
              reindexHistory = await reindexHandle.fetchHistory();

              threadId = spaceThreadWorkflowId("acme", "spc_1", `thr-replay-${randomUUID().slice(0, 6)}`);
              const threadHandle = await env.client.workflow.start("spaceThreadWorkflow", {
                workflowId: threadId,
                taskQueue: wfQueue,
                args: [{ tenant: "acme", spaceId: "spc_1", threadId: "thr-replay", title: "#replay", createdBy: "user:1" }],
              });
              await threadHandle.signal(threadMessageSignal, {
                clientMessageId: "m-1",
                userId: "user:1",
                userName: "Елена",
                text: "Привет!",
              });
              await threadHandle.signal(cancelSignal, { reason: "done" });
              await threadHandle.result();
              threadHistory = await threadHandle.fetchHistory();
            }),
          ),
        ),
      );

      expect(ingestHistory).toBeDefined();
      expect(reindexHistory).toBeDefined();
      expect(threadHistory).toBeDefined();
      await expect(Worker.runReplayHistory({ workflowsPath }, ingestHistory!, ingestId)).resolves.toBeUndefined();
      await expect(Worker.runReplayHistory({ workflowsPath }, reindexHistory!, reindexId)).resolves.toBeUndefined();
      await expect(Worker.runReplayHistory({ workflowsPath }, threadHistory!, threadId)).resolves.toBeUndefined();
    } finally {
      await env.teardown();
    }
  }, 120_000);

  it("post-patch agentWorkflow (preturn-lightweight-quota-v1 + preturn-parallel-v1) детерминированно воспроизводится", async () => {
    const agentEnv = await createAgentTestEnv({
      setup: {
        quota: {
          remainingUnits: 500,
          limitingScope: "user",
          limitingWindow: "session",
          resetsAt: "2026-12-18T12:00:00.000Z",
          weights: { input: 0.25, cachedInput: 0.05, output: 1, modelMultiplier: 1 },
        },
      },
      tools: [tool("context.search@1")],
      onRetrieveContext: async () => ({ hits: [], degraded: false, containsSharedContext: false }),
      onReportUsage: () => ({ unitsCharged: 10, exhausted: false }),
      model: (_req, call) => reply(`postpatch-${call}`),
    });

    try {
      const wfId = `harness/acme/user:postpatch-${randomUUID().slice(0, 6)}`;
      let history;
      await agentEnv.run(async () => {
        const handle = await agentEnv.env.client.workflow.start("agentWorkflow", {
          taskQueue: agentEnv.taskQueue,
          workflowId: wfId,
          args: [runInput({ runId: wfId, kind: "harness", agentId: "harness", task: undefined })],
        });
        for (let i = 0; i < 200; i += 1) {
          const s = await handle.query(snapshotQuery);
          if (s.ready && s.status === "idle") break;
          await new Promise((r) => setTimeout(r, 25));
        }
        await handle.signal(userMessageSignal, { clientMessageId: "pp-1", text: "Проверь статус" });
        for (let i = 0; i < 200; i += 1) {
          if (agentEnv.published.some((e) => e.type === "assistant.message")) break;
          await new Promise((r) => setTimeout(r, 25));
        }
        await handle.signal(cancelSignal, { reason: "done" });
        await handle.result();
        history = await handle.fetchHistory();
      });

      expect(history).toBeDefined();
      await expect(Worker.runReplayHistory({ workflowsPath }, history!, wfId)).resolves.toBeUndefined();
    } finally {
      await agentEnv.teardown();
    }
  }, 120_000);
});

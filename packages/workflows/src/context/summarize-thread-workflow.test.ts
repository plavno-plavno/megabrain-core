import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { TestWorkflowEnvironment } from "@temporalio/testing";
import { Worker } from "@temporalio/worker";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { toolTaskQueue } from "../agent/dispatch.js";
import type { ContextEmbedActivities, ContextIngestActivities } from "./ingest-workflow.js";
import {
  summarizeThreadWorkflowId,
  type SummarizeThreadResult,
  type ThreadSummaryLlmActivities,
  type ThreadSummarySpaceActivities,
} from "./summarize-thread-workflow.js";

const workflowsPath = fileURLToPath(new URL("../workflows/index.ts", import.meta.url));

describe("summarizeThreadWorkflow (space-context-stage-2)", () => {
  let env: TestWorkflowEnvironment;

  beforeAll(async () => {
    env = await TestWorkflowEnvironment.createLocal();
  }, 60_000);

  afterAll(async () => {
    await env?.teardown();
  });

  it("Дистилляция длинного треда в контекст Space (distill -> merge -> embed -> commit) и мягкий пропуск при недоступной LLM", async () => {
    const committed: Array<{ sourceKind: string; sourceId: string; originThreadId?: string; modalities: string[] }> = [];

    const llmActs: ThreadSummaryLlmActivities = {
      async distillThreadMessages(input) {
        if (input.threadId === "offline-llm") {
          return { status: "skipped", reason: "llm_not_configured", items: [] };
        }
        return {
          status: "ok",
          items: [
            {
              kind: "decision",
              title: "Согласована скидка 7%",
              body: "CFO подтвердил скидку 7% при 100% предоплате.",
              messageId: "m-2",
              seq: 2,
              windowId: `window:${input.fromSeq}-${input.toSeq}`,
            },
          ],
        };
      },
    };

    const spaceActs: ThreadSummarySpaceActivities & Pick<ContextIngestActivities, "ensureGenerationIndex" | "commitIndexedChunks"> = {
      async mergeAndChunkThreadSummary(input) {
        return {
          skipped: false,
          sha256: "a".repeat(64),
          versionId: `seq-${input.lastSeq}`,
          title: input.threadTitle,
          totalItems: input.newItems.length,
          chunks: input.newItems.map((it, idx) => ({
            chunkIndex: idx,
            parentId: it.windowId,
            modality: "summary",
            title: input.threadTitle,
            sectionPath: `${input.threadTitle} · Решение`,
            body: `${it.title}\n${it.body}`,
            embeddingInput: `[Контекст: Пространство ${input.spaceId} | Файл: thread:${input.threadId}]\n${it.title}\n${it.body}`,
            anchor: { kind: "message", threadId: input.threadId, messageId: it.messageId, seq: it.seq },
          })),
        };
      },
      async ensureGenerationIndex() {},
      async commitIndexedChunks(input) {
        committed.push({
          sourceKind: input.sourceKind,
          sourceId: input.sourceId,
          ...(input.originThreadId ? { originThreadId: input.originThreadId } : {}),
          modalities: input.chunks.map((c) => c.modality),
        });
        return { chunkCount: input.chunks.length };
      },
    };

    const embedActs: ContextEmbedActivities = {
      async embedTexts(input) {
        return {
          enabled: true,
          embeddings: input.texts.map(() => new Array<number>(64).fill(0.1)),
          model: "bge-m3",
          dimensions: 64,
          generation: 1,
        };
      },
    };

    const wfQueue = `thread-sum-wf-${randomUUID().slice(0, 8)}`;
    const wfWorker = await Worker.create({ connection: env.nativeConnection, namespace: env.namespace, taskQueue: wfQueue, workflowsPath });
    const llmWorker = await Worker.create({ connection: env.nativeConnection, namespace: env.namespace, taskQueue: toolTaskQueue("llm"), activities: llmActs });
    const spaceWorker = await Worker.create({ connection: env.nativeConnection, namespace: env.namespace, taskQueue: toolTaskQueue("space"), activities: spaceActs });
    const embedWorker = await Worker.create({ connection: env.nativeConnection, namespace: env.namespace, taskQueue: toolTaskQueue("embed"), activities: embedActs });

    await wfWorker.runUntil(() =>
      llmWorker.runUntil(() =>
        spaceWorker.runUntil(() =>
          embedWorker.runUntil(async () => {
            const okRes = (await env.client.workflow.execute("summarizeThreadWorkflow", {
              workflowId: `${summarizeThreadWorkflowId("acme", "spc_1", "pricing", 12)}-${randomUUID().slice(0, 6)}`,
              taskQueue: wfQueue,
              args: [
                {
                  tenant: "acme",
                  spaceId: "spc_1",
                  threadId: "pricing",
                  threadTitle: "#pricing",
                  fromSeq: 1,
                  toSeq: 12,
                  messages: [
                    { id: "m-2", seq: 2, role: "user", authorName: "CFO", text: "Согласую скидку 7%", ts: "2026-12-14T10:00:00Z" },
                  ],
                },
              ],
            })) as SummarizeThreadResult;
            expect(okRes).toEqual({ status: "ready", itemCount: 1, chunkCount: 1 });

            const skipRes = (await env.client.workflow.execute("summarizeThreadWorkflow", {
              workflowId: `${summarizeThreadWorkflowId("acme", "spc_1", "offline-llm", 5)}-${randomUUID().slice(0, 6)}`,
              taskQueue: wfQueue,
              args: [
                {
                  tenant: "acme",
                  spaceId: "spc_1",
                  threadId: "offline-llm",
                  threadTitle: "#offline",
                  fromSeq: 1,
                  toSeq: 5,
                  messages: [
                    { id: "m-1", seq: 1, role: "user", authorName: "Елена", text: "Тест", ts: "2026-12-14T10:00:00Z" },
                  ],
                },
              ],
            })) as SummarizeThreadResult;
            expect(skipRes).toEqual({ status: "skipped", itemCount: 0, chunkCount: 0, reason: "llm_not_configured" });
          }),
        ),
      ),
    );

    expect(committed).toEqual([
      {
        sourceKind: "thread",
        sourceId: "thread:pricing",
        originThreadId: "pricing",
        modalities: ["summary"],
      },
    ]);
  }, 60_000);
});

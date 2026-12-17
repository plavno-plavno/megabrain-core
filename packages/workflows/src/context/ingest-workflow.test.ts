import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { SpaceEvent } from "@megabrain/contracts";
import { TestWorkflowEnvironment } from "@temporalio/testing";
import { Worker } from "@temporalio/worker";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { toolTaskQueue } from "../agent/dispatch.js";
import {
  ingestSourceWorkflowId,
  reindexContextWorkflowId,
  type ContextEmbedActivities,
  type ContextIngestActivities,
  type ContextVisionActivities,
  type IngestSourceResult,
  type ReindexContextResult,
} from "./ingest-workflow.js";

const workflowsPath = fileURLToPath(new URL("../workflows/index.ts", import.meta.url));

function basisVec(dims: number, seed: number): number[] {
  const v = new Array<number>(dims).fill(0);
  v[seed % dims] = 1;
  return v;
}

describe("context-ingestion: ingestSourceWorkflow & reindexContextWorkflow (Task 3.5)", () => {
  let env: TestWorkflowEnvironment;

  beforeAll(async () => {
    env = await TestWorkflowEnvironment.createLocal();
  }, 60_000);

  afterAll(async () => {
    await env?.teardown();
  });

  async function withWorkers(
    spaceActivities: ContextIngestActivities,
    embedActivities: ContextEmbedActivities,
    fn: (wfQueue: string) => Promise<void>,
    visionActivities?: ContextVisionActivities,
  ) {
    const wfQueue = `ctx-wf-${randomUUID().slice(0, 8)}`;
    const wfWorker = await Worker.create({
      connection: env.nativeConnection,
      namespace: env.namespace,
      taskQueue: wfQueue,
      workflowsPath,
    });
    const spaceWorker = await Worker.create({
      connection: env.nativeConnection,
      namespace: env.namespace,
      taskQueue: toolTaskQueue("space"),
      activities: spaceActivities,
    });
    const embedWorker = await Worker.create({
      connection: env.nativeConnection,
      namespace: env.namespace,
      taskQueue: toolTaskQueue("embed"),
      activities: embedActivities,
    });
    if (visionActivities) {
      const docsWorker = await Worker.create({
        connection: env.nativeConnection,
        namespace: env.namespace,
        taskQueue: toolTaskQueue("docs"),
        activities: visionActivities,
      });
      await wfWorker.runUntil(() =>
        spaceWorker.runUntil(() => embedWorker.runUntil(() => docsWorker.runUntil(() => fn(wfQueue)))),
      );
      return;
    }
    await wfWorker.runUntil(() => spaceWorker.runUntil(() => embedWorker.runUntil(() => fn(wfQueue))));
  }

  it("indexes PDF successfully, deduplicates by sha256, and records failed status on extract error", async () => {
    const indexedShas = new Map<string, string>();
    const committedCalls: Array<{ sourceId: string; embedGeneration: number; chunkCount: number; originThreadId?: string }> = [];
    const failedCalls: Array<{ sourceId: string; error: string }> = [];
    const ensuredIndexes: Array<{ generation: number; dims: number }> = [];
    let embedCalls = 0;

    const spaceActivities: ContextIngestActivities = {
      async extractAndChunkSource(input) {
        if (input.sourceId === "inbox/corrupt.pdf") {
          throw new Error("PDF header is corrupted");
        }
        const key = `${input.tenant}:${input.scope}:${input.sourceId}`;
        if (!input.force && input.sha256 && indexedShas.get(key) === input.sha256) {
          return {
            skipped: true,
            reason: "sha256_unchanged",
            sha256: input.sha256,
            versionId: input.versionId ?? "v1",
            title: "contract.pdf",
            chunks: [],
          };
        }
        return {
          skipped: false,
          sha256: input.sha256 ?? "a".repeat(64),
          versionId: input.versionId ?? "v1",
          title: "contract.pdf",
          ...(input.originThreadId ? { originThreadId: input.originThreadId } : {}),
          chunks: [
            {
              chunkIndex: 0,
              parentId: "page:1",
              modality: "text",
              title: "contract.pdf",
              sectionPath: "Стр. 1",
              body: "Договор № 2026-481 с ООО Ромашка",
              embeddingInput: "[Контекст: Q4 | Файл: inbox/contract.pdf | Стр. 1]\nДоговор № 2026-481 с ООО Ромашка",
              anchor: { kind: "pdf", page: 1, quote: "Договор № 2026-481" },
            },
            {
              chunkIndex: 1,
              parentId: "page:2",
              modality: "text",
              title: "contract.pdf",
              sectionPath: "Стр. 2",
              body: "Скидка 7% при полной предоплате",
              embeddingInput: "[Контекст: Q4 | Файл: inbox/contract.pdf | Стр. 2]\nСкидка 7% при полной предоплате",
              anchor: { kind: "pdf", page: 2, quote: "Скидка 7%" },
            },
          ],
        };
      },
      async commitIndexedChunks(input) {
        indexedShas.set(`${input.tenant}:${input.scope}:${input.sourceId}`, input.sha256);
        committedCalls.push({
          sourceId: input.sourceId,
          embedGeneration: input.embedGeneration,
          chunkCount: input.chunks.length,
          ...(input.originThreadId ? { originThreadId: input.originThreadId } : {}),
        });
        return { chunkCount: input.chunks.length };
      },
      async markIndexFailed(input) {
        failedCalls.push({ sourceId: input.sourceId, error: input.error });
      },
      async deleteIndexedSource() {},
      async ensureGenerationIndex(input) {
        ensuredIndexes.push(input);
      },
      async listTenantSources() {
        return [];
      },
      async activateGeneration() {
        return { previousGeneration: 0 };
      },
    };

    const embedActivities: ContextEmbedActivities = {
      async embedTexts(input) {
        embedCalls += 1;
        return {
          enabled: true,
          embeddings: input.texts.map((_, i) => basisVec(128, i + 1)),
          model: "bge-m3",
          dimensions: 128,
          generation: 1,
        };
      },
    };

    await withWorkers(spaceActivities, embedActivities, async (wfQueue) => {
      // 1. First PDF ingestion succeeds
      const res1 = (await env.client.workflow.execute("ingestSourceWorkflow", {
        workflowId: ingestSourceWorkflowId("acme", "shared:spc_1", "inbox/contract.pdf", `v1-${randomUUID().slice(0, 6)}`),
        taskQueue: wfQueue,
        args: [
          {
            event: "file.upserted",
            tenant: "acme",
            scope: "shared:spc_1",
            sourceKind: "file",
            sourceId: "inbox/contract.pdf",
            versionId: "v1",
            sha256: "a".repeat(64),
            originThreadId: "pricing",
          },
        ],
      })) as IngestSourceResult;

      expect(res1).toEqual({ status: "ready", chunkCount: 2, generation: 1 });
      expect(embedCalls).toBe(1);
      expect(ensuredIndexes).toEqual([{ generation: 1, dims: 128 }]);
      expect(committedCalls[0]).toMatchObject({ sourceId: "inbox/contract.pdf", chunkCount: 2, originThreadId: "pricing" });

      // 2. Duplicate sha256 skips embedding and commit
      const res2 = (await env.client.workflow.execute("ingestSourceWorkflow", {
        workflowId: ingestSourceWorkflowId("acme", "shared:spc_1", "inbox/contract.pdf", `v2-${randomUUID().slice(0, 6)}`),
        taskQueue: wfQueue,
        args: [
          {
            event: "file.upserted",
            tenant: "acme",
            scope: "shared:spc_1",
            sourceKind: "file",
            sourceId: "inbox/contract.pdf",
            versionId: "v2",
            sha256: "a".repeat(64),
          },
        ],
      })) as IngestSourceResult;

      expect(res2).toEqual({ status: "skipped", chunkCount: 0 });
      expect(embedCalls).toBe(1);

      // 3. Corrupted PDF transitions cleanly to failed status
      const res3 = (await env.client.workflow.execute("ingestSourceWorkflow", {
        workflowId: ingestSourceWorkflowId("acme", "shared:spc_1", "inbox/corrupt.pdf", `v1-${randomUUID().slice(0, 6)}`),
        taskQueue: wfQueue,
        args: [
          {
            event: "file.upserted",
            tenant: "acme",
            scope: "shared:spc_1",
            sourceKind: "file",
            sourceId: "inbox/corrupt.pdf",
            versionId: "v1",
            sha256: "b".repeat(64),
          },
        ],
      })) as IngestSourceResult;

      expect(res3.status).toBe("failed");
      expect(failedCalls).toHaveLength(1);
      expect(failedCalls[0]?.sourceId).toBe("inbox/corrupt.pdf");
    });
  }, 60_000);

  it("commits lexical-only chunks when embedding model is disabled (enabled: false)", async () => {
    const committed: Array<{ embedModel: string; embedDims: number; embeddings: Array<number[] | null> }> = [];
    const spaceActivities: ContextIngestActivities = {
      async extractAndChunkSource() {
        return {
          skipped: false,
          sha256: "c".repeat(64),
          versionId: "v1",
          title: "memo.md",
          chunks: [
            {
              chunkIndex: 0,
              parentId: "sec:0",
              modality: "text",
              title: "memo.md",
              sectionPath: "Введение",
              body: "Лексический поиск работает без модели эмбеддингов",
              embeddingInput: "[Контекст: Space | Файл: docs/memo.md]\nЛексический поиск работает без модели эмбеддингов",
              anchor: { kind: "doc", heading: "Введение" },
            },
          ],
        };
      },
      async commitIndexedChunks(input) {
        committed.push({
          embedModel: input.embedModel,
          embedDims: input.embedDims,
          embeddings: input.chunks.map((c) => c.embedding),
        });
        return { chunkCount: input.chunks.length };
      },
      async markIndexFailed() {},
      async deleteIndexedSource() {},
      async ensureGenerationIndex() {},
      async listTenantSources() {
        return [];
      },
      async activateGeneration() {
        return { previousGeneration: 0 };
      },
    };
    const embedActivities: ContextEmbedActivities = {
      async embedTexts() {
        return { enabled: false, embeddings: [], model: "", dimensions: 0, generation: 0 };
      },
    };

    await withWorkers(spaceActivities, embedActivities, async (wfQueue) => {
      const res = (await env.client.workflow.execute("ingestSourceWorkflow", {
        workflowId: ingestSourceWorkflowId("acme", "shared:spc_1", "docs/memo.md", `v1-${randomUUID().slice(0, 6)}`),
        taskQueue: wfQueue,
        args: [
          {
            event: "file.upserted",
            tenant: "acme",
            scope: "shared:spc_1",
            sourceKind: "file",
            sourceId: "docs/memo.md",
            versionId: "v1",
          },
        ],
      })) as IngestSourceResult;

      expect(res).toEqual({ status: "ready", chunkCount: 1, generation: 0 });
      expect(committed).toEqual([{ embedModel: "lexical", embedDims: 0, embeddings: [null] }]);
    });
  }, 60_000);

  it("runs blue/green reindexContextWorkflow with concurrency 4 and activates generation only upon completion", async () => {
    const sources = Array.from({ length: 6 }, (_, i) => ({
      scope: "shared:spc_1",
      sourceKind: "file" as const,
      sourceId: `docs/file-${i + 1}.md`,
      versionId: "v1",
      sha256: String(i + 1).repeat(64).slice(0, 64),
    }));
    const replaceFlags: boolean[] = [];
    const activated: Array<{ generation: number; dims: number; model: string }> = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const spaceActivities: ContextIngestActivities = {
      async extractAndChunkSource(input) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 15));
        inFlight -= 1;
        return {
          skipped: false,
          sha256: input.sha256 ?? "f".repeat(64),
          versionId: input.versionId ?? "v1",
          title: input.sourceId,
          chunks: [
            {
              chunkIndex: 0,
              parentId: "sec:0",
              modality: "text",
              title: input.sourceId,
              sectionPath: "",
              body: `Текст документа ${input.sourceId}`,
              embeddingInput: `[Файл: ${input.sourceId}]\nТекст документа ${input.sourceId}`,
              anchor: { kind: "doc" },
            },
          ],
        };
      },
      async commitIndexedChunks(input) {
        replaceFlags.push(input.replaceOtherGenerations);
        return { chunkCount: input.chunks.length };
      },
      async markIndexFailed() {},
      async deleteIndexedSource() {},
      async ensureGenerationIndex() {},
      async listTenantSources() {
        return sources;
      },
      async activateGeneration(input) {
        activated.push({ generation: input.generation, dims: input.dims, model: input.model });
        return { previousGeneration: 1 };
      },
    };
    const embedActivities: ContextEmbedActivities = {
      async embedTexts(input) {
        return {
          enabled: true,
          embeddings: input.texts.map((_, i) => basisVec(3072, i + 5)),
          model: "text-embedding-3-large",
          dimensions: 3072,
          generation: 2,
        };
      },
    };

    await withWorkers(spaceActivities, embedActivities, async (wfQueue) => {
      const res = (await env.client.workflow.execute("reindexContextWorkflow", {
        workflowId: `${reindexContextWorkflowId("acme", 2)}-${randomUUID().slice(0, 6)}`,
        taskQueue: wfQueue,
        args: [{ tenant: "acme", generation: 2, dimensions: 3072, model: "text-embedding-3-large", concurrency: 4 }],
      })) as ReindexContextResult;

      expect(res).toEqual({
        tenant: "acme",
        generation: 2,
        processed: 6,
        failed: 0,
        activated: true,
      });
      expect(maxInFlight).toBeLessThanOrEqual(4);
      expect(replaceFlags).toEqual([false, false, false, false, false, false]);
      expect(activated).toEqual([{ generation: 2, dims: 3072, model: "text-embedding-3-large" }]);
    });
  }, 60_000);

  it("enforces .strict() SpaceEvent schema rejecting any document body leak", () => {
    const valid = SpaceEvent.safeParse({
      event: "file.upserted",
      id: "ev-1",
      tenant: "acme",
      scope: "shared:spc_1",
      at: new Date().toISOString(),
      sourceKind: "file",
      sourceId: "inbox/offer.pdf",
      versionId: "v1",
      sha256: "a".repeat(64),
    });
    expect(valid.success).toBe(true);

    const leaked = SpaceEvent.safeParse({
      event: "file.upserted",
      id: "ev-2",
      tenant: "acme",
      scope: "shared:spc_1",
      at: new Date().toISOString(),
      sourceKind: "file",
      sourceId: "inbox/offer.pdf",
      versionId: "v1",
      sha256: "a".repeat(64),
      body: "SECRET TEXT MUST NEVER BE IN REDPANDA",
    });
    expect(leaked.success).toBe(false);
  });

  it("runs extractVisionBlocks on tools-docs under patched('context-vision-v1') and degrades cleanly when vision is skipped", async () => {
    const committed: Array<{ sourceId: string; sourceKind: string; modalities: string[] }> = [];
    let visionCalls = 0;

    const spaceActivities: ContextIngestActivities = {
      async extractAndChunkSource(input) {
        return {
          skipped: false,
          sha256: input.sha256 ?? "d".repeat(64),
          versionId: input.versionId ?? "v1",
          title: input.sourceId.split("/").pop() ?? input.sourceId,
          chunks: [],
          needsVision: { kind: "image", mediaType: "image/png" },
        };
      },
      async commitIndexedChunks(input) {
        committed.push({
          sourceId: input.sourceId,
          sourceKind: input.sourceKind,
          modalities: input.chunks.map((c) => c.modality),
        });
        return { chunkCount: input.chunks.length };
      },
      async markIndexFailed() {},
      async deleteIndexedSource() {},
      async ensureGenerationIndex() {},
      async listTenantSources() {
        return [];
      },
      async activateGeneration() {
        return { previousGeneration: 0 };
      },
    };
    const embedActivities: ContextEmbedActivities = {
      async embedTexts(input) {
        return {
          enabled: true,
          embeddings: input.texts.map((_, i) => basisVec(128, i + 1)),
          model: "bge-m3",
          dimensions: 128,
          generation: 1,
        };
      },
    };
    const visionActivities: ContextVisionActivities = {
      async extractVisionBlocks(input) {
        visionCalls += 1;
        if (input.sourceId === "inbox/no-vlm.png") {
          return { status: "skipped", reason: "vision_not_configured", title: "no-vlm.png", chunks: [] };
        }
        return {
          status: "ok",
          title: "addendum-scan.png",
          chunks: [
            {
              chunkIndex: 0,
              parentId: "img:r0",
              modality: "ocr",
              title: "addendum-scan.png",
              sectionPath: "Пункт 2",
              body: "Скидка 7% при предоплате",
              embeddingInput: "[Контекст: Space | Файл: inbox/addendum-scan.png]\nСкидка 7% при предоплате",
              anchor: { kind: "image", bbox: [0.1, 0.25, 0.85, 0.45], quote: "Скидка 7%" },
            },
          ],
        };
      },
    };

    await withWorkers(
      spaceActivities,
      embedActivities,
      async (wfQueue) => {
        const resOk = (await env.client.workflow.execute("ingestSourceWorkflow", {
          workflowId: ingestSourceWorkflowId("acme", "shared:spc_1", "inbox/addendum-scan.png", `v1-${randomUUID().slice(0, 6)}`),
          taskQueue: wfQueue,
          args: [
            {
              event: "file.upserted",
              tenant: "acme",
              scope: "shared:spc_1",
              sourceKind: "image",
              sourceId: "inbox/addendum-scan.png",
              versionId: "v1",
              sha256: "d".repeat(64),
              mediaType: "image/png",
            },
          ],
        })) as IngestSourceResult;
        expect(resOk).toEqual({ status: "ready", chunkCount: 1, generation: 1 });

        const resSkip = (await env.client.workflow.execute("ingestSourceWorkflow", {
          workflowId: ingestSourceWorkflowId("acme", "shared:spc_1", "inbox/no-vlm.png", `v1-${randomUUID().slice(0, 6)}`),
          taskQueue: wfQueue,
          args: [
            {
              event: "file.upserted",
              tenant: "acme",
              scope: "shared:spc_1",
              sourceKind: "image",
              sourceId: "inbox/no-vlm.png",
              versionId: "v1",
              sha256: "e".repeat(64),
              mediaType: "image/png",
            },
          ],
        })) as IngestSourceResult;
        expect(resSkip.status).toBe("ready");
        expect(resSkip.chunkCount).toBe(0);
      },
      visionActivities,
    );

    expect(visionCalls).toBe(2);
    expect(committed).toEqual([
      { sourceId: "inbox/addendum-scan.png", sourceKind: "image", modalities: ["ocr"] },
      { sourceId: "inbox/no-vlm.png", sourceKind: "image", modalities: [] },
    ]);
  }, 60_000);
});

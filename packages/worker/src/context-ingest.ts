/**
 * Context ingestion activities, VLM/OCR vision extraction, and Redpanda `mb.space.events` consumer
 * (`space-context-stage-1` + `space-context-stage-2`).
 */
import { createHash } from "node:crypto";
import { Consumer, stringDeserializers } from "@platformatic/kafka";
import type { Client } from "@temporalio/client";
import {
  extractVisionDocumentForContext,
  type ExecFileRunner,
  type VisionModelsResolver,
} from "@megabrain/activities";
import {
  ContextBlocksDocument,
  ContextTableSchemaDocument,
  ContextThreadSummaryDocument,
  ContextVisionDocument,
  isRasterImagePath,
  isTabularPath,
  SPACE_EVENTS_TOPIC,
  SpaceEvent,
  type IndexStatus,
} from "@megabrain/contracts";
import {
  chunkBlocksDocument,
  detectScannedPdfPages,
  exportSheetToParquet,
  extractDocumentBlocks,
  MAX_INDEX_TEXT_BYTES,
  mergeHybridPdfBlocks,
  parseTabularFile,
  profileTabularFile,
  tableSchemaDocumentToBlocks,
  tabularSheetParquetKey,
  threadSummaryDocumentToBlocks,
  truncateUtf8Bytes,
  visionDocumentToBlocks,
  type ContextStore,
  type ExecCommandRunner,
  type ObjectStore,
} from "@megabrain/space";
import type { SpaceActivityBus, WorkspaceSearchStore } from "@megabrain/stream";
import {
  ingestSourceWorkflowId,
  type ContextIngestActivities,
  type ContextVisionActivities,
  type ExtractedChunkPayload,
  type IngestSourceInput,
  type ThreadSummarySpaceActivities,
} from "@megabrain/workflows";
import { DEPLOYMENTS } from "./deployments.js";

function rawSpaceId(scope: string): string | undefined {
  return scope.startsWith("shared:") ? scope.slice("shared:".length) : undefined;
}

function scopeLabel(scope: string): string {
  if (scope.startsWith("shared:")) return `Пространство ${scope.slice("shared:".length)}`;
  if (scope.startsWith("personal:")) return "Личные файлы";
  if (scope.startsWith("dept:")) return `Отдел ${scope.slice("dept:".length)}`;
  if (scope.startsWith("company:")) return "Компания";
  return scope;
}

interface SafeParser<T> {
  safeParse(input: unknown): { readonly success: true; readonly data: T } | { readonly success: false };
}

async function readCachedJson<T>(
  objects: ObjectStore,
  key: string,
  schema: SafeParser<T>,
): Promise<T | undefined> {
  const obj = await objects.getOptional(key);
  if (!obj) return undefined;
  try {
    const parsed = schema.safeParse(JSON.parse(Buffer.from(obj.bytes).toString("utf8")));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function mapChunks(chunks: ReturnType<typeof chunkBlocksDocument>): ExtractedChunkPayload[] {
  return chunks.map((ch) => ({
    chunkIndex: ch.chunkIndex,
    parentId: ch.parentId,
    modality: ch.modality,
    title: ch.title,
    sectionPath: ch.sectionPath,
    body: ch.body,
    embeddingInput: ch.embeddingInput,
    anchor: ch.anchor,
  }));
}

async function stageChunksIfRequested(
  objects: ObjectStore,
  stagingKey: string | undefined,
  chunks: ExtractedChunkPayload[],
): Promise<{ chunks: ExtractedChunkPayload[]; stagingKey?: string; chunkCount?: number }> {
  if (!stagingKey) return { chunks };
  if (chunks.length === 0) return { chunks: [], chunkCount: 0 };
  await objects.put(stagingKey, Buffer.from(JSON.stringify(chunks), "utf8"), "application/json");
  return { chunks: [], stagingKey, chunkCount: chunks.length };
}

async function removeStagingKeysBestEffort(
  objects: ObjectStore,
  keys: readonly (string | undefined)[],
): Promise<void> {
  for (const key of keys) {
    if (!key) continue;
    await objects.remove(key).catch(() => undefined);
  }
}

export interface ContextIngestActivityDeps {
  readonly objects: ObjectStore;
  readonly contextStore?: ContextStore;
  readonly spaceActivity?: SpaceActivityBus;
  /** Optional DuckDB binary path / exec runner for `.derived/*.parquet` cache generation. */
  readonly duckdbBin?: string;
  readonly duckdbExecRunner?: ExecCommandRunner;
}

export interface ContextVisionActivityDeps {
  readonly objects: ObjectStore;
  readonly resolveVisionModels?: VisionModelsResolver;
  readonly workspaceSearch?: WorkspaceSearchStore;
  readonly execFile?: ExecFileRunner;
  readonly pdftoppmBin?: string;
  readonly maxScannedPages?: number;
}

async function emitIndexing(
  spaceActivity: SpaceActivityBus | undefined,
  tenant: string,
  scope: string,
  path: string,
  status: IndexStatus,
  error?: string,
): Promise<void> {
  const spaceId = rawSpaceId(scope);
  if (!spaceActivity || !spaceId) return;
  await spaceActivity
    .publish(tenant, spaceId, {
      type: "context.indexing",
      spaceId,
      path,
      status,
      ...(error ? { error } : {}),
    })
    .catch(() => undefined);
}

/**
 * Activities backing `ingestSourceWorkflow` and `reindexContextWorkflow` on the `tools-space` queue.
 * Reuses cached `.derived/{path}.blocks.json`, `.derived/{path}.vision.json`, and
 * `.derived/threads/{threadId}.summary.json` so reindexing never repeats VLM/LLM calls.
 */
export function createContextIngestActivities(deps: ContextIngestActivityDeps): ContextIngestActivities {
  return {
    async extractAndChunkSource(input) {
      if (!deps.contextStore) {
        return {
          skipped: true,
          reason: "context_store_not_configured",
          sha256: input.sha256 ?? "",
          versionId: input.versionId ?? "v1",
          title: input.sourceId.split("/").pop() ?? input.sourceId,
          chunks: [],
        };
      }

      // Thread summary reindex path (reuses cached `.derived/threads/{threadId}.summary.json` without calling LLM).
      if (input.sourceKind === "thread") {
        const threadId = input.sourceId.startsWith("thread:") ? input.sourceId.slice("thread:".length) : input.sourceId;
        const summaryKey = deps.objects.key(input.tenant, input.scope, `.derived/threads/${threadId}.summary.json`);
        const cachedSummary = await readCachedJson(deps.objects, summaryKey, ContextThreadSummaryDocument);
        if (!cachedSummary || cachedSummary.items.length === 0) {
          return {
            skipped: true,
            reason: "thread_summary_missing",
            sha256: input.sha256 ?? "",
            versionId: input.versionId ?? "seq-0",
            title: input.sourceId,
            ...(input.originThreadId ? { originThreadId: input.originThreadId } : {}),
            chunks: [],
          };
        }
        const sha256 =
          input.sha256 ??
          createHash("sha256").update(JSON.stringify(cachedSummary.items)).digest("hex");
        const blocks = threadSummaryDocumentToBlocks(cachedSummary);
        const title = cachedSummary.threadTitle.trim() || `#${threadId}`;
        const chunks = chunkBlocksDocument(
          {
            version: 1,
            path: input.sourceId,
            mediaType: "application/json",
            sha256,
            blocks,
          },
          {
            title,
            scopeLabel: scopeLabel(input.scope),
            modality: "summary",
          },
        );
        const staged = await stageChunksIfRequested(deps.objects, input.stagingKey, mapChunks(chunks));
        return {
          skipped: false,
          sha256,
          versionId: `seq-${cachedSummary.lastSeq}`,
          title,
          originThreadId: cachedSummary.threadId,
          ...staged,
        };
      }

      if (!input.force && input.sha256) {
        const existing = await deps.contextStore.getSourceStatus(input.tenant, input.scope, input.sourceKind, input.sourceId);
        if (existing && existing.status === "ready" && existing.sha256 === input.sha256) {
          return {
            skipped: true,
            reason: "sha256_unchanged",
            sha256: input.sha256,
            versionId: input.versionId ?? existing.versionId ?? "v1",
            title: existing.title || input.sourceId,
            ...(existing.originThreadId ? { originThreadId: existing.originThreadId } : {}),
            chunks: [],
          };
        }
      }

      const fallbackTitle = input.sourceId.split("/").pop() ?? input.sourceId;
      const blocksKey = deps.objects.key(input.tenant, input.scope, `.derived/${input.sourceId}.blocks.json`);
      const visionKey = deps.objects.key(input.tenant, input.scope, `.derived/${input.sourceId}.vision.json`);
      const schemaKey = deps.objects.key(input.tenant, input.scope, `.derived/${input.sourceId}.schema.json`);
      const isTabular = input.sourceKind === "table" || isTabularPath(input.sourceId);

      // Blue/green reindex fast-path: reuse `.derived/{sourceId}.schema.json` (tabular) or `.blocks.json` without re-parsing/VLM.
      if (input.force && input.sha256) {
        if (isTabular) {
          const cachedSchema = await readCachedJson(deps.objects, schemaKey, ContextTableSchemaDocument);
          if (cachedSchema && cachedSchema.sha256 === input.sha256) {
            const blocks = tableSchemaDocumentToBlocks(cachedSchema);
            const blocksDoc = {
              version: 1 as const,
              path: input.sourceId,
              mediaType: input.mediaType ?? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
              sha256: input.sha256,
              blocks,
            };
            const chunks = chunkBlocksDocument(blocksDoc, {
              title: fallbackTitle,
              scopeLabel: scopeLabel(input.scope),
              modality: "table_schema",
            });
            const staged = await stageChunksIfRequested(deps.objects, input.stagingKey, mapChunks(chunks));
            return {
              skipped: false,
              sha256: input.sha256,
              versionId: input.versionId ?? "v1",
              title: fallbackTitle,
              ...(input.originThreadId ? { originThreadId: input.originThreadId } : {}),
              ...staged,
            };
          }
        }
        const cachedBlocks = await readCachedJson(deps.objects, blocksKey, ContextBlocksDocument);
        if (cachedBlocks && cachedBlocks.sha256 === input.sha256 && cachedBlocks.blocks.length > 0) {
          const chunks = chunkBlocksDocument(cachedBlocks, {
            title: fallbackTitle,
            scopeLabel: scopeLabel(input.scope),
          });
          const staged = await stageChunksIfRequested(deps.objects, input.stagingKey, mapChunks(chunks));
          return {
            skipped: false,
            sha256: input.sha256,
            versionId: input.versionId ?? "v1",
            title: fallbackTitle,
            ...(input.originThreadId ? { originThreadId: input.originThreadId } : {}),
            ...staged,
          };
        }
      }

      await deps.contextStore.upsertSourceStatus({
        tenant: input.tenant,
        scope: input.scope,
        sourceKind: input.sourceKind,
        sourceId: input.sourceId,
        versionId: input.versionId ?? "v1",
        ...(input.sha256 ? { sha256: input.sha256 } : {}),
        ...(input.originThreadId ? { originThreadId: input.originThreadId } : {}),
        title: fallbackTitle,
        status: "indexing",
      });
      await emitIndexing(deps.spaceActivity, input.tenant, input.scope, input.sourceId, "indexing");

      const objectKey = deps.objects.key(input.tenant, input.scope, input.sourceId);
      const requestedVersion =
        input.versionId && input.versionId !== "null" ? input.versionId : undefined;
      let obj = await deps.objects.getOptional(objectKey, requestedVersion);
      if (!obj && requestedVersion === "v1") {
        obj = await deps.objects.getOptional(objectKey);
      }
      if (!obj) {
        return {
          skipped: true,
          reason: "object_missing",
          sha256: input.sha256 ?? "",
          versionId: input.versionId ?? "v1",
          title: fallbackTitle,
          chunks: [],
        };
      }

      const resolvedVersionId =
        input.versionId && input.versionId !== "null"
          ? input.versionId
          : obj.versionId !== "null"
            ? obj.versionId
            : "v1";
      const bytes = obj.bytes;
      const sha256 = input.sha256 ?? createHash("sha256").update(bytes).digest("hex");
      const mediaType = input.mediaType ?? obj.mediaType ?? "application/octet-stream";

      // Tabular file path (`.xlsx`/`.csv`/`.tsv`): profile schema ONLY (`.derived/{path}.schema.json`, modality `table_schema`).
      if (isTabular && !input.sourceId.startsWith("dataset:")) {
        const cachedSchema = await readCachedJson(deps.objects, schemaKey, ContextTableSchemaDocument);
        let blocksDoc: ContextBlocksDocument;
        let derivedText: string;
        if (cachedSchema && cachedSchema.sha256 === sha256) {
          const blocks = tableSchemaDocumentToBlocks(cachedSchema);
          blocksDoc = {
            version: 1,
            path: input.sourceId,
            mediaType,
            sha256,
            blocks,
          };
          derivedText = truncateUtf8Bytes(blocks.map((b) => b.text).join("\n\n"), MAX_INDEX_TEXT_BYTES).text;
        } else {
          const profiled = await profileTabularFile({ path: input.sourceId, bytes, sha256, mediaType });
          blocksDoc = profiled.blocksDoc;
          derivedText = profiled.derivedText;
          await deps.objects
            .put(schemaKey, Buffer.from(JSON.stringify(profiled.schemaDoc), "utf8"), "application/json")
            .catch(() => undefined);
          // Best-effort `.derived/{path}.{sheetHash}.parquet` cache for DuckDB queries when DuckDB is available.
          if (deps.duckdbExecRunner || deps.duckdbBin || process.env.MB_DUCKDB_BIN) {
            try {
              const wb = await parseTabularFile(input.sourceId, bytes);
              for (const sheet of wb.sheets) {
                const parquet = await exportSheetToParquet(sheet, {
                  ...(deps.duckdbBin ? { duckdbBin: deps.duckdbBin } : {}),
                  ...(deps.duckdbExecRunner ? { execRunner: deps.duckdbExecRunner } : {}),
                });
                if (parquet && parquet.byteLength > 0) {
                  const pKey = deps.objects.key(input.tenant, input.scope, tabularSheetParquetKey(input.sourceId, sheet.name));
                  await deps.objects.put(pKey, parquet, "application/vnd.apache.parquet").catch(() => undefined);
                }
              }
            } catch {
              // Best-effort Parquet cache: never fail schema profiling.
            }
          }
        }
        await deps.objects
          .put(blocksKey, Buffer.from(JSON.stringify(blocksDoc), "utf8"), "application/json")
          .catch(() => undefined);
        if (derivedText.trim()) {
          const txtKey = deps.objects.key(input.tenant, input.scope, `.derived/${input.sourceId}.txt`);
          await deps.objects.put(txtKey, Buffer.from(derivedText, "utf8"), "text/plain").catch(() => undefined);
        }
        const chunks = chunkBlocksDocument(blocksDoc, {
          title: fallbackTitle,
          scopeLabel: scopeLabel(input.scope),
          modality: "table_schema",
        });
        const staged = await stageChunksIfRequested(deps.objects, input.stagingKey, mapChunks(chunks));
        return {
          skipped: false,
          sha256,
          versionId: resolvedVersionId,
          title: fallbackTitle,
          ...(input.originThreadId ? { originThreadId: input.originThreadId } : {}),
          ...staged,
        };
      }

      // Raster image path (`sourceKind === "image"` or raster path/MIME): check `.derived/{path}.vision.json` cache first.
      if (input.sourceKind === "image" || isRasterImagePath(input.sourceId, mediaType)) {
        const cachedVision = await readCachedJson(deps.objects, visionKey, ContextVisionDocument);
        if (cachedVision && cachedVision.sha256 === sha256) {
          const blocks = visionDocumentToBlocks(cachedVision);
          const doc = {
            version: 1 as const,
            path: input.sourceId,
            mediaType: cachedVision.mediaType,
            sha256,
            blocks,
          };
          const derivedText = truncateUtf8Bytes(blocks.map((b) => b.text).join("\n\n"), MAX_INDEX_TEXT_BYTES).text;
          await deps.objects.put(blocksKey, Buffer.from(JSON.stringify(doc), "utf8"), "application/json").catch(() => undefined);
          if (derivedText.trim()) {
            const txtKey = deps.objects.key(input.tenant, input.scope, `.derived/${input.sourceId}.txt`);
            await deps.objects.put(txtKey, Buffer.from(derivedText, "utf8"), "text/plain").catch(() => undefined);
          }
          const chunks = chunkBlocksDocument(doc, {
            title: fallbackTitle,
            scopeLabel: scopeLabel(input.scope),
          });
          const staged = await stageChunksIfRequested(deps.objects, input.stagingKey, mapChunks(chunks));
          return {
            skipped: false,
            sha256,
            versionId: resolvedVersionId,
            title: fallbackTitle,
            ...(input.originThreadId ? { originThreadId: input.originThreadId } : {}),
            ...staged,
          };
        }
        return {
          skipped: false,
          sha256,
          versionId: resolvedVersionId,
          title: fallbackTitle,
          ...(input.originThreadId ? { originThreadId: input.originThreadId } : {}),
          chunks: [],
          needsVision: {
            kind: "image",
            mediaType,
          },
        };
      }

      const extracted = await extractDocumentBlocks({
        path: input.sourceId,
        mediaType,
        sha256,
        bytes,
      });

      // Hybrid / scanned PDF check
      const isPdf = mediaType.toLowerCase().includes("pdf") || input.sourceId.toLowerCase().endsWith(".pdf");
      if (isPdf) {
        const scannedPages = detectScannedPdfPages(extracted.document);
        if (scannedPages.length > 0) {
          const cachedVision = await readCachedJson(deps.objects, visionKey, ContextVisionDocument);
          if (cachedVision && cachedVision.sha256 === sha256) {
            const merged = mergeHybridPdfBlocks(extracted.document, cachedVision);
            await deps.objects.put(blocksKey, Buffer.from(JSON.stringify(merged.document), "utf8"), "application/json").catch(() => undefined);
            if (merged.derivedText.trim()) {
              const txtKey = deps.objects.key(input.tenant, input.scope, `.derived/${input.sourceId}.txt`);
              await deps.objects.put(txtKey, Buffer.from(merged.derivedText, "utf8"), "text/plain").catch(() => undefined);
            }
            const chunks = chunkBlocksDocument(merged.document, {
              title: extracted.title,
              scopeLabel: scopeLabel(input.scope),
            });
            const staged = await stageChunksIfRequested(deps.objects, input.stagingKey, mapChunks(chunks));
            return {
              skipped: false,
              sha256,
              versionId: resolvedVersionId,
              title: extracted.title,
              ...(input.originThreadId ? { originThreadId: input.originThreadId } : {}),
              ...staged,
            };
          }

          // Persist native pages as baseline and schedule `extractVisionBlocks` on `tools-docs` for scanned pages.
          await deps.objects.put(blocksKey, Buffer.from(JSON.stringify(extracted.document), "utf8"), "application/json").catch(() => undefined);
          if (extracted.derivedText.trim()) {
            const txtKey = deps.objects.key(input.tenant, input.scope, `.derived/${input.sourceId}.txt`);
            await deps.objects.put(txtKey, Buffer.from(extracted.derivedText, "utf8"), "text/plain").catch(() => undefined);
          }
          const nativeChunks = chunkBlocksDocument(extracted.document, {
            title: extracted.title,
            scopeLabel: scopeLabel(input.scope),
          });
          const staged = await stageChunksIfRequested(deps.objects, input.stagingKey, mapChunks(nativeChunks));
          return {
            skipped: false,
            sha256,
            versionId: resolvedVersionId,
            title: extracted.title,
            ...(input.originThreadId ? { originThreadId: input.originThreadId } : {}),
            ...staged,
            needsVision: {
              kind: "scanned-pdf",
              mediaType: extracted.document.mediaType,
              pages: scannedPages,
              ...(extracted.document.totalPages ? { totalPages: extracted.document.totalPages } : {}),
            },
          };
        }
      }

      // Persist structural blocks + plain derived text in S3 `.derived/`
      await deps.objects
        .put(blocksKey, Buffer.from(JSON.stringify(extracted.document), "utf8"), "application/json")
        .catch(() => undefined);
      if (extracted.derivedText.trim()) {
        const txtKey = deps.objects.key(input.tenant, input.scope, `.derived/${input.sourceId}.txt`);
        await deps.objects.put(txtKey, Buffer.from(extracted.derivedText, "utf8"), "text/plain").catch(() => undefined);
      }

      const chunks = chunkBlocksDocument(extracted.document, {
        title: extracted.title,
        scopeLabel: scopeLabel(input.scope),
      });

      const staged = await stageChunksIfRequested(deps.objects, input.stagingKey, mapChunks(chunks));
      return {
        skipped: false,
        sha256,
        versionId: resolvedVersionId,
        title: extracted.title,
        ...(input.originThreadId ? { originThreadId: input.originThreadId } : {}),
        ...staged,
      };
    },

    async commitIndexedChunks(input) {
      try {
        if (!deps.contextStore) return { chunkCount: 0 };
        let resolvedChunks = input.chunks;
        if (input.stagingKey) {
          const stagedChunksObj = await deps.objects.getOptional(input.stagingKey);
          if (!stagedChunksObj) {
            throw new Error(`staged chunks object not found: ${input.stagingKey}`);
          }
          const stagedChunks = JSON.parse(Buffer.from(stagedChunksObj.bytes).toString("utf8")) as ExtractedChunkPayload[];
          let stagedEmbeddings: Array<number[] | null> | undefined;
          if (input.embeddingsKey) {
            const stagedEmbObj = await deps.objects.getOptional(input.embeddingsKey);
            if (!stagedEmbObj) {
              throw new Error(`staged embeddings object not found: ${input.embeddingsKey}`);
            }
            stagedEmbeddings = JSON.parse(Buffer.from(stagedEmbObj.bytes).toString("utf8")) as Array<number[] | null>;
          }
          resolvedChunks = stagedChunks.map((ch, idx) => ({
            chunkIndex: ch.chunkIndex,
            parentId: ch.parentId,
            modality: ch.modality,
            title: ch.title,
            sectionPath: ch.sectionPath,
            body: ch.body,
            anchor: ch.anchor,
            embedding: stagedEmbeddings ? (stagedEmbeddings[idx] ?? null) : null,
          }));
        }
        const res = await deps.contextStore.replaceSourceChunks({
          tenant: input.tenant,
          scope: input.scope,
          ...(input.originThreadId ? { originThreadId: input.originThreadId } : {}),
          sourceKind: input.sourceKind,
          sourceId: input.sourceId,
          versionId: input.versionId,
          sha256: input.sha256,
          title: input.title,
          embedModel: input.embedModel,
          embedDims: input.embedDims,
          embedGeneration: input.embedGeneration,
          replaceOtherGenerations: input.replaceOtherGenerations,
          chunks: resolvedChunks,
        });
        await emitIndexing(deps.spaceActivity, input.tenant, input.scope, input.sourceId, "ready");
        return res;
      } finally {
        await removeStagingKeysBestEffort(deps.objects, [input.stagingKey, input.embeddingsKey]);
      }
    },

    async markIndexFailed(input) {
      if (input.stagingKeys?.length) {
        await removeStagingKeysBestEffort(deps.objects, input.stagingKeys);
      }
      if (deps.contextStore) {
        await deps.contextStore.upsertSourceStatus({
          tenant: input.tenant,
          scope: input.scope,
          sourceKind: input.sourceKind,
          sourceId: input.sourceId,
          versionId: input.versionId ?? "v1",
          ...(input.sha256 ? { sha256: input.sha256 } : {}),
          ...(input.originThreadId ? { originThreadId: input.originThreadId } : {}),
          title: input.title ?? input.sourceId.split("/").pop() ?? input.sourceId,
          status: "failed",
          errorMessage: input.error,
        });
      }
      await emitIndexing(deps.spaceActivity, input.tenant, input.scope, input.sourceId, "failed", input.error);
    },

    async cleanupStagingObjects(input) {
      await removeStagingKeysBestEffort(deps.objects, input.keys);
    },

    async deleteIndexedSource(input) {
      if (!deps.contextStore) return;
      await deps.contextStore.deleteSource(input.tenant, input.scope, input.sourceKind, input.sourceId);
      if (input.sourceKind === "file" || input.sourceKind === "image" || input.sourceKind === "table") {
        for (const other of ["file", "image", "table"] as const) {
          if (other !== input.sourceKind) {
            await deps.contextStore.deleteSource(input.tenant, input.scope, other, input.sourceId);
          }
        }
      }
    },

    async ensureGenerationIndex(input) {
      if (!deps.contextStore) return;
      await deps.contextStore.ensureGenerationIndex(input.generation, input.dims);
    },

    async listTenantSources(input) {
      if (!deps.contextStore) return [];
      const rows = await deps.contextStore.listReadySourcesForReindex(input.tenant, 5000, 0);
      return rows.map((r) => ({
        scope: r.scope,
        sourceKind: r.sourceKind,
        sourceId: r.sourceId,
        ...(r.versionId ? { versionId: r.versionId } : {}),
        ...(r.sha256 ? { sha256: r.sha256 } : {}),
        ...(r.originThreadId ? { originThreadId: r.originThreadId } : {}),
      }));
    },

    async listReadySourcesCursor(input) {
      if (!deps.contextStore) return { items: [], nextCursor: null };
      const page = await deps.contextStore.listReadySourcesCursor(input.tenant, input.cursor ?? null, input.limit);
      return {
        items: page.items.map((r) => ({
          scope: r.scope,
          sourceKind: r.sourceKind,
          sourceId: r.sourceId,
          ...(r.versionId ? { versionId: r.versionId } : {}),
          ...(r.sha256 ? { sha256: r.sha256 } : {}),
          ...(r.originThreadId ? { originThreadId: r.originThreadId } : {}),
        })),
        nextCursor: page.nextCursor,
      };
    },

    async activateGeneration(input) {
      if (!deps.contextStore) return { previousGeneration: 0 };
      return deps.contextStore.activateGeneration(input.tenant, {
        generation: input.generation,
        dims: input.dims,
        model: input.model,
      });
    },
  };
}

/**
 * Heavy VLM/OCR extraction activity executed on the `tools-docs` queue (with heartbeat and `pdftoppm`).
 * Persists `.derived/{path}.vision.json`, `.derived/{path}.blocks.json`, and `.derived/{path}.txt`.
 */
export function createContextVisionActivities(deps: ContextVisionActivityDeps): ContextVisionActivities {
  return {
    async extractVisionBlocks(input) {
      const title = input.sourceId.split("/").pop() ?? input.sourceId;
      const visionKey = deps.objects.key(input.tenant, input.scope, `.derived/${input.sourceId}.vision.json`);
      const blocksKey = deps.objects.key(input.tenant, input.scope, `.derived/${input.sourceId}.blocks.json`);
      const txtKey = deps.objects.key(input.tenant, input.scope, `.derived/${input.sourceId}.txt`);

      const objectKey = deps.objects.key(input.tenant, input.scope, input.sourceId);
      const requestedVersion =
        input.versionId && input.versionId !== "null" ? input.versionId : undefined;
      let obj = await deps.objects.getOptional(objectKey, requestedVersion);
      if (!obj && requestedVersion === "v1") {
        obj = await deps.objects.getOptional(objectKey);
      }
      if (!obj) {
        return { status: "skipped", reason: "object_missing", title, chunks: [] };
      }
      const bytes = obj.bytes;

      // Re-check `.derived/{path}.vision.json` cache in case a sibling run already populated it.
      let visionDoc = await readCachedJson(deps.objects, visionKey, ContextVisionDocument);
      if (!visionDoc || visionDoc.sha256 !== input.sha256) {
        const res = await extractVisionDocumentForContext(
          {
            kind: input.kind,
            path: input.sourceId,
            mediaType: input.mediaType,
            sha256: input.sha256,
            bytes,
            ...(input.pages ? { pages: input.pages } : {}),
            ...(input.totalPages !== undefined ? { totalPages: input.totalPages } : {}),
          },
          {
            ...(deps.resolveVisionModels ? { resolveVisionModels: deps.resolveVisionModels } : {}),
            ...(deps.execFile ? { execFile: deps.execFile } : {}),
            ...(deps.pdftoppmBin ? { pdftoppmBin: deps.pdftoppmBin } : {}),
            ...(deps.maxScannedPages !== undefined ? { maxScannedPages: deps.maxScannedPages } : {}),
          },
        );
        if (res.status === "skipped") {
          return { status: "skipped", reason: res.reason, title, chunks: [] };
        }
        visionDoc = res.document;
        await deps.objects
          .put(visionKey, Buffer.from(JSON.stringify(visionDoc), "utf8"), "application/json")
          .catch(() => undefined);
      }

      let blocksDoc;
      let derivedText: string;
      if (input.kind === "scanned-pdf") {
        const native = await extractDocumentBlocks({
          path: input.sourceId,
          mediaType: input.mediaType,
          sha256: input.sha256,
          bytes,
        });
        const merged = mergeHybridPdfBlocks(native.document, visionDoc);
        blocksDoc = merged.document;
        derivedText = merged.derivedText;
      } else {
        const blocks = visionDocumentToBlocks(visionDoc);
        blocksDoc = {
          version: 1 as const,
          path: input.sourceId,
          mediaType: visionDoc.mediaType,
          sha256: input.sha256,
          blocks,
        };
        derivedText = truncateUtf8Bytes(blocks.map((b) => b.text).join("\n\n"), MAX_INDEX_TEXT_BYTES).text;
      }

      await deps.objects.put(blocksKey, Buffer.from(JSON.stringify(blocksDoc), "utf8"), "application/json").catch(() => undefined);
      if (derivedText.trim()) {
        await deps.objects.put(txtKey, Buffer.from(derivedText, "utf8"), "text/plain").catch(() => undefined);
        if (deps.workspaceSearch) {
          const spId = rawSpaceId(input.scope);
          await deps.workspaceSearch
            .upsert({
              tenant: input.tenant,
              scope: input.scope,
              entityType: "file",
              entityId: input.sourceId,
              ...(spId ? { spaceId: spId } : {}),
              filePath: input.sourceId,
              mediaType: blocksDoc.mediaType,
              title,
              body: derivedText,
              updatedAt: new Date(),
            })
            .catch(() => undefined);
        }
      }

      const chunks = chunkBlocksDocument(blocksDoc, {
        title,
        scopeLabel: scopeLabel(input.scope),
      });
      const staged = await stageChunksIfRequested(deps.objects, input.stagingKey, mapChunks(chunks));
      return {
        status: "ok",
        title,
        ...staged,
      };
    },
  };
}

const MAX_STORED_THREAD_SUMMARY_ITEMS = 50;

/**
 * Space-queue activity backing `summarizeThreadWorkflow`: merges distilled thread items into
 * `.derived/threads/{threadId}.summary.json` (so blue/green reindexing never repeats LLM calls)
 * and builds summary chunks with Contextual Chunk Headers.
 */
export function createThreadSummarySpaceActivities(deps: {
  readonly objects: ObjectStore;
  readonly contextStore?: ContextStore;
}): ThreadSummarySpaceActivities {
  return {
    async mergeAndChunkThreadSummary(input) {
      if (!deps.contextStore) {
        return {
          skipped: true,
          reason: "context_store_not_configured",
          sha256: "",
          versionId: `seq-${input.lastSeq}`,
          title: input.threadTitle || `#${input.threadId}`,
          totalItems: 0,
          chunks: [],
        };
      }
      const scope = `shared:${input.spaceId}`;
      const summaryKey = deps.objects.key(input.tenant, scope, `.derived/threads/${input.threadId}.summary.json`);
      const existing = await readCachedJson(deps.objects, summaryKey, ContextThreadSummaryDocument);

      // Deduplicate by windowId so retries replace their own window while keeping prior windows' decisions.
      const priorItems = (existing?.items ?? []).filter((it) => it.windowId !== input.windowId);
      const mergedItems = [...priorItems, ...input.newItems].slice(-MAX_STORED_THREAD_SUMMARY_ITEMS);
      const title = input.threadTitle.trim() || existing?.threadTitle || `#${input.threadId}`;
      const doc = {
        version: 1 as const,
        spaceId: input.spaceId,
        threadId: input.threadId,
        threadTitle: title,
        lastSeq: Math.max(existing?.lastSeq ?? 0, input.lastSeq),
        updatedAt: new Date().toISOString(),
        items: mergedItems,
      };
      await deps.objects
        .put(summaryKey, Buffer.from(JSON.stringify(doc), "utf8"), "application/json")
        .catch(() => undefined);

      const sha256 = createHash("sha256").update(JSON.stringify(mergedItems)).digest("hex");
      const blocks = threadSummaryDocumentToBlocks(doc);
      const chunks = chunkBlocksDocument(
        {
          version: 1,
          path: `thread:${input.threadId}`,
          mediaType: "application/json",
          sha256,
          blocks,
        },
        {
          title,
          scopeLabel: scopeLabel(scope),
          modality: "summary",
        },
      );
      return {
        skipped: false,
        sha256,
        versionId: `seq-${doc.lastSeq}`,
        title,
        totalItems: mergedItems.length,
        chunks: mapChunks(chunks),
      };
    },
  };
}

export interface SpaceEventsConsumerDeps {
  readonly client: Client;
  readonly taskQueue?: string;
}

/** Validates a `.strict()` `SpaceEvent` and starts `ingestSourceWorkflow` idempotently. */
export async function handleSpaceEvent(raw: unknown, deps: SpaceEventsConsumerDeps): Promise<{ handled: boolean; workflowId?: string }> {
  const parsed = SpaceEvent.safeParse(raw);
  if (!parsed.success) return { handled: false };
  const ev = parsed.data;
  if (ev.event === "external_chat.changed") {
    const workflowId = "chat-index/" + ev.tenant + "/" + ev.bindingId + "/" + ev.id;
    try {
      await deps.client.workflow.start("ingestChatWorkflow", { workflowId, taskQueue: deps.taskQueue ?? DEPLOYMENTS.farm.taskQueue, args: [ev] });
    } catch (error) {
      if (!(error instanceof Error && error.name === "WorkflowExecutionAlreadyStartedError")) throw error;
    }
    return { handled: true, workflowId };
  }
  if (ev.event !== "file.upserted" && ev.event !== "file.deleted") {
    return { handled: false };
  }
  const taskQueue = deps.taskQueue ?? DEPLOYMENTS.farm.taskQueue;

  const input: IngestSourceInput =
    ev.event === "file.upserted"
      ? {
          event: "file.upserted",
          tenant: ev.tenant,
          scope: ev.scope,
          sourceKind: ev.sourceKind,
          sourceId: ev.sourceId,
          versionId: ev.versionId,
          sha256: ev.sha256,
          ...(ev.mediaType ? { mediaType: ev.mediaType } : {}),
          ...(ev.originThreadId ? { originThreadId: ev.originThreadId } : {}),
        }
      : {
          event: "file.deleted",
          tenant: ev.tenant,
          scope: ev.scope,
          sourceKind: ev.sourceKind,
          sourceId: ev.sourceId,
        };

  const versionTag = ev.event === "file.upserted" ? ev.versionId : `del-${ev.id}`;
  const workflowId = ingestSourceWorkflowId(ev.tenant, ev.scope, ev.sourceId, versionTag);
  try {
    await deps.client.workflow.start("ingestSourceWorkflow", {
      workflowId,
      taskQueue,
      args: [input],
    });
  } catch (err) {
    // Already started for this exact (tenant, scope, sourceId, versionId) -> idempotent no-op.
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.toLowerCase().includes("already started") && !msg.toLowerCase().includes("already running")) {
      throw err;
    }
  }
  return { handled: true, workflowId };
}

/** Redpanda consumer for `mb.space.events` triggering durable `ingestSourceWorkflow` runs. */
export async function startSpaceEventsConsumer(
  brokers: string[],
  deps: SpaceEventsConsumerDeps,
  groupId = "megabrain-core-space-events",
): Promise<{ close(): Promise<void> }> {
  const consumer = new Consumer({ groupId, clientId: "megabrain-core-space", bootstrapBrokers: brokers, deserializers: stringDeserializers });
  const stream = await consumer.consume({ autocommit: true, topics: [SPACE_EVENTS_TOPIC], sessionTimeout: 10_000, heartbeatInterval: 500, mode: "latest" } as never);
  void (async () => {
    for await (const message of stream as AsyncIterable<{ value: string }>) {
      try {
        await handleSpaceEvent(JSON.parse(message.value), deps);
      } catch {
        // Malformed message or transient start error; Space reconciler backstops missed files.
      }
    }
  })();
  return {
    async close() {
      await stream.close?.();
      await consumer.close(true);
    },
  };
}

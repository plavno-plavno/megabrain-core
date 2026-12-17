import { isCancellation, patched, proxyActivities } from "@temporalio/workflow";
import type { ContextAnchor, ContextModality, ContextSourceKind } from "@megabrain/contracts";
import { QUEUE_ACTIVITY_OPTIONS, toolTaskQueue } from "../agent/dispatch.js";

const CONTEXT_VISION_PATCH = "context-vision-v1";

/** Deterministic workflow ID for single-source ingestion (`space-context-stage-1`, design §3). */
export function ingestSourceWorkflowId(tenant: string, scope: string, sourceId: string, versionId: string): string {
  return `ingest/${tenant}/${scope}/${sourceId}@${versionId}`;
}

/** Deterministic workflow ID for tenant-wide blue/green reindexing of a new embedding generation. */
export function reindexContextWorkflowId(tenant: string, generation: number): string {
  return `reindex/${tenant}/gen-${generation}`;
}

export interface IngestSourceInput {
  readonly event: "file.upserted" | "file.deleted";
  readonly tenant: string;
  readonly scope: string;
  readonly sourceKind: ContextSourceKind;
  readonly sourceId: string;
  readonly versionId?: string;
  readonly sha256?: string;
  readonly mediaType?: string;
  readonly originThreadId?: string;
  /** When set (during blue/green reindex), ignores sha256 dedup and writes into this generation. */
  readonly targetGeneration?: number;
  readonly replaceOtherGenerations?: boolean;
}

export interface IngestSourceResult {
  readonly status: "ready" | "skipped" | "deleted" | "failed";
  readonly chunkCount: number;
  readonly generation?: number;
  readonly error?: string;
}

export interface ReindexContextInput {
  readonly tenant: string;
  readonly generation: number;
  readonly dimensions: number;
  readonly model: string;
  readonly concurrency?: number;
}

export interface ReindexContextResult {
  readonly tenant: string;
  readonly generation: number;
  readonly processed: number;
  readonly failed: number;
  readonly activated: boolean;
}

export interface ExtractedChunkPayload {
  readonly chunkIndex: number;
  readonly parentId: string;
  readonly modality: ContextModality;
  readonly title: string;
  readonly sectionPath: string;
  readonly body: string;
  readonly embeddingInput: string;
  readonly anchor: ContextAnchor;
}

export interface NeedsVisionExtraction {
  readonly kind: "image" | "scanned-pdf";
  readonly mediaType: string;
  readonly pages?: readonly number[];
  readonly totalPages?: number;
}

export interface ContextIngestActivities {
  extractAndChunkSource(input: {
    tenant: string;
    scope: string;
    sourceKind: ContextSourceKind;
    sourceId: string;
    versionId?: string;
    sha256?: string;
    mediaType?: string;
    originThreadId?: string;
    force?: boolean;
    targetGeneration?: number;
  }): Promise<{
    skipped: boolean;
    reason?: string;
    sha256: string;
    versionId: string;
    title: string;
    originThreadId?: string;
    chunks: ExtractedChunkPayload[];
    needsVision?: NeedsVisionExtraction;
  }>;

  commitIndexedChunks(input: {
    tenant: string;
    scope: string;
    originThreadId?: string;
    sourceKind: ContextSourceKind;
    sourceId: string;
    versionId: string;
    sha256: string;
    title: string;
    embedModel: string;
    embedDims: number;
    embedGeneration: number;
    replaceOtherGenerations: boolean;
    chunks: Array<{
      chunkIndex: number;
      parentId: string;
      modality: ContextModality;
      title: string;
      sectionPath: string;
      body: string;
      anchor: ContextAnchor;
      embedding: number[] | null;
    }>;
  }): Promise<{ chunkCount: number }>;

  markIndexFailed(input: {
    tenant: string;
    scope: string;
    sourceKind: ContextSourceKind;
    sourceId: string;
    versionId?: string;
    sha256?: string;
    title?: string;
    originThreadId?: string;
    error: string;
  }): Promise<void>;

  deleteIndexedSource(input: {
    tenant: string;
    scope: string;
    sourceKind: ContextSourceKind;
    sourceId: string;
  }): Promise<void>;

  ensureGenerationIndex(input: { generation: number; dims: number }): Promise<void>;

  listTenantSources(input: { tenant: string }): Promise<
    Array<{
      scope: string;
      sourceKind: ContextSourceKind;
      sourceId: string;
      versionId?: string;
      sha256?: string;
      originThreadId?: string;
    }>
  >;

  activateGeneration(input: {
    tenant: string;
    generation: number;
    dims: number;
    model: string;
  }): Promise<{ previousGeneration: number }>;
}

export interface ContextEmbedActivities {
  embedTexts(input: { texts: string[] }): Promise<{
    enabled: boolean;
    embeddings: number[][];
    model: string;
    dimensions: number;
    generation: number;
  }>;
}

export interface ContextVisionActivities {
  extractVisionBlocks(input: {
    tenant: string;
    scope: string;
    sourceKind: ContextSourceKind;
    sourceId: string;
    versionId: string;
    sha256: string;
    mediaType: string;
    kind: "image" | "scanned-pdf";
    pages?: readonly number[];
    totalPages?: number;
  }): Promise<{
    status: "ok" | "skipped";
    reason?: string;
    title: string;
    chunks: ExtractedChunkPayload[];
  }>;
}

const spaceIngest = proxyActivities<ContextIngestActivities>({
  ...QUEUE_ACTIVITY_OPTIONS.space,
  startToCloseTimeout: "3 minutes",
  taskQueue: toolTaskQueue("space"),
});

const embedActs = proxyActivities<ContextEmbedActivities>({
  ...QUEUE_ACTIVITY_OPTIONS.embed,
  taskQueue: toolTaskQueue("embed"),
});

const docsVision = proxyActivities<ContextVisionActivities>({
  ...QUEUE_ACTIVITY_OPTIONS.docs,
  taskQueue: toolTaskQueue("docs"),
});

/**
 * Durable single-source ingestion pipeline (`context-ingestion` spec):
 * `queued → indexing → ready | failed`, deduplicated by `sha256`, with lexical-only fallback
 * when no embedding model is configured (`enabled: false`).
 */
export async function ingestSourceWorkflow(input: IngestSourceInput): Promise<IngestSourceResult> {
  if (input.event === "file.deleted") {
    await spaceIngest.deleteIndexedSource({
      tenant: input.tenant,
      scope: input.scope,
      sourceKind: input.sourceKind,
      sourceId: input.sourceId,
    });
    return { status: "deleted", chunkCount: 0 };
  }

  try {
    const extracted = await spaceIngest.extractAndChunkSource({
      tenant: input.tenant,
      scope: input.scope,
      sourceKind: input.sourceKind,
      sourceId: input.sourceId,
      ...(input.versionId ? { versionId: input.versionId } : {}),
      ...(input.sha256 ? { sha256: input.sha256 } : {}),
      ...(input.mediaType ? { mediaType: input.mediaType } : {}),
      ...(input.originThreadId ? { originThreadId: input.originThreadId } : {}),
      ...(input.targetGeneration !== undefined ? { force: true, targetGeneration: input.targetGeneration } : {}),
    });

    if (extracted.skipped) {
      return { status: "skipped", chunkCount: 0 };
    }

    let finalChunks = extracted.chunks;
    let finalTitle = extracted.title;
    if (extracted.needsVision && patched(CONTEXT_VISION_PATCH)) {
      const visionRes = await docsVision.extractVisionBlocks({
        tenant: input.tenant,
        scope: input.scope,
        sourceKind: input.sourceKind,
        sourceId: input.sourceId,
        versionId: extracted.versionId,
        sha256: extracted.sha256,
        mediaType: extracted.needsVision.mediaType,
        kind: extracted.needsVision.kind,
        ...(extracted.needsVision.pages ? { pages: extracted.needsVision.pages } : {}),
        ...(extracted.needsVision.totalPages !== undefined ? { totalPages: extracted.needsVision.totalPages } : {}),
      });
      if (visionRes.status === "ok" && visionRes.chunks.length > 0) {
        finalChunks = visionRes.chunks;
        if (visionRes.title) finalTitle = visionRes.title;
      }
    }

    const embedRes =
      finalChunks.length > 0
        ? await embedActs.embedTexts({ texts: finalChunks.map((c) => c.embeddingInput) })
        : { enabled: false, embeddings: [] as number[][], model: "lexical", dimensions: 0, generation: input.targetGeneration ?? 0 };

    const effectiveGeneration = input.targetGeneration ?? (embedRes.enabled ? Math.max(1, embedRes.generation) : 0);
    const effectiveModel = embedRes.enabled ? embedRes.model : "lexical";
    const effectiveDims = embedRes.enabled ? embedRes.dimensions : 0;

    if (embedRes.enabled && effectiveGeneration > 0 && effectiveDims >= 64) {
      await spaceIngest.ensureGenerationIndex({ generation: effectiveGeneration, dims: effectiveDims });
    }

    const committed = await spaceIngest.commitIndexedChunks({
      tenant: input.tenant,
      scope: input.scope,
      ...(extracted.originThreadId ?? input.originThreadId ? { originThreadId: extracted.originThreadId ?? input.originThreadId } : {}),
      sourceKind: input.sourceKind,
      sourceId: input.sourceId,
      versionId: extracted.versionId,
      sha256: extracted.sha256,
      title: finalTitle,
      embedModel: effectiveModel,
      embedDims: effectiveDims,
      embedGeneration: effectiveGeneration,
      replaceOtherGenerations: input.replaceOtherGenerations ?? true,
      chunks: finalChunks.map((ch, idx) => ({
        chunkIndex: ch.chunkIndex,
        parentId: ch.parentId,
        modality: ch.modality,
        title: ch.title,
        sectionPath: ch.sectionPath,
        body: ch.body,
        anchor: ch.anchor,
        embedding: embedRes.enabled ? (embedRes.embeddings[idx] ?? null) : null,
      })),
    });

    return {
      status: "ready",
      chunkCount: committed.chunkCount,
      generation: effectiveGeneration,
    };
  } catch (err) {
    if (isCancellation(err)) throw err;
    const message = err instanceof Error ? err.message : String(err);
    await spaceIngest.markIndexFailed({
      tenant: input.tenant,
      scope: input.scope,
      sourceKind: input.sourceKind,
      sourceId: input.sourceId,
      ...(input.versionId ? { versionId: input.versionId } : {}),
      ...(input.sha256 ? { sha256: input.sha256 } : {}),
      ...(input.originThreadId ? { originThreadId: input.originThreadId } : {}),
      error: message.slice(0, 500),
    });
    return { status: "failed", chunkCount: 0, error: message };
  }
}

/**
 * Blue/green background reindexing workflow (`context-ingestion` spec):
 * builds chunks for `input.generation` with bounded concurrency (default 4) while keeping the
 * previous generation live, then atomically flips `active_generation`. If cancelled (e.g. a newer
 * generation supersedes this run), exits cleanly without activating.
 */
export async function reindexContextWorkflow(input: ReindexContextInput): Promise<ReindexContextResult> {
  const concurrency = Math.max(1, Math.min(16, input.concurrency ?? 4));
  await spaceIngest.ensureGenerationIndex({ generation: input.generation, dims: input.dimensions });
  const sources = await spaceIngest.listTenantSources({ tenant: input.tenant });

  let cursor = 0;
  let processed = 0;
  let failed = 0;

  async function worker(): Promise<void> {
    while (cursor < sources.length) {
      const idx = cursor;
      cursor += 1;
      const src = sources[idx]!;
      try {
        const extracted = await spaceIngest.extractAndChunkSource({
          tenant: input.tenant,
          scope: src.scope,
          sourceKind: src.sourceKind,
          sourceId: src.sourceId,
          ...(src.versionId ? { versionId: src.versionId } : {}),
          ...(src.sha256 ? { sha256: src.sha256 } : {}),
          ...(src.originThreadId ? { originThreadId: src.originThreadId } : {}),
          force: true,
          targetGeneration: input.generation,
        });
        if (extracted.skipped) {
          processed += 1;
          continue;
        }
        const embedRes =
          extracted.chunks.length > 0
            ? await embedActs.embedTexts({ texts: extracted.chunks.map((c) => c.embeddingInput) })
            : { enabled: true, embeddings: [] as number[][], model: input.model, dimensions: input.dimensions, generation: input.generation };

        if (!embedRes.enabled) {
          failed += 1;
          continue;
        }
        await spaceIngest.commitIndexedChunks({
          tenant: input.tenant,
          scope: src.scope,
          ...(extracted.originThreadId ?? src.originThreadId ? { originThreadId: extracted.originThreadId ?? src.originThreadId } : {}),
          sourceKind: src.sourceKind,
          sourceId: src.sourceId,
          versionId: extracted.versionId,
          sha256: extracted.sha256,
          title: extracted.title,
          embedModel: input.model,
          embedDims: input.dimensions,
          embedGeneration: input.generation,
          replaceOtherGenerations: false,
          chunks: extracted.chunks.map((ch, i) => ({
            chunkIndex: ch.chunkIndex,
            parentId: ch.parentId,
            modality: ch.modality,
            title: ch.title,
            sectionPath: ch.sectionPath,
            body: ch.body,
            anchor: ch.anchor,
            embedding: embedRes.embeddings[i] ?? null,
          })),
        });
        processed += 1;
      } catch (err) {
        if (isCancellation(err)) throw err;
        failed += 1;
      }
    }
  }

  try {
    await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, sources.length)) }, () => worker()));
  } catch (err) {
    if (isCancellation(err)) {
      return {
        tenant: input.tenant,
        generation: input.generation,
        processed,
        failed,
        activated: false,
      };
    }
    throw err;
  }

  await spaceIngest.activateGeneration({
    tenant: input.tenant,
    generation: input.generation,
    dims: input.dimensions,
    model: input.model,
  });

  return {
    tenant: input.tenant,
    generation: input.generation,
    processed,
    failed,
    activated: true,
  };
}

import { isCancellation, proxyActivities } from "@temporalio/workflow";
import type { ContextThreadSummaryItem } from "@megabrain/contracts";
import { QUEUE_ACTIVITY_OPTIONS, toolTaskQueue } from "../agent/dispatch.js";
import type { ContextEmbedActivities, ContextIngestActivities, ExtractedChunkPayload } from "./ingest-workflow.js";

/** Deterministic workflow ID for background Space thread distillation (`space-context-stage-2`). */
export function summarizeThreadWorkflowId(tenant: string, spaceId: string, threadId: string, toSeq: number): string {
  return `thread-summary/${tenant}/${spaceId}/${threadId}@seq-${toSeq}`;
}

export interface ThreadSummaryMessagePayload {
  readonly id: string;
  readonly seq: number;
  readonly role: "user" | "assistant";
  readonly authorName: string;
  readonly text: string;
  readonly ts: string;
}

export interface SummarizeThreadInput {
  readonly tenant: string;
  readonly spaceId: string;
  readonly threadId: string;
  readonly threadTitle: string;
  readonly fromSeq: number;
  readonly toSeq: number;
  readonly messages: readonly ThreadSummaryMessagePayload[];
}

export interface SummarizeThreadResult {
  readonly status: "ready" | "skipped";
  readonly itemCount: number;
  readonly chunkCount: number;
  readonly reason?: string;
}

export interface ThreadSummaryLlmActivities {
  distillThreadMessages(input: SummarizeThreadInput): Promise<{
    status: "ok" | "skipped";
    reason?: string;
    items: ContextThreadSummaryItem[];
  }>;
}

export interface ThreadSummarySpaceActivities {
  mergeAndChunkThreadSummary(input: {
    tenant: string;
    spaceId: string;
    threadId: string;
    threadTitle: string;
    lastSeq: number;
    windowId: string;
    newItems: readonly ContextThreadSummaryItem[];
  }): Promise<{
    skipped: boolean;
    reason?: string;
    sha256: string;
    versionId: string;
    title: string;
    totalItems: number;
    chunks: ExtractedChunkPayload[];
  }>;
}

const llmSummaryActs = proxyActivities<ThreadSummaryLlmActivities>({
  ...QUEUE_ACTIVITY_OPTIONS.llm,
  startToCloseTimeout: "2 minutes",
  heartbeatTimeout: "30 seconds",
  retry: { initialInterval: "2 seconds", backoffCoefficient: 2, maximumAttempts: 2 },
  taskQueue: toolTaskQueue("llm"),
});

const spaceSummaryActs = proxyActivities<ThreadSummarySpaceActivities & Pick<ContextIngestActivities, "ensureGenerationIndex" | "commitIndexedChunks">>({
  ...QUEUE_ACTIVITY_OPTIONS.space,
  startToCloseTimeout: "2 minutes",
  taskQueue: toolTaskQueue("space"),
});

const embedActs = proxyActivities<ContextEmbedActivities>({
  ...QUEUE_ACTIVITY_OPTIONS.embed,
  taskQueue: toolTaskQueue("embed"),
});

/**
 * Background workflow that distills decisions, facts, and action items from a Space thread window,
 * caches `.derived/threads/{threadId}.summary.json` for blue/green reindexing, embeds, and commits
 * chunks into `shared:{spaceId}` (`sourceKind = "thread"`, `modality = "summary"`).
 */
export async function summarizeThreadWorkflow(input: SummarizeThreadInput): Promise<SummarizeThreadResult> {
  if (!input.messages.length) {
    return { status: "skipped", itemCount: 0, chunkCount: 0, reason: "empty_messages" };
  }

  try {
    const distilled = await llmSummaryActs.distillThreadMessages(input);
    if (distilled.status === "skipped") {
      return {
        status: "skipped",
        itemCount: 0,
        chunkCount: 0,
        ...(distilled.reason ? { reason: distilled.reason } : {}),
      };
    }
    if (distilled.items.length === 0) {
      return { status: "skipped", itemCount: 0, chunkCount: 0, reason: "no_distilled_items" };
    }

    const windowId = `window:${input.fromSeq}-${input.toSeq}`;
    const merged = await spaceSummaryActs.mergeAndChunkThreadSummary({
      tenant: input.tenant,
      spaceId: input.spaceId,
      threadId: input.threadId,
      threadTitle: input.threadTitle,
      lastSeq: input.toSeq,
      windowId,
      newItems: distilled.items,
    });
    if (merged.skipped || merged.chunks.length === 0) {
      return {
        status: "skipped",
        itemCount: distilled.items.length,
        chunkCount: 0,
        ...(merged.reason ? { reason: merged.reason } : {}),
      };
    }

    const embedRes = await embedActs.embedTexts({ texts: merged.chunks.map((c) => c.embeddingInput) });
    const effectiveGeneration = embedRes.enabled ? Math.max(1, embedRes.generation) : 0;
    const effectiveModel = embedRes.enabled ? embedRes.model : "lexical";
    const effectiveDims = embedRes.enabled ? embedRes.dimensions : 0;

    if (embedRes.enabled && effectiveGeneration > 0 && effectiveDims >= 64) {
      await spaceSummaryActs.ensureGenerationIndex({ generation: effectiveGeneration, dims: effectiveDims });
    }

    const committed = await spaceSummaryActs.commitIndexedChunks({
      tenant: input.tenant,
      scope: `shared:${input.spaceId}`,
      originThreadId: input.threadId,
      sourceKind: "thread",
      sourceId: `thread:${input.threadId}`,
      versionId: merged.versionId,
      sha256: merged.sha256,
      title: merged.title,
      embedModel: effectiveModel,
      embedDims: effectiveDims,
      embedGeneration: effectiveGeneration,
      replaceOtherGenerations: true,
      chunks: merged.chunks.map((ch, idx) => ({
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
      itemCount: merged.totalItems,
      chunkCount: committed.chunkCount,
    };
  } catch (err) {
    if (isCancellation(err)) throw err;
    return {
      status: "skipped",
      itemCount: 0,
      chunkCount: 0,
      reason: err instanceof Error ? err.message.slice(0, 120) : "summary_failed",
    };
  }
}

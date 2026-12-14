/**
 * Context ingestion activities & Redpanda `mb.space.events` consumer (`space-context-stage-1`, Tasks 3.4 & 3.5).
 */
import { createHash } from "node:crypto";
import { Consumer, stringDeserializers } from "@platformatic/kafka";
import type { Client } from "@temporalio/client";
import {
  SPACE_EVENTS_TOPIC,
  SpaceEvent,
  type IndexStatus,
} from "@megabrain/contracts";
import {
  chunkBlocksDocument,
  extractDocumentBlocks,
  type ContextStore,
  type ObjectStore,
} from "@megabrain/space";
import type { SpaceActivityBus } from "@megabrain/stream";
import {
  ingestSourceWorkflowId,
  type ContextIngestActivities,
  type IngestSourceInput,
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

export interface ContextIngestActivityDeps {
  readonly objects: ObjectStore;
  readonly contextStore?: ContextStore;
  readonly spaceActivity?: SpaceActivityBus;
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
      const head = await deps.objects.head(objectKey);
      if (!head) {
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
          : head.versionId !== "null"
            ? head.versionId
            : "v1";
      const bytes = await deps.objects.get(objectKey, resolvedVersionId === "v1" && head.versionId === "null" ? undefined : resolvedVersionId);
      const sha256 = input.sha256 ?? createHash("sha256").update(bytes).digest("hex");
      const mediaType = input.mediaType ?? head.mediaType ?? "application/octet-stream";

      const extracted = await extractDocumentBlocks({
        path: input.sourceId,
        mediaType,
        sha256,
        bytes,
      });

      // Persist structural blocks + plain derived text in S3 `.derived/`
      const blocksKey = deps.objects.key(input.tenant, input.scope, `.derived/${input.sourceId}.blocks.json`);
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

      return {
        skipped: false,
        sha256,
        versionId: resolvedVersionId,
        title: extracted.title,
        ...(input.originThreadId ? { originThreadId: input.originThreadId } : {}),
        chunks: chunks.map((ch) => ({
          chunkIndex: ch.chunkIndex,
          parentId: ch.parentId,
          modality: ch.modality,
          title: ch.title,
          sectionPath: ch.sectionPath,
          body: ch.body,
          embeddingInput: ch.embeddingInput,
          anchor: ch.anchor,
        })),
      };
    },

    async commitIndexedChunks(input) {
      if (!deps.contextStore) return { chunkCount: 0 };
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
        chunks: input.chunks,
      });
      await emitIndexing(deps.spaceActivity, input.tenant, input.scope, input.sourceId, "ready");
      return res;
    },

    async markIndexFailed(input) {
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

    async deleteIndexedSource(input) {
      if (!deps.contextStore) return;
      await deps.contextStore.deleteSource(input.tenant, input.scope, input.sourceKind, input.sourceId);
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

export interface SpaceEventsConsumerDeps {
  readonly client: Client;
  readonly taskQueue?: string;
}

/** Validates a `.strict()` `SpaceEvent` and starts `ingestSourceWorkflow` idempotently. */
export async function handleSpaceEvent(raw: unknown, deps: SpaceEventsConsumerDeps): Promise<{ handled: boolean; workflowId?: string }> {
  const parsed = SpaceEvent.safeParse(raw);
  if (!parsed.success) return { handled: false };
  const ev = parsed.data;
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

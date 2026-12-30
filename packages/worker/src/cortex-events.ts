import { Consumer, stringDeserializers } from "@platformatic/kafka";
import type { Client } from "@temporalio/client";
import type { Redis } from "ioredis";
import { CORTEX_EVENTS_TOPIC, CortexEvent } from "@megabrain/contracts/cortex";
import {
  DEVICE_REVOKED_CHANNEL,
  SPACE_REVOKED_CHANNEL,
  type DeviceRevocations,
  type SpaceRevocationMessage,
  type SpaceRevocations,
} from "@megabrain/stream";
import { cancelSignal, permissionsChangedSignal, reindexContextWorkflowId } from "@megabrain/workflows";
import { DEPLOYMENTS } from "./deployments.js";

export { DEVICE_REVOKED_CHANNEL, SPACE_REVOKED_CHANNEL };

export interface ConnectionCatalogChangedEvent {
  readonly tenant: string;
  readonly connectionId: string;
  readonly kind: "database";
  readonly action: "upserted" | "deleted";
}

/**
 * Bounded asynchronous background queue for `db-catalog-ingest` tasks (`perf-commonize-stage-2`, Task 2.4):
 * - Decouples slow MCP table introspection & embeddings from the latency-critical `mb.cortex.events` consumer.
 * - Coalesces duplicate updates per `(tenant, connectionId)` to the latest action while a job is queued/running.
 */
export class AsyncCatalogSyncQueue {
  private readonly maxConcurrency: number;
  private active = 0;
  private readonly inFlightKeys = new Set<string>();
  private readonly pendingByKey = new Map<string, ConnectionCatalogChangedEvent>();
  private readonly order: string[] = [];
  private readonly idleWaiters: Array<() => void> = [];

  constructor(
    private readonly handler: (ev: ConnectionCatalogChangedEvent) => Promise<void> | void,
    maxConcurrency = 2,
  ) {
    this.maxConcurrency = Math.max(1, Math.trunc(maxConcurrency));
  }

  enqueue(ev: ConnectionCatalogChangedEvent): void {
    const key = `${ev.tenant}\0${ev.connectionId}`;
    const alreadyQueued = this.pendingByKey.has(key);
    this.pendingByKey.set(key, ev);
    if (!alreadyQueued && !this.inFlightKeys.has(key)) {
      this.order.push(key);
    }
    this.pump();
  }

  private pump(): void {
    while (this.active < this.maxConcurrency && this.order.length > 0) {
      const key = this.order.shift()!;
      const ev = this.pendingByKey.get(key);
      if (!ev) continue;
      this.pendingByKey.delete(key);
      this.inFlightKeys.add(key);
      this.active += 1;

      const finish = () => {
        this.active -= 1;
        this.inFlightKeys.delete(key);
        if (this.pendingByKey.has(key)) {
          this.order.push(key);
        }
        this.pump();
        if (this.active === 0 && this.order.length === 0 && this.pendingByKey.size === 0) {
          while (this.idleWaiters.length > 0) {
            this.idleWaiters.shift()?.();
          }
        }
      };

      try {
        const res = this.handler(ev);
        if (res && typeof (res as Promise<void>).then === "function") {
          void (res as Promise<void>)
            .catch((err) => {
              console.warn(`[cortex-events] async db-catalog sync failed for ${ev.connectionId}: ${err instanceof Error ? err.message : String(err)}`);
            })
            .finally(finish);
        } else {
          finish();
        }
      } catch (err) {
        console.warn(`[cortex-events] async db-catalog sync failed for ${ev.connectionId}: ${err instanceof Error ? err.message : String(err)}`);
        finish();
      }
    }
  }

  drain(): Promise<void> {
    if (this.active === 0 && this.order.length === 0 && this.pendingByKey.size === 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }
}

export interface CortexEventDeps {
  readonly client: Client;
  readonly redis: Redis;
  readonly revocations: DeviceRevocations;
  readonly spaceRevocations?: SpaceRevocations;
  readonly farmTaskQueue?: string;
  /** Called immediately when Cortex publishes `llm.embedding_model_changed` (e.g. invalidates EmbeddingClient cache). */
  readonly onEmbeddingModelChanged?: (ev: {
    readonly tenant: string;
    readonly enabled: boolean;
    readonly model?: string;
    readonly dimensions?: number;
    readonly generation: number;
  }) => Promise<void> | void;
  /** Called immediately when Cortex publishes `llm.reranker_model_changed` (invalidates RerankerClient cache, NO reindex). */
  readonly onRerankerModelChanged?: (ev: {
    readonly tenant: string;
    readonly enabled: boolean;
    readonly model?: string;
  }) => Promise<void> | void;
  /** Called when Cortex publishes `policy.context_updated`. */
  readonly onContextPolicyUpdated?: (ev: { readonly tenant: string }) => Promise<void> | void;
  /** Called when Cortex publishes `user.department_changed`. */
  readonly onUserDepartmentChanged?: (ev: {
    readonly tenant: string;
    readonly userIds: readonly string[];
    readonly departmentId?: number | null;
  }) => Promise<void> | void;
  /** Called asynchronously (non-blocking) when Cortex publishes `connection.catalog_changed` (or `connection.closed`). */
  readonly onConnectionCatalogChanged?: (ev: ConnectionCatalogChangedEvent) => Promise<void> | void;
  /** Optional bounded async queue for `onConnectionCatalogChanged` (auto-created by `startCortexEventsConsumer`). */
  readonly catalogSyncQueue?: AsyncCatalogSyncQueue;
  /** Optional callback invoked on `connection.opened`/`connection.closed`/`connection.catalog_changed`/`agent.*` to invalidate 30s caches. */
  readonly onRuntimeCacheInvalidate?: (ev: { readonly type: string; readonly connectionId?: string; readonly agentId?: string }) => void;
  /** Sends the phone verification code and trial notification; without it, such events are ignored. */
  readonly notifications?: {
    sendPhoneCode(tenant: string, userId: string, verificationId: string): Promise<void>;
    sendTest(tenant: string, userId: string, eventId: string): Promise<void>;
  };
}

const quote = (v: string) => `'${v.replace(/'/g, "\\'")}'`;

/** Concurrent in-flight signals: a tenant-wide event (connection.closed) affects thousands of workflows. */
const SIGNAL_CONCURRENCY = 50;

async function signalAll(client: Client, query: string, send: (workflowId: string) => Promise<void>): Promise<number> {
  let n = 0;
  const inFlight = new Set<Promise<void>>();
  const one = async (id: string) => {
    try {
      await send(id);
      n += 1;
    } catch {
      // workflow completed between listing and signaling
    }
  };
  for await (const wf of client.workflow.list({ query: `${query} AND ExecutionStatus = 'Running'` })) {
    const p = one(wf.workflowId).finally(() => inFlight.delete(p));
    inFlight.add(p);
    if (inFlight.size >= SIGNAL_CONCURRENCY) await Promise.race(inFlight);
  }
  await Promise.all(inFlight);
  return n;
}

function dispatchCatalogSyncAsync(deps: CortexEventDeps, ev: ConnectionCatalogChangedEvent): void {
  if (deps.catalogSyncQueue) {
    deps.catalogSyncQueue.enqueue(ev);
    return;
  }
  if (!deps.onConnectionCatalogChanged) return;
  try {
    const res = deps.onConnectionCatalogChanged(ev);
    if (res && typeof (res as Promise<void>).catch === "function") {
      void (res as Promise<void>).catch((err) => {
        console.warn(`[cortex-events] async db-catalog sync failed for ${ev.connectionId}: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
  } catch (err) {
    console.warn(`[cortex-events] async db-catalog sync failed for ${ev.connectionId}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Runtime reaction to a cortex event (spec `run-authorization`, "Reaction to revocation events"; design, decision 8).
 * Affected workflows are found via search attributes. Duplicate event delivery is a no-op:
 * each event is processed once by `id`.
 */
export async function handleCortexEvent(raw: unknown, deps: CortexEventDeps): Promise<{ handled: boolean; affected: number }> {
  const parsed = CortexEvent.safeParse(raw);
  if (!parsed.success) return { handled: false, affected: 0 };
  const e = parsed.data;
  const first = await deps.redis.set(`mb:cortex-event:${e.id}`, "1", "EX", 7 * 86_400, "NX");
  if (first !== "OK") return { handled: false, affected: 0 };
  const { client } = deps;
  const tenant = `tenant = ${quote(e.tenant)}`;
  switch (e.type) {
    case "user.disabled": {
      // User's harness, runs, and watches are stopped, and active gateway caches/connections are immediately revoked.
      const affected = await signalAll(client, `${tenant} AND owner = ${quote(e.userId)}`, (id) =>
        client.workflow.getHandle(id).signal(cancelSignal, { reason: "user disabled" }),
      );
      const msg: SpaceRevocationMessage = { kind: "user_disabled", tenant: e.tenant, spaceId: "*", userId: e.userId };
      await deps.spaceRevocations?.applyMessage(msg);
      await deps.redis.publish(SPACE_REVOKED_CHANNEL, JSON.stringify(msg));
      return { handled: true, affected };
    }
    case "agent.stopped":
      deps.onRuntimeCacheInvalidate?.({ type: e.type, agentId: e.agentId });
      return { handled: true, affected: await signalAll(client, `${tenant} AND agent = ${quote(e.agentId)}`, (id) => client.workflow.getHandle(id).signal(cancelSignal, { reason: "agent stopped" })) };
    case "user.roles_changed":
      return { handled: true, affected: await signalAll(client, `${tenant} AND owner = ${quote(e.userId)}`, (id) => client.workflow.getHandle(id).signal(permissionsChangedSignal, { eventId: e.id })) };
    case "connection.closed": {
      deps.onRuntimeCacheInvalidate?.({ type: e.type, connectionId: e.connectionId });
      dispatchCatalogSyncAsync(deps, {
        tenant: e.tenant,
        connectionId: e.connectionId,
        kind: "database",
        action: "deleted",
      });
      return { handled: true, affected: await signalAll(client, tenant, (id) => client.workflow.getHandle(id).signal(permissionsChangedSignal, { eventId: e.id })) };
    }
    case "connection.opened":
      deps.onRuntimeCacheInvalidate?.({ type: e.type, connectionId: e.connectionId });
      // Connection tools are returned to permissions: runs recompute them on renewal.
      return { handled: true, affected: await signalAll(client, tenant, (id) => client.workflow.getHandle(id).signal(permissionsChangedSignal, { eventId: e.id })) };
    case "connection.catalog_changed": {
      deps.onRuntimeCacheInvalidate?.({ type: e.type, connectionId: e.connectionId });
      dispatchCatalogSyncAsync(deps, {
        tenant: e.tenant,
        connectionId: e.connectionId,
        kind: e.kind,
        action: e.action,
      });
      return { handled: true, affected: 0 };
    }
    case "user.enabled":
      return { handled: true, affected: 0 };
    case "agent.resumed":
      deps.onRuntimeCacheInvalidate?.({ type: e.type, agentId: e.agentId });
      // Stopped runs do not resume; new ones will be authorized by cortex when issuing a token.
      return { handled: true, affected: 0 };
    case "device.revoked": {
      const at = Date.parse(e.revokedAt);
      await deps.revocations.revoke(e.deviceId, at);
      await deps.redis.publish(DEVICE_REVOKED_CHANNEL, JSON.stringify({ deviceId: e.deviceId, revokedAt: at }));
      return { handled: true, affected: 0 };
    }
    case "user.phone_verification_requested":
      // Phone verification code is sent via WhatsApp (cortex spec `notification-channels`).
      await deps.notifications?.sendPhoneCode(e.tenant, e.userId, e.verificationId);
      return { handled: deps.notifications !== undefined, affected: 0 };
    case "user.test_notification_requested":
      await deps.notifications?.sendTest(e.tenant, e.userId, e.id);
      return { handled: deps.notifications !== undefined, affected: 0 };
    case "space.member_removed": {
      const affected = await signalAll(
        client,
        `${tenant} AND space = ${quote(e.spaceId)} AND owner = ${quote(e.userId)} AND kind IN ('agent_run', 'recurring')`,
        (id) => client.workflow.getHandle(id).signal(cancelSignal, { reason: "space member removed" }),
      );
      const msg: SpaceRevocationMessage = { kind: "member_removed", tenant: e.tenant, spaceId: e.spaceId, userId: e.userId };
      await deps.spaceRevocations?.applyMessage(msg);
      await deps.redis.publish(SPACE_REVOKED_CHANNEL, JSON.stringify(msg));
      return { handled: true, affected };
    }
    case "space.member_role_changed": {
      const query = `${tenant} AND space = ${quote(e.spaceId)} AND owner = ${quote(e.userId)} AND kind IN ('agent_run', 'recurring')`;
      const affected =
        e.role === "viewer"
          ? await signalAll(client, query, (id) => client.workflow.getHandle(id).signal(cancelSignal, { reason: "space role changed to viewer" }))
          : await signalAll(client, query, (id) => client.workflow.getHandle(id).signal(permissionsChangedSignal, { eventId: e.id }));
      const msg: SpaceRevocationMessage = { kind: "member_role_changed", tenant: e.tenant, spaceId: e.spaceId, userId: e.userId, role: e.role };
      await deps.redis.publish(SPACE_REVOKED_CHANNEL, JSON.stringify(msg));
      return { handled: true, affected };
    }
    case "space.roster_changed": {
      const affected = await signalAll(
        client,
        `${tenant} AND space = ${quote(e.spaceId)} AND kind IN ('agent_run', 'recurring')`,
        (id) => client.workflow.getHandle(id).signal(permissionsChangedSignal, { eventId: e.id }),
      );
      const msg: SpaceRevocationMessage = { kind: "roster_changed", tenant: e.tenant, spaceId: e.spaceId };
      await deps.redis.publish(SPACE_REVOKED_CHANNEL, JSON.stringify(msg));
      return { handled: true, affected };
    }
    case "space.archived": {
      const affected = await signalAll(
        client,
        `${tenant} AND space = ${quote(e.spaceId)}`,
        (id) => client.workflow.getHandle(id).signal(cancelSignal, { reason: "space archived" }),
      );
      const msg: SpaceRevocationMessage = { kind: "archived", tenant: e.tenant, spaceId: e.spaceId };
      await deps.spaceRevocations?.applyMessage(msg);
      await deps.redis.publish(SPACE_REVOKED_CHANNEL, JSON.stringify(msg));
      return { handled: true, affected };
    }
    case "llm.embedding_model_changed": {
      await deps.onEmbeddingModelChanged?.({
        tenant: e.tenant,
        enabled: e.enabled,
        ...(e.model ? { model: e.model } : {}),
        ...(e.dimensions !== undefined ? { dimensions: e.dimensions } : {}),
        generation: e.generation,
      });
      // Cancel any previous running reindex workflow for older generations of this tenant
      let cancelled = 0;
      for (let prevGen = Math.max(1, e.generation - 5); prevGen < e.generation; prevGen += 1) {
        const prevId = reindexContextWorkflowId(e.tenant, prevGen);
        try {
          await client.workflow.getHandle(prevId).cancel();
          cancelled += 1;
        } catch {
          // Not running or already completed
        }
      }
      if (e.enabled && e.model && e.dimensions && e.generation > 0) {
        const wfId = reindexContextWorkflowId(e.tenant, e.generation);
        try {
          await client.workflow.start("reindexContextWorkflow", {
            workflowId: wfId,
            taskQueue: deps.farmTaskQueue ?? DEPLOYMENTS.farm.taskQueue,
            args: [
              {
                tenant: e.tenant,
                generation: e.generation,
                dimensions: e.dimensions,
                model: e.model,
                concurrency: 4,
              },
            ],
          });
        } catch {
          // Already started for this generation
        }
      }
      return { handled: true, affected: cancelled };
    }
    case "llm.reranker_model_changed": {
      // Reranker change NEVER triggers vector reindexing; only invalidates the reranker config cache.
      await deps.onRerankerModelChanged?.({
        tenant: e.tenant,
        enabled: e.enabled,
        ...(e.model ? { model: e.model } : {}),
      });
      return { handled: true, affected: 0 };
    }
    case "policy.context_updated": {
      await deps.onContextPolicyUpdated?.({ tenant: e.tenant });
      const affected = await signalAll(client, tenant, (id) =>
        client.workflow.getHandle(id).signal(permissionsChangedSignal, { eventId: e.id }),
      );
      return { handled: true, affected };
    }
    case "user.department_changed": {
      await deps.onUserDepartmentChanged?.({
        tenant: e.tenant,
        userIds: e.userIds,
        ...(e.departmentId !== undefined ? { departmentId: e.departmentId } : {}),
      });
      let affected = 0;
      for (const uid of e.userIds) {
        affected += await signalAll(client, `${tenant} AND owner = ${quote(uid)}`, (id) =>
          client.workflow.getHandle(id).signal(permissionsChangedSignal, { eventId: e.id }),
        );
      }
      return { handled: true, affected };
    }
  }
}

/** Redpanda consumer for `mb.cortex.events`. */
export async function startCortexEventsConsumer(brokers: string[], deps: CortexEventDeps, groupId = "megabrain-core-cortex-events"): Promise<{ close(): Promise<void> }> {
  const ownedCatalogQueue =
    !deps.catalogSyncQueue && deps.onConnectionCatalogChanged
      ? new AsyncCatalogSyncQueue(deps.onConnectionCatalogChanged, 2)
      : undefined;
  const effectiveDeps: CortexEventDeps = ownedCatalogQueue ? { ...deps, catalogSyncQueue: ownedCatalogQueue } : deps;

  const consumer = new Consumer({ groupId, clientId: "megabrain-core", bootstrapBrokers: brokers, deserializers: stringDeserializers });
  const stream = await consumer.consume({ autocommit: true, topics: [CORTEX_EVENTS_TOPIC], sessionTimeout: 10_000, heartbeatInterval: 500, mode: "latest" } as never);
  void (async () => {
    for await (const message of stream as AsyncIterable<{ value: string }>) {
      try {
        await handleCortexEvent(JSON.parse(message.value), effectiveDeps);
      } catch {
        // parse or Temporal error: fallback limit is the authority token expiry
      }
    }
  })();
  return {
    async close() {
      await stream.close?.();
      await consumer.close(true);
      await ownedCatalogQueue?.drain();
    },
  };
}

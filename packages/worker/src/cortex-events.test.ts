import { describe, expect, it, vi } from "vitest";
import { SPACE_REVOKED_CHANNEL } from "@megabrain/stream";
import { AsyncCatalogSyncQueue, handleCortexEvent, type ConnectionCatalogChangedEvent, type CortexEventDeps } from "./cortex-events.js";

function makeEventDeps() {
  const published: Array<{ channel: string; payload: unknown }> = [];
  const signals: Array<{ workflowId: string; reason?: string }> = [];
  const seen = new Set<string>();

  const redis = {
    set: vi.fn(async (key: string) => {
      if (seen.has(key)) return null;
      seen.add(key);
      return "OK";
    }),
    publish: vi.fn(async (channel: string, msg: string) => {
      published.push({ channel, payload: JSON.parse(msg) });
      return 1;
    }),
  };

  const client = {
    workflow: {
      list: vi.fn(() =>
        (async function* () {
          yield { workflowId: "harness/acme/user:7" };
        })(),
      ),
      getHandle: vi.fn((workflowId: string) => ({
        signal: vi.fn(async (_sig: unknown, arg: { reason?: string }) => {
          signals.push({ workflowId, ...(arg?.reason ? { reason: arg.reason } : {}) });
        }),
        cancel: vi.fn(async () => undefined),
      })),
      start: vi.fn(async () => undefined),
    },
  };

  const deps = {
    client,
    redis,
    revocations: { revoke: vi.fn(async () => undefined) },
  } as unknown as CortexEventDeps;

  return { deps, published, signals, client };
}

describe("workspace-search: cortex-events публикация user_disabled на mb:space-revoked", () => {
  it("публикует { kind: 'user_disabled', tenant, spaceId: '*', userId } при user.disabled", async () => {
    const { deps, published, signals } = makeEventDeps();
    const res = await handleCortexEvent(
      {
        id: "evt-user-disabled-1",
        type: "user.disabled",
        time: "2026-12-11T12:00:00.000Z",
        tenant: "acme",
        pv: 9,
        userId: "user:7",
      },
      deps,
    );

    expect(res).toEqual({ handled: true, affected: 1 });
    expect(signals).toEqual([{ workflowId: "harness/acme/user:7", reason: "user disabled" }]);
    expect(published).toEqual([
      {
        channel: SPACE_REVOKED_CHANNEL,
        payload: { kind: "user_disabled", tenant: "acme", spaceId: "*", userId: "user:7" },
      },
    ]);
  });

  it("сбрасывает кэш эмбеддингов и запускает reindexContextWorkflow при llm.embedding_model_changed", async () => {
    const { deps, client } = makeEventDeps();
    const invalidated: number[] = [];
    const res = await handleCortexEvent(
      {
        id: "evt-emb-changed-1",
        type: "llm.embedding_model_changed",
        time: "2026-12-13T00:00:00.000Z",
        tenant: "acme",
        pv: 10,
        enabled: true,
        model: "text-embedding-3-large",
        dimensions: 3072,
        generation: 3,
      },
      {
        ...deps,
        onEmbeddingModelChanged: (ev) => {
          invalidated.push(ev.generation);
        },
      },
    );

    expect(res.handled).toBe(true);
    expect(invalidated).toEqual([3]);
    expect(client.workflow.start).toHaveBeenCalledWith(
      "reindexContextWorkflow",
      expect.objectContaining({
        workflowId: "reindex/acme/gen-3",
        args: [{ tenant: "acme", generation: 3, dimensions: 3072, model: "text-embedding-3-large", concurrency: 4 }],
      }),
    );
  });

  it("вызывает onConnectionCatalogChanged при connection.catalog_changed и при connection.closed", async () => {
    const { deps } = makeEventDeps();
    const seen: Array<{ connectionId: string; action: string }> = [];
    const onConnectionCatalogChanged = (ev: { connectionId: string; action: string }) => {
      seen.push({ connectionId: ev.connectionId, action: ev.action });
    };

    const upRes = await handleCortexEvent(
      {
        id: "evt-db-cat-1",
        type: "connection.catalog_changed",
        time: "2026-12-15T00:00:00.000Z",
        tenant: "acme",
        pv: 11,
        connectionId: "mcp:pg_sales",
        kind: "database",
        action: "upserted",
      },
      { ...deps, onConnectionCatalogChanged },
    );
    expect(upRes).toEqual({ handled: true, affected: 0 });

    const closeRes = await handleCortexEvent(
      {
        id: "evt-db-close-1",
        type: "connection.closed",
        time: "2026-12-15T00:01:00.000Z",
        tenant: "acme",
        pv: 12,
        connectionId: "mcp:pg_sales",
      },
      { ...deps, onConnectionCatalogChanged },
    );
    expect(closeRes.handled).toBe(true);
    expect(seen).toEqual([
      { connectionId: "mcp:pg_sales", action: "upserted" },
      { connectionId: "mcp:pg_sales", action: "deleted" },
    ]);
  });

  it("Stage 5: llm.reranker_model_changed сбрасывает кэш без переиндексации; policy.context_updated и user.department_changed сигналят воркфлоу", async () => {
    const { deps, client, signals } = makeEventDeps();
    const rerankerCalls: Array<{ enabled: boolean; model?: string }> = [];
    const policyCalls: string[] = [];
    const deptCalls: Array<{ userIds: readonly string[]; departmentId?: number | null }> = [];

    const rrRes = await handleCortexEvent(
      {
        id: "evt-rr-1",
        type: "llm.reranker_model_changed",
        time: "2026-12-17T00:00:00.000Z",
        tenant: "acme",
        pv: 20,
        enabled: true,
        model: "rerank-v3.5",
      },
      {
        ...deps,
        onRerankerModelChanged: (ev) => {
          rerankerCalls.push({ enabled: ev.enabled, ...(ev.model ? { model: ev.model } : {}) });
        },
      },
    );
    expect(rrRes).toEqual({ handled: true, affected: 0 });
    expect(rerankerCalls).toEqual([{ enabled: true, model: "rerank-v3.5" }]);
    // Reranker change MUST NOT start reindexContextWorkflow!
    expect(client.workflow.start).not.toHaveBeenCalled();

    const polRes = await handleCortexEvent(
      {
        id: "evt-pol-1",
        type: "policy.context_updated",
        time: "2026-12-17T00:01:00.000Z",
        tenant: "acme",
        pv: 21,
      },
      {
        ...deps,
        onContextPolicyUpdated: (ev) => {
          policyCalls.push(ev.tenant);
        },
      },
    );
    expect(polRes).toEqual({ handled: true, affected: 1 });
    expect(policyCalls).toEqual(["acme"]);

    const deptRes = await handleCortexEvent(
      {
        id: "evt-dept-1",
        type: "user.department_changed",
        time: "2026-12-17T00:02:00.000Z",
        tenant: "acme",
        pv: 22,
        userIds: ["user:7", "user:8"],
        departmentId: 20,
      },
      {
        ...deps,
        onUserDepartmentChanged: (ev) => {
          deptCalls.push({ userIds: ev.userIds, ...(ev.departmentId !== undefined ? { departmentId: ev.departmentId } : {}) });
        },
      },
    );
    expect(deptRes).toEqual({ handled: true, affected: 2 });
    expect(deptCalls).toEqual([{ userIds: ["user:7", "user:8"], departmentId: 20 }]);
    expect(signals.length).toBeGreaterThanOrEqual(2);
  });

  it("perf-commonize-stage-2 (2.4): slow connection.catalog_changed never blocks user.disabled revocation and coalesces duplicate updates", async () => {
    const { deps, published, signals } = makeEventDeps();

    // Deferred promise simulating a slow (multi-second) MCP introspection + embedding call
    let releaseFirstSync!: () => void;
    const firstSyncDone = new Promise<void>((resolve) => {
      releaseFirstSync = resolve;
    });
    const observed: Array<{ connectionId: string; action: string }> = [];
    let firstCall = true;
    const queue = new AsyncCatalogSyncQueue(async (ev: ConnectionCatalogChangedEvent) => {
      observed.push({ connectionId: ev.connectionId, action: ev.action });
      if (firstCall) {
        firstCall = false;
        await firstSyncDone;
      }
    }, 2);

    const invalidated: Array<{ type: string; connectionId?: string; agentId?: string }> = [];
    const eventDeps: CortexEventDeps = {
      ...deps,
      catalogSyncQueue: queue,
      onRuntimeCacheInvalidate: (ev) => invalidated.push(ev),
    };

    // 1. Slow catalog_changed returns IMMEDIATELY without waiting for firstSyncDone
    const catRes = await handleCortexEvent(
      {
        id: "evt-slow-cat-1",
        type: "connection.catalog_changed",
        time: "2026-12-17T01:00:00.000Z",
        tenant: "acme",
        pv: 30,
        connectionId: "mcp:pg_slow",
        kind: "database",
        action: "upserted",
      },
      eventDeps,
    );
    expect(catRes).toEqual({ handled: true, affected: 0 });
    expect(invalidated).toEqual([{ type: "connection.catalog_changed", connectionId: "mcp:pg_slow" }]);

    // 2. While catalog sync is still blocked, user.disabled completes immediately!
    const disRes = await handleCortexEvent(
      {
        id: "evt-user-dis-fast",
        type: "user.disabled",
        time: "2026-12-17T01:00:01.000Z",
        tenant: "acme",
        pv: 31,
        userId: "user:7",
      },
      eventDeps,
    );
    expect(disRes).toEqual({ handled: true, affected: 1 });
    expect(signals).toEqual([{ workflowId: "harness/acme/user:7", reason: "user disabled" }]);
    expect(published).toEqual([
      {
        channel: SPACE_REVOKED_CHANNEL,
        payload: { kind: "user_disabled", tenant: "acme", spaceId: "*", userId: "user:7" },
      },
    ]);

    // 3. Multiple updates for the same connection while in-flight coalesce to the latest action
    queue.enqueue({ tenant: "acme", connectionId: "mcp:pg_slow", kind: "database", action: "upserted" });
    queue.enqueue({ tenant: "acme", connectionId: "mcp:pg_slow", kind: "database", action: "deleted" });

    // Unblock first sync and drain background queue
    releaseFirstSync();
    await queue.drain();

    expect(observed).toEqual([
      { connectionId: "mcp:pg_slow", action: "upserted" },
      { connectionId: "mcp:pg_slow", action: "deleted" },
    ]);
  });
});

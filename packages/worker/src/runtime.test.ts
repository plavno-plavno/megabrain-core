import { describe, expect, it, vi } from "vitest";
import { PostgresContextStore, PostgresThreadStateStore, PostgresWorkspaceSearchStore } from "@megabrain/space";
import { createRuntimeCortexCaches, createSharedRuntimeStores } from "./runtime.js";

const BASE_S3 = {
  endpoint: "http://127.0.0.1:9000",
  bucket: "megabrain-test",
  accessKeyId: "test-key",
  secretAccessKey: "test-secret",
};

describe("createSharedRuntimeStores (perf-commonize-stage-2, Task 2.4)", () => {
  it("shares 1 pg.Pool across ThreadState, WorkspaceSearch, and ContextDb and 1 S3Client across ObjectStore and S3BlobStore in Single-DB mode", async () => {
    const stores = createSharedRuntimeStores({
      s3: BASE_S3,
      spaceDbUrl: "postgres://megabrain:secret@127.0.0.1:5432/megabrain",
      contextDbPoolMax: 12,
    });

    expect(stores.sharedSpacePool).toBeDefined();
    expect(stores.threadState).toBeInstanceOf(PostgresThreadStateStore);
    expect(stores.workspaceSearch).toBeInstanceOf(PostgresWorkspaceSearchStore);
    expect(stores.contextStore).toBeInstanceOf(PostgresContextStore);

    const threadStore = stores.threadState as PostgresThreadStateStore;
    const searchStore = stores.workspaceSearch as PostgresWorkspaceSearchStore;
    const ctxStore = stores.contextStore as PostgresContextStore;

    // Strictly 1 shared pg.Pool instance in Single-DB mode
    expect(threadStore.pool).toBe(stores.sharedSpacePool);
    expect(searchStore.pool).toBe(stores.sharedSpacePool);
    expect(ctxStore.db.writePool).toBe(stores.sharedSpacePool);
    expect(ctxStore.db.readPool).toBe(stores.sharedSpacePool);

    // Strictly 1 shared S3Client instance between ObjectStore and S3BlobStore
    expect(stores.blobs.client).toBe(stores.spaceObjects.client);

    // Unified close() calls pool.end() strictly once (non-owning stores do not end the shared pool)
    const endSpy = vi.spyOn(stores.sharedSpacePool!, "end");
    const destroySpy = vi.spyOn(stores.spaceObjects.client, "destroy");
    await stores.close();
    expect(endSpy).toHaveBeenCalledTimes(1);
    expect(destroySpy).toHaveBeenCalledTimes(1);
  });

  it("keeps a dedicated ContextDb pool in Split-DB mode while sharing space pool & S3Client", async () => {
    const stores = createSharedRuntimeStores({
      s3: BASE_S3,
      spaceDbUrl: "postgres://megabrain:secret@127.0.0.1:5432/megabrain_space",
      contextDbUrl: "postgres://megabrain:secret@127.0.0.1:5433/megabrain_context",
    });

    const threadStore = stores.threadState as PostgresThreadStateStore;
    const searchStore = stores.workspaceSearch as PostgresWorkspaceSearchStore;
    const ctxStore = stores.contextStore as PostgresContextStore;

    expect(threadStore.pool).toBe(stores.sharedSpacePool);
    expect(searchStore.pool).toBe(stores.sharedSpacePool);
    expect(ctxStore.db.writePool).not.toBe(stores.sharedSpacePool);
    expect(stores.blobs.client).toBe(stores.spaceObjects.client);

    const spaceEndSpy = vi.spyOn(stores.sharedSpacePool!, "end");
    const ctxEndSpy = vi.spyOn(ctxStore.db.writePool, "end");
    await stores.close();
    expect(spaceEndSpy).toHaveBeenCalledTimes(1);
    expect(ctxEndSpy).toHaveBeenCalledTimes(1);
  });
});

describe("createRuntimeCortexCaches (perf-commonize-stage-2, Task 3.3)", () => {
  it("coalesces concurrent engines/connections/llm-connections loads with 30s TTL and invalidates on cortex events", async () => {
    let clock = 500_000;
    const loadHarnessEngines = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 15));
      return { defaultEngine: "megabrain" as const, overrides: {} };
    });
    const loadLlmConnections = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 15));
      return [] as never[];
    });
    const loadConnection = vi.fn(async (id: string) => {
      await new Promise((r) => setTimeout(r, 15));
      return { id, kind: "mcp", status: "open", transport: { type: "streamable-http", url: `http://${id}` }, auth: { mode: "none" } } as never;
    });

    const caches = createRuntimeCortexCaches(
      { cortexUrl: "http://cortex.local", cortexToken: "tok" },
      { ttlMs: 30_000, now: () => clock, loadHarnessEngines, loadLlmConnections, loadConnection },
    );

    const ac = new AbortController();
    // Singleflight deduplication on concurrent calls
    await Promise.all([
      caches.getHarnessEngines(ac.signal),
      caches.getHarnessEngines(ac.signal),
      caches.getLlmConnections(),
      caches.getLlmConnections(),
      caches.getConnection("mcp:erp"),
      caches.getConnection("mcp:erp"),
      caches.getConnection("mcp:crm"),
    ]);
    expect(loadHarnessEngines).toHaveBeenCalledTimes(1);
    expect(loadLlmConnections).toHaveBeenCalledTimes(1);
    expect(loadConnection).toHaveBeenCalledTimes(2);

    // Seed instructions & mcpCatalog caches
    await caches.instructionsCache.getOrLoad("sales@1:blob://a", async () => ({ system: "sales", skills: [] }));
    await caches.instructionsCache.getOrLoad("support@1:blob://b", async () => ({ system: "support", skills: [] }));
    await caches.mcpCatalogCache.getOrLoad("mcp:erp", async () => ({ q: { description: "q", inputSchema: {} } }));
    await caches.mcpCatalogCache.getOrLoad("mcp:crm", async () => ({ d: { description: "d", inputSchema: {} } }));

    // connection.closed for mcp:erp invalidates mcp:erp, engines & llmConnections, but preserves mcp:crm & instructions
    caches.invalidate({ type: "connection.closed", connectionId: "mcp:erp" });
    expect(caches.mcpCatalogCache.size).toBe(1);
    await Promise.all([
      caches.getHarnessEngines(ac.signal),
      caches.getLlmConnections(),
      caches.getConnection("mcp:erp"),
      caches.getConnection("mcp:crm"),
    ]);
    expect(loadHarnessEngines).toHaveBeenCalledTimes(2);
    expect(loadLlmConnections).toHaveBeenCalledTimes(2);
    expect(loadConnection).toHaveBeenCalledTimes(3); // mcp:erp reloaded, mcp:crm stayed cached

    // agent.stopped for sales invalidates only sales@* instructions
    caches.invalidate({ type: "agent.stopped", agentId: "sales" });
    expect(caches.instructionsCache.size).toBe(1);

    // After 30s TTL expires -> crm connection reloads
    clock += 31_000;
    await caches.getConnection("mcp:crm");
    expect(loadConnection).toHaveBeenCalledTimes(4);
  });
});

import { describe, expect, it, vi } from "vitest";
import { InMemoryContextStore } from "./context-store.js";
import { reconcileSpaceContext, type ReconcileFileRow } from "./context-reconcile.js";

describe("reconcileSpaceContext without N+1 or 1000-row orphan truncation (Stage 2 Task 2.2)", () => {
  it("сверяет 500 активных файлов и удаляет сирот за пределами 1 000 без единого вызова getSourceStatus", async () => {
    const store = new InMemoryContextStore();
    const getStatusSpy = vi.spyOn(store, "getSourceStatus");

    // Seed 1 250 indexed sources: first 500 match active files (10 with stale sha256), remaining 750 are orphans!
    const activeFiles: ReconcileFileRow[] = [];
    for (let i = 0; i < 1250; i += 1) {
      const id = `docs/doc-${String(i).padStart(4, "0")}.md`;
      const sha = i < 10 ? "old-sha" : `sha-${i}`;
      await store.upsertSourceStatus({
        tenant: "acme",
        scope: "shared:spc_1",
        sourceKind: "file",
        sourceId: id,
        versionId: "v1",
        sha256: sha,
        title: id,
        status: "ready",
        chunkCount: 1,
      });
      if (i < 500) {
        activeFiles.push({
          tenant: "acme",
          scope: "shared:spc_1",
          path: id,
          versionId: "v1",
          sha256: `sha-${i}`,
          mediaType: "text/markdown",
        });
      }
    }
    // Also 5 brand-new files not yet in context store
    for (let i = 0; i < 5; i += 1) {
      activeFiles.push({
        tenant: "acme",
        scope: "shared:spc_1",
        path: `docs/new-${i}.md`,
        versionId: "v1",
        sha256: `new-sha-${i}`,
        mediaType: "text/markdown",
      });
    }

    const enqueued: string[] = [];
    const stats = await reconcileSpaceContext("acme", {
      listActiveFiles: async () => activeFiles,
      contextStore: store,
      enqueueIngest: async (f) => {
        enqueued.push(f.path);
      },
      pageSize: 300,
    });

    expect(getStatusSpy).not.toHaveBeenCalled();
    expect(stats.checked).toBe(505);
    expect(stats.enqueued).toBe(15); // 10 stale sha + 5 new
    expect(stats.deletedOrphans).toBe(750); // all orphans deleted including beyond index 1 000!
    expect(enqueued).toHaveLength(15);

    // Confirm remaining non-deleted indexed sources == 500
    const remaining = await store.listReadySourcesCursor("acme", null, 1000);
    expect(remaining.items).toHaveLength(500);
    expect(remaining.nextCursor).toBeNull();
  });
});

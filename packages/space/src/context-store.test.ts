import { describe, expect, it } from "vitest";
import { MemoryWorkspaceSearchStore } from "@megabrain/stream";
import {
  buildEffectiveContextPlan,
  formatHalfvecLiteral,
  InMemoryContextStore,
  scopeLevelWeight,
} from "./context-store.js";
import { reconcileSpaceContext } from "./context-reconcile.js";

function unitVec(dims: number, hotIndex: number): number[] {
  const v = new Array<number>(dims).fill(0);
  v[hotIndex % dims] = 1;
  return v;
}

describe("context-store unit", () => {
  it("builds EffectiveContextPlan strictly excluding personal:* inside shared Spaces", () => {
    const sharedPlan = buildEffectiveContextPlan({
      tenant: "acme",
      userId: "user:42",
      spaceId: "shared:spc_1",
      threadId: "pricing",
      deptAncestors: [1, 4, 12],
    });
    expect(sharedPlan.isSharedSpace).toBe(true);
    expect(sharedPlan.allowedScopes).toEqual(["shared:spc_1", "dept:1", "dept:4", "dept:12", "company:acme"]);
    expect(sharedPlan.allowedScopes.some((s) => s.startsWith("personal:"))).toBe(false);

    const personalPlan = buildEffectiveContextPlan({
      tenant: "acme",
      userId: "user:42",
      deptAncestors: [1, 4],
    });
    expect(personalPlan.isSharedSpace).toBe(false);
    expect(personalPlan.allowedScopes).toEqual(["personal:user:42", "dept:1", "dept:4", "company:acme"]);
  });

  it("ranks origin_thread_id higher than Space > Dept > Company", () => {
    expect(scopeLevelWeight("shared:spc_1", "pricing", "pricing")).toBe(1.25);
    expect(scopeLevelWeight("shared:spc_1", "other", "pricing")).toBe(1.1);
    expect(scopeLevelWeight("dept:4", null, "pricing")).toBe(1.05);
    expect(scopeLevelWeight("company:acme", null, "pricing")).toBe(1.0);
  });

  it("isolates personal files from shared Space search and supports hybrid RRF + origin_thread_id boost", async () => {
    const store = new InMemoryContextStore();

    // Personal secret file
    await store.replaceSourceChunks({
      tenant: "acme",
      scope: "personal:user:42",
      sourceKind: "file",
      sourceId: "docs/salary-notes.md",
      versionId: "v1",
      title: "Salary Notes",
      embedModel: "bge-m3",
      embedDims: 64,
      embedGeneration: 1,
      chunks: [
        {
          chunkIndex: 0,
          parentId: "sec:root",
          modality: "text",
          title: "Salary Notes",
          sectionPath: "",
          body: "Секретная зарплата и скидка 7% для Ромашки",
          anchor: { kind: "doc", paragraph: 0, quote: "Секретная зарплата" },
          embedding: unitVec(64, 1),
        },
      ],
    });

    // Shared Space file uploaded in thread #pricing
    await store.replaceSourceChunks({
      tenant: "acme",
      scope: "shared:spc_1",
      originThreadId: "pricing",
      sourceKind: "file",
      sourceId: "inbox/romashka-brief.pdf",
      versionId: "v1",
      title: "romashka-brief.pdf",
      embedModel: "bge-m3",
      embedDims: 64,
      embedGeneration: 1,
      chunks: [
        {
          chunkIndex: 0,
          parentId: "page:4",
          modality: "text",
          title: "romashka-brief.pdf",
          sectionPath: "Стр. 4",
          body: "Условия оплаты и скидка 7% для клиента Ромашка",
          anchor: { kind: "pdf", page: 4, quote: "скидка 7%" },
          embedding: unitVec(64, 1),
        },
      ],
    });

    // Shared Space file from another thread
    await store.replaceSourceChunks({
      tenant: "acme",
      scope: "shared:spc_1",
      originThreadId: "other",
      sourceKind: "file",
      sourceId: "docs/general-pricing.pdf",
      versionId: "v1",
      title: "general-pricing.pdf",
      embedModel: "bge-m3",
      embedDims: 64,
      embedGeneration: 1,
      chunks: [
        {
          chunkIndex: 0,
          parentId: "page:1",
          modality: "text",
          title: "general-pricing.pdf",
          sectionPath: "Стр. 1",
          body: "Общие условия и скидка 7% для клиента Ромашка",
          anchor: { kind: "pdf", page: 1, quote: "Общие условия" },
          embedding: unitVec(64, 1),
        },
      ],
    });

    const plan = buildEffectiveContextPlan({ tenant: "acme", userId: "user:42", spaceId: "shared:spc_1", threadId: "pricing" });
    const res = await store.search({
      plan,
      query: "скидка Ромашка зарплата",
      queryEmbedding: unitVec(64, 1),
      limit: 5,
      mode: "tool",
      runId: "run-1",
    });

    expect(res.degraded).toBe(false);
    expect(res.containsSharedContext).toBe(true);
    expect(res.hits.some((h) => h.scope.startsWith("personal:"))).toBe(false);
    // File from originating thread #pricing ranks #1 over general Space file
    expect(res.hits[0]?.sourceId).toBe("inbox/romashka-brief.pdf");
    expect(res.hits[0]?.anchor).toEqual({ kind: "pdf", page: 4, quote: "скидка 7%" });
    expect(res.hits[0]?.untrusted).toBe(true);
    // Still visible from another thread in the same Space
    const otherPlan = buildEffectiveContextPlan({ tenant: "acme", userId: "user:42", spaceId: "shared:spc_1", threadId: "order-prep" });
    const otherRes = await store.search({ plan: otherPlan, query: "Ромашка", queryEmbedding: unitVec(64, 1), limit: 5, mode: "tool" });
    expect(otherRes.hits.some((h) => h.sourceId === "inbox/romashka-brief.pdf")).toBe(true);
    expect(store.retrievalLog.length).toBe(1);
  });

  it("supports blue/green generation activation and graceful degradation to WorkspaceSearchStore", async () => {
    const fallback = new MemoryWorkspaceSearchStore();
    await fallback.upsert({
      tenant: "acme",
      scope: "shared:spc_1",
      entityType: "file",
      entityId: "docs/reglament.pdf",
      spaceId: "spc_1",
      filePath: "docs/reglament.pdf",
      title: "Регламент закупок",
      body: "Акцепт CFO обязателен при скидке свыше 5%",
      updatedAt: new Date().toISOString(),
    });
    const store = new InMemoryContextStore(fallback);

    await store.replaceSourceChunks({
      tenant: "acme",
      scope: "shared:spc_1",
      sourceKind: "file",
      sourceId: "docs/reglament.pdf",
      versionId: "v1",
      title: "Регламент закупок",
      embedModel: "bge-m3",
      embedDims: 64,
      embedGeneration: 1,
      chunks: [
        {
          chunkIndex: 0,
          parentId: "page:4",
          modality: "text",
          title: "Регламент закупок",
          sectionPath: "Стр. 4",
          body: "Акцепт CFO обязателен при скидке свыше 5%",
          anchor: { kind: "pdf", page: 4 },
          embedding: unitVec(64, 2),
        },
      ],
    });

    // Build generation 2 in background (128 dims) while gen 1 stays active
    await store.replaceSourceChunks({
      tenant: "acme",
      scope: "shared:spc_1",
      sourceKind: "file",
      sourceId: "docs/reglament.pdf",
      versionId: "v1",
      title: "Регламент закупок",
      embedModel: "text-embedding-3-small",
      embedDims: 128,
      embedGeneration: 2,
      replaceOtherGenerations: false,
      chunks: [
        {
          chunkIndex: 0,
          parentId: "page:4",
          modality: "text",
          title: "Регламент закупок",
          sectionPath: "Стр. 4",
          body: "Акцепт CFO обязателен при скидке свыше 5%",
          anchor: { kind: "pdf", page: 4 },
          embedding: unitVec(128, 3),
        },
      ],
    });

    const stateBefore = await store.getIndexState("acme");
    expect(stateBefore.activeGeneration).toBe(1);

    const switched = await store.activateGeneration("acme", { generation: 2, dims: 128, model: "text-embedding-3-small" });
    expect(switched.previousGeneration).toBe(1);
    const stateAfter = await store.getIndexState("acme");
    expect(stateAfter.activeGeneration).toBe(2);
    expect(stateAfter.activeDims).toBe(128);

    // Graceful degradation when Context DB is unavailable
    store.simulateUnavailable = true;
    const plan = buildEffectiveContextPlan({ tenant: "acme", userId: "user:42", spaceId: "shared:spc_1" });
    const degraded = await store.search({ plan, query: "CFO", limit: 5, mode: "ambient" });
    expect(degraded.degraded).toBe(true);
    expect(degraded.degradedReason).toBe("context_db_unavailable");
    expect(degraded.hits[0]?.sourceId).toBe("docs/reglament.pdf");
  });

  it("reconciles missing files and removes orphaned indexed sources", async () => {
    const store = new InMemoryContextStore();
    await store.upsertSourceStatus({
      tenant: "acme",
      scope: "shared:spc_1",
      sourceKind: "file",
      sourceId: "docs/orphan.pdf",
      versionId: "v1",
      sha256: "a".repeat(64),
      status: "ready",
    });

    const enqueued: string[] = [];
    const stats = await reconcileSpaceContext("acme", {
      listActiveFiles: async () => [
        {
          tenant: "acme",
          scope: "shared:spc_1",
          path: "docs/new.pdf",
          versionId: "v2",
          sha256: "b".repeat(64),
          mediaType: "application/pdf",
        },
      ],
      contextStore: store,
      enqueueIngest: async (f) => {
        enqueued.push(f.path);
      },
    });

    expect(stats).toEqual({ checked: 1, enqueued: 1, deletedOrphans: 1 });
    expect(enqueued).toEqual(["docs/new.pdf"]);
    const orphan = await store.getSourceStatus("acme", "shared:spc_1", "file", "docs/orphan.pdf");
    expect(orphan?.status).toBe("deleted");
  });

  it("rejects non-finite values in formatHalfvecLiteral", () => {
    expect(formatHalfvecLiteral([0.5, -0.25])).toBe("[0.5,-0.25]");
    expect(() => formatHalfvecLiteral([1, Number.NaN])).toThrow(/non-finite/);
  });
});

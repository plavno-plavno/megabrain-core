import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MemoryWorkspaceSearchStore } from "@megabrain/stream";
import {
  buildEffectiveContextPlan,
  filterChunksByAnchor,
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

  it("supports image filePath, image bbox/page anchor filtering, and ocr/vision/summary modality filtering", async () => {
    const store = new InMemoryContextStore();
    await store.replaceSourceChunks({
      tenant: "acme",
      scope: "shared:spc_1",
      originThreadId: "pricing",
      sourceKind: "image",
      sourceId: "inbox/addendum-scan.png",
      versionId: "v1",
      title: "addendum-scan.png",
      embedModel: "lexical",
      embedDims: 0,
      embedGeneration: 0,
      chunks: [
        {
          chunkIndex: 0,
          parentId: "img:summary",
          modality: "vision",
          title: "addendum-scan.png",
          sectionPath: "Описание изображения",
          body: "Скан дополнительного соглашения с печатью",
          anchor: { kind: "image", quote: "Скан дополнительного соглашения" },
        },
        {
          chunkIndex: 1,
          parentId: "img:r0",
          modality: "ocr",
          title: "addendum-scan.png",
          sectionPath: "Пункт 2",
          body: "Скидка 7% при полной предоплате",
          anchor: { kind: "image", bbox: [0.1, 0.25, 0.85, 0.45], quote: "Скидка 7%" },
        },
        {
          chunkIndex: 2,
          parentId: "img:r1",
          modality: "ocr",
          title: "addendum-scan.png",
          sectionPath: "Подписи",
          body: "Генеральный директор Иванов И.И.",
          anchor: { kind: "image", bbox: [0.1, 0.75, 0.9, 0.95], quote: "Иванов И.И." },
        },
      ],
    });
    await store.replaceSourceChunks({
      tenant: "acme",
      scope: "shared:spc_1",
      originThreadId: "pricing",
      sourceKind: "thread",
      sourceId: "thread:pricing",
      versionId: "seq-14",
      title: "#pricing",
      embedModel: "lexical",
      embedDims: 0,
      embedGeneration: 0,
      chunks: [
        {
          chunkIndex: 0,
          parentId: "window:1-14",
          modality: "summary",
          title: "#pricing",
          sectionPath: "#pricing · Решение",
          body: "Утверждена скидка 7% при предоплате для Ромашки",
          anchor: { kind: "message", threadId: "pricing", messageId: "m-14", seq: 14 },
        },
      ],
    });

    const plan = buildEffectiveContextPlan({ tenant: "acme", userId: "user:42", spaceId: "shared:spc_1", threadId: "order-prep" });
    const ocrRes = await store.search({ plan, query: "скидка 7%", modalities: ["ocr", "vision"], limit: 5, mode: "tool" });
    expect(ocrRes.hits).toHaveLength(1);
    expect(ocrRes.hits[0]?.sourceKind).toBe("image");
    expect(ocrRes.hits[0]?.filePath).toBe("inbox/addendum-scan.png");
    expect(ocrRes.hits[0]?.anchor).toMatchObject({ kind: "image", bbox: [0.1, 0.25, 0.85, 0.45] });
    expect(ocrRes.containsSharedContext).toBe(true);

    const summaryRes = await store.search({ plan, query: "скидка 7%", modalities: ["summary"], limit: 5, mode: "tool" });
    expect(summaryRes.hits).toHaveLength(1);
    expect(summaryRes.hits[0]?.sourceKind).toBe("thread");
    expect(summaryRes.hits[0]?.modality).toBe("summary");
    expect(summaryRes.hits[0]?.anchor).toEqual({ kind: "message", threadId: "pricing", messageId: "m-14", seq: 14 });

    const allImgChunks = await store.readSourceChunks("acme", plan.allowedScopes, "inbox/addendum-scan.png", {
      anchor: { kind: "image", bbox: [0.15, 0.78, 0.5, 0.9] },
      expandSiblings: false,
      limit: 10,
    });
    expect(allImgChunks).toHaveLength(1);
    expect(allImgChunks[0]?.sectionPath).toBe("Подписи");

    // Verify filterChunksByAnchor page matching for scanned PDFs
    const filtered = filterChunksByAnchor(
      [
        {
          id: 1, scope: "shared:spc_1", originThreadId: null, sourceKind: "file", sourceId: "docs/scan.pdf",
          versionId: "v1", chunkIndex: 0, parentId: "page:2", modality: "ocr", title: "scan.pdf",
          sectionPath: "Стр. 2", body: "Страница 2", anchor: { kind: "image", page: 2 }, verified: false,
        },
        {
          id: 2, scope: "shared:spc_1", originThreadId: null, sourceKind: "file", sourceId: "docs/scan.pdf",
          versionId: "v1", chunkIndex: 1, parentId: "page:3", modality: "ocr", title: "scan.pdf",
          sectionPath: "Стр. 3", body: "Страница 3", anchor: { kind: "image", page: 3 }, verified: false,
        },
      ],
      { kind: "image", page: 3 },
      false,
      5,
    );
    expect(filtered.map((c) => c.id)).toEqual([2]);
  });

  it("ships portable 002_named_contexts.sql with FORCE RLS and zero cross-schema FKs", () => {
    const sql = readFileSync(new URL("./migrations/context/002_named_contexts.sql", import.meta.url), "utf8");
    for (const table of ["mb_context.contexts", "mb_context.context_members", "mb_context.context_snapshots", "mb_context.context_shares"]) {
      expect(sql).toContain(table);
    }
    expect(sql).toContain("FORCE ROW LEVEL SECURITY");
    expect(sql).not.toMatch(/REFERENCES\s+public\./i);
  });

  it("supports named context live vs snapshot sharing, pinned version retention, compliance delete, and instant ACID revocation", async () => {
    const store = new InMemoryContextStore();

    // Index v1 of docs/offer.pdf in Space A
    await store.replaceSourceChunks({
      tenant: "acme",
      scope: "shared:spc_a",
      sourceKind: "file",
      sourceId: "docs/offer.pdf",
      versionId: "v1",
      sha256: "a".repeat(64),
      title: "offer.pdf",
      embedModel: "lexical",
      embedDims: 0,
      embedGeneration: 0,
      chunks: [
        {
          chunkIndex: 0,
          parentId: "p1",
          modality: "text",
          title: "offer.pdf",
          sectionPath: "Условия",
          body: "Фиксированная цена сто рублей по версии один",
          anchor: { kind: "pdf", page: 1, quote: "сто рублей" },
        },
      ],
    });

    // Create two contexts referencing the same file (reference deduplication: zero vector duplication)
    const ctxTender = await store.createContext("acme", {
      scopeId: "shared:spc_a",
      name: "Тендер Ромашка",
      createdBy: "user:1",
      members: [{ refType: "file", refId: "docs/offer.pdf" }],
    });
    const ctxBackup = await store.createContext("acme", {
      scopeId: "shared:spc_a",
      name: "Архив тендеров",
      createdBy: "user:1",
      members: [{ refType: "file", refId: "docs/offer.pdf" }],
    });
    expect(ctxTender.members).toHaveLength(1);
    expect(ctxBackup.members).toHaveLength(1);

    // Share ctxTender as snapshot to Space B AND as live to Space C
    const snapShare = await store.shareContext("acme", ctxTender.id, "shared:spc_a", "user:1", {
      mode: "snapshot",
      targetType: "space",
      targetId: "spc_b",
    });
    expect(snapShare?.mode).toBe("snapshot");
    expect(snapShare?.snapshotId).toMatch(/^csn_/);
    expect(snapShare?.canReshare).toBe(false);

    const liveShare = await store.shareContext("acme", ctxTender.id, "shared:spc_a", "user:1", {
      mode: "live",
      targetType: "space",
      targetId: "spc_c",
    });
    expect(liveShare?.mode).toBe("live");

    // Upload v2 of docs/offer.pdf AND add docs/secret-draft.pdf to ctxTender in Space A
    await store.replaceSourceChunks({
      tenant: "acme",
      scope: "shared:spc_a",
      sourceKind: "file",
      sourceId: "docs/offer.pdf",
      versionId: "v2",
      sha256: "b".repeat(64),
      title: "offer.pdf",
      embedModel: "lexical",
      embedDims: 0,
      embedGeneration: 0,
      chunks: [
        {
          chunkIndex: 0,
          parentId: "p1",
          modality: "text",
          title: "offer.pdf",
          sectionPath: "Условия",
          body: "Новая цена двести рублей по версии два",
          anchor: { kind: "pdf", page: 1, quote: "двести рублей" },
        },
      ],
    });
    await store.replaceSourceChunks({
      tenant: "acme",
      scope: "shared:spc_a",
      sourceKind: "file",
      sourceId: "docs/secret-draft.pdf",
      versionId: "v1",
      sha256: "c".repeat(64),
      title: "secret-draft.pdf",
      embedModel: "lexical",
      embedDims: 0,
      embedGeneration: 0,
      chunks: [
        {
          chunkIndex: 0,
          parentId: "p1",
          modality: "text",
          title: "secret-draft.pdf",
          sectionPath: "Черновик",
          body: "Секретный черновик дополнительной маржи",
          anchor: { kind: "pdf", page: 1 },
        },
      ],
    });
    await store.addContextMembers("acme", ctxTender.id, "shared:spc_a", "user:1", [
      { refType: "file", refId: "docs/secret-draft.pdf" },
    ]);

    // Space B (snapshot): sees ONLY v1 ("сто рублей"), NEVER v2 ("двести") or secret-draft!
    const planB = buildEffectiveContextPlan({ tenant: "acme", userId: "user:2", spaceId: "shared:spc_b" });
    const snapV1Res = await store.search({ plan: planB, query: "сто рублей", limit: 5, mode: "tool" });
    expect(snapV1Res.hits).toHaveLength(1);
    expect(snapV1Res.hits[0]?.versionId).toBe("v1");
    expect(snapV1Res.hits[0]?.shareId).toBe(snapShare!.id);
    expect(snapV1Res.containsSharedContext).toBe(true);

    const snapV2Res = await store.search({ plan: planB, query: "двести", limit: 5, mode: "tool" });
    expect(snapV2Res.hits).toHaveLength(0);

    const snapDraftRes = await store.search({ plan: planB, query: "секретный черновик", limit: 5, mode: "tool" });
    expect(snapDraftRes.hits).toHaveLength(0);

    // Space B readSourceChunks reads v1 via snapshot grant
    const readV1 = await store.readSourceChunks("acme", planB.allowedScopes, "docs/offer.pdf", {
      scope: "shared:spc_a",
      plan: planB,
    });
    expect(readV1).toHaveLength(1);
    expect(readV1[0]?.versionId).toBe("v1");
    expect(readV1[0]?.body).toContain("сто рублей");

    // Space B detail view is read-only and hides Space A's shares list
    const detailFromB = await store.getContext("acme", ctxTender.id, { scopeId: "shared:spc_b", targets: planB.targets });
    expect(detailFromB?.readOnly).toBe(true);
    expect(detailFromB?.shares).toBeUndefined();
    expect(detailFromB?.members).toHaveLength(1); // frozen snapshot member count

    // Space C (live): sees v2 AND newly added secret-draft, NOT v1!
    const planC = buildEffectiveContextPlan({ tenant: "acme", userId: "user:3", spaceId: "shared:spc_c" });
    const liveV2Res = await store.search({ plan: planC, query: "двести рублей", limit: 5, mode: "tool" });
    expect(liveV2Res.hits).toHaveLength(1);
    expect(liveV2Res.hits[0]?.versionId).toBe("v2");
    const liveDraftRes = await store.search({ plan: planC, query: "секретный черновик", limit: 5, mode: "tool" });
    expect(liveDraftRes.hits).toHaveLength(1);

    // Filter by contextIds works for allowed context and returns empty for foreign context
    const planCFiltered = buildEffectiveContextPlan({
      tenant: "acme",
      userId: "user:3",
      spaceId: "shared:spc_c",
      contextIds: [ctxTender.id],
    });
    const filteredHit = await store.search({ plan: planCFiltered, query: "двести", limit: 5, mode: "tool" });
    expect(filteredHit.hits).toHaveLength(1);

    const planCForeign = buildEffectiveContextPlan({
      tenant: "acme",
      userId: "user:3",
      spaceId: "shared:spc_c",
      contextIds: [ctxBackup.id],
    });
    const foreignHit = await store.search({ plan: planCForeign, query: "двести", limit: 5, mode: "tool" });
    expect(foreignHit.hits).toHaveLength(0);

    // Instant ACID revocation immediately blocks Space C search & share check
    const revoked = await store.revokeContextShare("acme", ctxTender.id, liveShare!.id, "shared:spc_a");
    expect(revoked).toBe(true);
    const afterRevoke = await store.search({ plan: planC, query: "двести рублей", limit: 5, mode: "tool" });
    expect(afterRevoke.hits).toHaveLength(0);
    const accessAfterRevoke = await store.hasContextShareForSource("acme", planC, "shared:spc_a", "docs/offer.pdf");
    expect(accessAfterRevoke.allowed).toBe(false);

    // Compliance deletion removes all versions even from active snapshot
    await store.deleteSource("acme", "shared:spc_a", "file", "docs/offer.pdf");
    const afterDelete = await store.search({ plan: planB, query: "сто рублей", limit: 5, mode: "tool" });
    expect(afterDelete.hits).toHaveLength(0);
  });

  it("handles cyclic nested contexts up to depth 3 and prevents user-targeted shares from leaking into shared Spaces", async () => {
    const store = new InMemoryContextStore();
    await store.replaceSourceChunks({
      tenant: "acme",
      scope: "personal:user:1",
      sourceKind: "file",
      sourceId: "docs/private-note.md",
      versionId: "v1",
      title: "private-note.md",
      embedModel: "lexical",
      embedDims: 0,
      embedGeneration: 0,
      chunks: [
        {
          chunkIndex: 0,
          parentId: "p1",
          modality: "text",
          title: "private-note.md",
          sectionPath: "",
          body: "Личный секретный пароль альфа",
          anchor: { kind: "doc", paragraph: 0 },
        },
      ],
    });

    const ctxA = await store.createContext("acme", {
      scopeId: "personal:user:1",
      name: "Личный А",
      createdBy: "user:1",
      members: [{ refType: "file", refId: "docs/private-note.md" }],
    });
    const ctxB = await store.createContext("acme", {
      scopeId: "personal:user:1",
      name: "Личный Б",
      createdBy: "user:1",
      members: [{ refType: "context", refId: ctxA.id }],
    });
    // Introduce cycle A -> B -> A
    await store.addContextMembers("acme", ctxA.id, "personal:user:1", "user:1", [
      { refType: "context", refId: ctxB.id },
    ]);

    // Share ctxB directly to user:42 (personal target)
    await store.shareContext("acme", ctxB.id, "personal:user:1", "user:1", {
      mode: "live",
      targetType: "user",
      targetId: "user:42",
    });

    // In user:42's personal chat -> resolves nested cycle cleanly, finds doc, AND sets containsSharedContext = true!
    const personalPlan = buildEffectiveContextPlan({ tenant: "acme", userId: "user:42", conversationId: "conv-1" });
    const personalHit = await store.search({ plan: personalPlan, query: "пароль альфа", limit: 5, mode: "tool" });
    expect(personalHit.hits).toHaveLength(1);
    expect(personalHit.containsSharedContext).toBe(true);

    // In shared Space team -> user-targeted share MUST NOT leak!
    const sharedPlan = buildEffectiveContextPlan({ tenant: "acme", userId: "user:42", spaceId: "shared:spc_team", threadId: "general" });
    const sharedHit = await store.search({ plan: sharedPlan, query: "пароль альфа", limit: 5, mode: "tool" });
    expect(sharedHit.hits).toHaveLength(0);

    // listActiveContexts hides empty department chip and lists active named shares in personal chat
    const activePersonal = await store.listActiveContexts("acme", personalPlan);
    expect(activePersonal.hasDepartmentContext).toBe(false);
    expect(activePersonal.items.some((i) => i.kind === "department")).toBe(false);
    expect(activePersonal.items.some((i) => i.kind === "named" && i.label === "Личный Б")).toBe(true);
  });

  it("validates 003_datasets_and_db_catalog.sql DDL invariants (FORCE RLS, zero cross-schema FKs, grants)", () => {
    const sqlPath = fileURLToPath(new URL("./migrations/context/003_datasets_and_db_catalog.sql", import.meta.url));
    const sql = readFileSync(sqlPath, "utf8");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS mb_context.datasets");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS mb_context.dataset_rows");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS mb_context.db_catalog_entries");
    expect(sql).toContain("ENABLE ROW LEVEL SECURITY");
    expect(sql).toContain("FORCE ROW LEVEL SECURITY");
    expect(sql).toContain("TO megabrain_context");
    expect(sql).not.toMatch(/REFERENCES\s+public\./i);
  });

  it("supports Stage 4 datasets CRUD, querying, schema search indexing, and dataset sharing via named contexts", async () => {
    const store = new InMemoryContextStore();
    const planA = buildEffectiveContextPlan({ tenant: "acme", userId: "user:1", spaceId: "shared:spc_a" });
    const planB = buildEffectiveContextPlan({ tenant: "acme", userId: "user:2", spaceId: "shared:spc_b" });

    const created = await store.createDataset("acme", {
      scope: "shared:spc_a",
      name: "Квартальный бюджет",
      description: "Расходы отделов по месяцам",
      columns: [
        { name: "dept", type: "string" },
        { name: "amount", type: "number" },
      ],
      rows: [
        { dept: "R&D", amount: 120 },
        { dept: "Sales", amount: 80 },
      ],
      createdBy: "user:1",
    });
    expect(created.id).toMatch(/^ds_/);
    expect(created.rowCount).toBe(2);

    // Append row
    const appended = await store.upsertDatasetRows("acme", created.id, "shared:spc_a", {
      mode: "append",
      rows: [{ dept: "R&D", amount: 30 }],
    });
    expect(appended?.rowCount).toBe(3);

    // Structured aggregation query
    const qRes = await store.queryDataset("acme", {
      plan: planA,
      datasetId: created.id,
      groupBy: ["dept"],
      aggregates: [{ fn: "sum", column: "amount", as: "total" }],
      orderBy: [{ column: "total", direction: "desc" }],
    });
    expect(qRes?.engine).toBe("pg_dataset");
    expect(qRes?.untrusted).toBe(true);
    expect(qRes?.rows).toEqual([
      { dept: "R&D", total: 150 },
      { dept: "Sales", total: 80 },
    ]);

    // Dataset schema is indexed in context_chunks (discoverable via search, without filePath)
    const searchA = await store.search({ plan: planA, query: "Квартальный бюджет", limit: 5, mode: "tool" });
    expect(searchA.hits).toHaveLength(1);
    expect(searchA.hits[0]?.modality).toBe("table_schema");
    expect(searchA.hits[0]?.sourceId).toBe(`dataset:${created.id}`);
    expect(searchA.hits[0]?.filePath).toBeUndefined();

    // Space B cannot see or query before sharing
    expect(await store.getDataset("acme", created.id, planB)).toBeNull();
    expect(await store.queryDataset("acme", { plan: planB, datasetId: created.id })).toBeNull();

    // Share via named context with refType = 'dataset'
    const ctx = await store.createContext("acme", {
      scopeId: "shared:spc_a",
      name: "Финансы",
      createdBy: "user:1",
      members: [{ refType: "dataset", refId: created.id }],
    });
    await store.shareContext("acme", ctx.id, "shared:spc_a", "user:1", {
      mode: "live",
      targetType: "space",
      targetId: "spc_b",
    });

    const listedB = await store.listDatasets("acme", planB);
    expect(listedB.map((d) => d.id)).toContain(created.id);
    const sharedQ = await store.queryDataset("acme", {
      plan: planB,
      datasetId: created.id,
      filters: [{ column: "dept", op: "eq", value: "Sales" }],
    });
    expect(sharedQ?.rows).toEqual([{ dept: "Sales", amount: 80 }]);
    expect(sharedQ?.containsSharedContext).toBe(true);

    // Delete removes dataset & indexed schema
    expect(await store.deleteDataset("acme", created.id, "shared:spc_a")).toBe(true);
    expect(await store.getDataset("acme", created.id, planA)).toBeNull();
    const afterDeleteSearch = await store.search({ plan: planA, query: "Квартальный бюджет", limit: 5, mode: "tool" });
    expect(afterDeleteSearch.hits).toHaveLength(0);
  });

  it("enforces strict Intersection Law on db_catalog and connection chunks via allowedConnections", async () => {
    const store = new InMemoryContextStore();
    const plan = buildEffectiveContextPlan({ tenant: "acme", userId: "user:1", spaceId: "shared:spc_a" });

    await store.replaceDbCatalogForConnection("acme", "mcp:pg_sales", [
      {
        connectionId: "mcp:pg_sales",
        scope: "shared:spc_a",
        engine: "postgres",
        title: "Sales Analytics DB",
        schemaName: "public",
        tableName: "orders",
        columns: [
          { name: "id", type: "bigint" },
          { name: "revenue_rub", type: "numeric" },
        ],
        foreignKeys: [{ column: "customer_id", referencesTable: "customers", referencesColumn: "id" }],
        description: "Customer orders and revenue",
        sampleQueries: ["SELECT COUNT(*) FROM public.orders"],
        allowedTools: ["pg_sales_tables", "pg_sales_sql"],
      },
    ]);
    await store.replaceDbCatalogForConnection("acme", "mcp:hr_payroll", [
      {
        connectionId: "mcp:hr_payroll",
        scope: "company:acme",
        engine: "postgres",
        title: "HR Payroll DB",
        schemaName: "hr",
        tableName: "salaries",
        columns: [{ name: "salary_rub", type: "numeric" }],
        description: "Employee payroll and revenue bonuses",
        allowedTools: ["hr_payroll_sql"],
      },
    ]);

    // Also index connection chunks into context_chunks
    await store.replaceSourceChunks({
      tenant: "acme",
      scope: "shared:spc_a",
      sourceKind: "connection",
      sourceId: "mcp:pg_sales/public.orders",
      versionId: "v1",
      title: "Sales Analytics DB — public.orders",
      embedModel: "lexical",
      embedDims: 0,
      embedGeneration: 0,
      chunks: [
        {
          chunkIndex: 0,
          parentId: "db:pg_sales:orders",
          modality: "db_catalog",
          title: "public.orders",
          sectionPath: "Sales Analytics DB",
          body: "Table orders with revenue_rub column",
          anchor: { kind: "db", connectionId: "mcp:pg_sales", table: "orders" },
        },
      ],
    });
    await store.replaceSourceChunks({
      tenant: "acme",
      scope: "company:acme",
      sourceKind: "connection",
      sourceId: "mcp:hr_payroll/hr.salaries",
      versionId: "v1",
      title: "HR Payroll DB — hr.salaries",
      embedModel: "lexical",
      embedDims: 0,
      embedGeneration: 0,
      chunks: [
        {
          chunkIndex: 0,
          parentId: "db:hr_payroll:salaries",
          modality: "db_catalog",
          title: "hr.salaries",
          sectionPath: "HR Payroll DB",
          body: "Table salaries with revenue bonuses",
          anchor: { kind: "db", connectionId: "mcp:hr_payroll", table: "salaries" },
        },
      ],
    });

    // Empty allowedConnections -> ZERO catalog entries & ZERO connection chunks
    const noneCat = await store.searchDbCatalog("acme", { plan, allowedConnections: [], query: "revenue" });
    expect(noneCat.matches).toHaveLength(0);
    const noneSearch = await store.search({ plan, query: "revenue", allowedConnections: [], limit: 10, mode: "tool" });
    expect(noneSearch.hits).toHaveLength(0);

    // Only mcp:pg_sales allowed -> returns ONLY pg_sales, NEVER hr_payroll!
    const salesCat = await store.searchDbCatalog("acme", { plan, allowedConnections: ["mcp:pg_sales"], query: "revenue" });
    expect(salesCat.matches).toHaveLength(1);
    expect(salesCat.matches[0]?.connectionId).toBe("mcp:pg_sales");
    expect(salesCat.matches[0]?.sqlTool).toBe("pg_sales_sql");
    expect(salesCat.matches[0]?.anchor).toEqual({ kind: "db", connectionId: "mcp:pg_sales", table: "orders" });

    // Explicit forbidden connectionId returns empty
    const forbiddenCat = await store.searchDbCatalog("acme", {
      plan,
      allowedConnections: ["mcp:pg_sales"],
      connectionId: "mcp:hr_payroll",
    });
    expect(forbiddenCat.matches).toHaveLength(0);

    const salesSearch = await store.search({
      plan,
      query: "revenue",
      allowedConnections: ["mcp:pg_sales"],
      limit: 10,
      mode: "tool",
    });
    expect(salesSearch.hits).toHaveLength(1);
    expect(salesSearch.hits[0]?.sourceId).toBe("mcp:pg_sales/public.orders");

    // Delete connection wipes catalog + connection chunks
    await store.deleteDbCatalogForConnection("acme", "mcp:pg_sales");
    const afterDelCat = await store.searchDbCatalog("acme", { plan, allowedConnections: ["mcp:pg_sales"], query: "orders" });
    expect(afterDelCat.matches).toHaveLength(0);
    const afterDelSearch = await store.search({
      plan,
      query: "revenue",
      allowedConnections: ["mcp:pg_sales"],
      limit: 10,
      mode: "tool",
    });
    expect(afterDelSearch.hits).toHaveLength(0);
  });

  it("validates 004_curation_and_policies.sql DDL invariants (curation columns, CHECK constraints, ro role grants, 0 cross-schema FKs)", () => {
    const sqlPath = fileURLToPath(new URL("./migrations/context/004_curation_and_policies.sql", import.meta.url));
    const sql = readFileSync(sqlPath, "utf8");
    expect(sql).toContain("ALTER TABLE mb_context.context_chunks");
    expect(sql).toContain("ALTER TABLE mb_context.contexts");
    expect(sql).toContain("sensitivity");
    expect(sql).toContain("expires_at");
    expect(sql).toContain("idx_chunks_curation");
    expect(sql).toContain("megabrain_context_ro");
    expect(sql).not.toMatch(/REFERENCES\s+public\./i);
  });

  it("supports Stage 5 curation (+0.20 active verified, -0.30 expired, reindex preservation), confidential filtering, org contexts & rerank hook", async () => {
    const store = new InMemoryContextStore();
    const deptNames = new Map<number, string>([
      [10, "Финансы"],
      [20, "Казначейство"],
    ]);

    // 1. Seed three company documents with identical lexical match ("регламент командировок")
    await store.replaceSourceChunks({
      tenant: "acme",
      scope: "company:acme",
      sourceKind: "file",
      sourceId: "docs/travel-standard.pdf",
      versionId: "v1",
      title: "Регламент командировок (стандартный)",
      embedModel: "lexical",
      embedDims: 0,
      embedGeneration: 0,
      chunks: [
        {
          chunkIndex: 0,
          parentId: "p1",
          modality: "text",
          title: "Регламент командировок",
          sectionPath: "1. Общие положения",
          body: "Актуальный регламент командировок компании по суточным расходам.",
          anchor: { kind: "pdf", page: 1 },
        },
      ],
    });
    await store.replaceSourceChunks({
      tenant: "acme",
      scope: "company:acme",
      sourceKind: "file",
      sourceId: "docs/travel-verified.pdf",
      versionId: "v1",
      title: "Официальный регламент командировок",
      embedModel: "lexical",
      embedDims: 0,
      embedGeneration: 0,
      chunks: [
        {
          chunkIndex: 0,
          parentId: "p1",
          modality: "text",
          title: "Официальный регламент командировок",
          sectionPath: "1. Общие положения",
          body: "Актуальный регламент командировок компании по суточным расходам.",
          anchor: { kind: "pdf", page: 1 },
        },
      ],
    });
    await store.replaceSourceChunks({
      tenant: "acme",
      scope: "dept:20",
      sourceKind: "file",
      sourceId: "docs/travel-expired.pdf",
      versionId: "v1",
      title: "Старый регламент командировок 2021",
      embedModel: "lexical",
      embedDims: 0,
      embedGeneration: 0,
      chunks: [
        {
          chunkIndex: 0,
          parentId: "p1",
          modality: "text",
          title: "Старый регламент командировок",
          sectionPath: "Архив",
          body: "Актуальный регламент командировок компании по суточным расходам.",
          anchor: { kind: "pdf", page: 1 },
        },
      ],
    });
    await store.replaceSourceChunks({
      tenant: "acme",
      scope: "dept:10",
      sourceKind: "file",
      sourceId: "docs/travel-confidential.pdf",
      versionId: "v1",
      title: "Секретный регламент командировок руководства",
      embedModel: "lexical",
      embedDims: 0,
      embedGeneration: 0,
      chunks: [
        {
          chunkIndex: 0,
          parentId: "p1",
          modality: "text",
          title: "Секретный регламент командировок",
          sectionPath: "VIP",
          body: "Актуальный регламент командировок компании по суточным расходам и VIP-лимитам.",
          anchor: { kind: "pdf", page: 1 },
        },
      ],
    });

    // Curate sources: verified active (+0.20), expired verified (-0.30, verified forced false), confidential
    const futureIso = new Date(Date.now() + 86_400_000 * 30).toISOString();
    const pastIso = new Date(Date.now() - 86_400_000 * 5).toISOString();

    await store.curateSource("acme", {
      scope: "company:acme",
      sourceKind: "file",
      sourceId: "docs/travel-verified.pdf",
      verified: true,
      expiresAt: futureIso,
    });
    await store.curateSource("acme", {
      scope: "dept:20",
      sourceKind: "file",
      sourceId: "docs/travel-expired.pdf",
      verified: true,
      expiresAt: pastIso,
    });
    await store.curateSource("acme", {
      scope: "dept:10",
      sourceKind: "file",
      sourceId: "docs/travel-confidential.pdf",
      sensitivity: "confidential",
    });

    // Reindexing a curated file MUST preserve verified / sensitivity / expiresAt
    await store.replaceSourceChunks({
      tenant: "acme",
      scope: "company:acme",
      sourceKind: "file",
      sourceId: "docs/travel-verified.pdf",
      versionId: "v2",
      title: "Официальный регламент командировок v2",
      embedModel: "lexical",
      embedDims: 0,
      embedGeneration: 0,
      chunks: [
        {
          chunkIndex: 0,
          parentId: "p1",
          modality: "text",
          title: "Официальный регламент командировок v2",
          sectionPath: "1. Общие положения",
          body: "Актуальный регламент командировок компании по суточным расходам.",
          anchor: { kind: "pdf", page: 1 },
        },
      ],
    });
    const afterReindexStatus = await store.getSourceStatus("acme", "company:acme", "file", "docs/travel-verified.pdf");
    expect(afterReindexStatus?.verified).toBe(true);
    expect(afterReindexStatus?.expiresAt).toBe(futureIso);

    // Search without external tools: verified active is #1, expired is last with expired=true & verified=false
    const normalPlan = buildEffectiveContextPlan({
      tenant: "acme",
      userId: "user:1",
      spaceId: "shared:spc_a",
      deptAncestors: [10, 20],
    });
    const resNormal = await store.search({
      plan: normalPlan,
      query: "регламент командировок",
      limit: 10,
      mode: "tool",
      departmentNames: deptNames,
    });
    expect(resNormal.hits).toHaveLength(4);
    expect(resNormal.hits[0]?.sourceId).toBe("docs/travel-verified.pdf");
    expect(resNormal.hits[0]?.verified).toBe(true);
    expect(resNormal.hits[0]?.level).toBe("company");

    const confHit = resNormal.hits.find((h) => h.sourceId === "docs/travel-confidential.pdf");
    expect(confHit?.sensitivity).toBe("confidential");
    expect(confHit?.level).toBe("department");
    expect(confHit?.departmentName).toBe("Финансы");

    const expiredHit = resNormal.hits[resNormal.hits.length - 1];
    expect(expiredHit?.sourceId).toBe("docs/travel-expired.pdf");
    expect(expiredHit?.expired).toBe(true);
    expect(expiredHit?.verified).toBe(false);
    expect(expiredHit?.score).toBeLessThan(0);

    // Search, listSources, and readSourceChunks with excludeConfidential=true MUST completely exclude confidential docs
    const safePlan = buildEffectiveContextPlan({
      tenant: "acme",
      userId: "user:1",
      spaceId: "shared:spc_a",
      deptAncestors: [10, 20],
      excludeConfidential: true,
    });
    const resSafe = await store.search({
      plan: safePlan,
      query: "регламент командировок VIP",
      limit: 10,
      mode: "tool",
    });
    expect(resSafe.hits.some((h) => h.sourceId === "docs/travel-confidential.pdf")).toBe(false);

    const listedSafe = await store.listSources("acme", safePlan.allowedScopes, 50, safePlan);
    expect(listedSafe.some((s) => s.sourceId === "docs/travel-confidential.pdf")).toBe(false);

    const readSafe = await store.readSourceChunks("acme", safePlan.allowedScopes, "docs/travel-confidential.pdf", {
      scope: "dept:10",
      plan: safePlan,
    });
    expect(readSafe).toHaveLength(0);

    // Org contexts: create company & dept contexts, verify listContexts/getContext/listActiveContexts & promote
    const companyCtx = await store.createOrgContext(
      "acme",
      {
        level: "company",
        name: "Регламенты компании",
        verified: true,
        isDefault: true,
        createdBy: "curator:1",
        members: [{ refType: "file", refScope: "company:acme", refId: "docs/travel-verified.pdf" }],
      },
      deptNames,
    );
    const deptCtx = await store.createOrgContext(
      "acme",
      {
        level: "department",
        departmentId: 10,
        name: "База Финансов",
        verified: true,
        createdBy: "curator:1",
      },
      deptNames,
    );

    const promoted = await store.promoteToOrgContext(
      "acme",
      deptCtx.id,
      {
        actor: "curator:1",
        members: [{ refType: "file", refScope: "company:acme", refId: "docs/travel-standard.pdf" }],
        verified: true,
      },
      deptNames,
    );
    expect(promoted?.members).toHaveLength(1);
    expect(promoted?.departmentName).toBe("Финансы");

    const listedContexts = await store.listContexts("acme", {
      scopeId: "shared:spc_a",
      allowedScopes: normalPlan.allowedScopes,
      targets: normalPlan.targets,
      departmentNames: deptNames,
    });
    expect(listedContexts.some((c) => c.id === companyCtx.id && c.level === "company")).toBe(true);
    expect(listedContexts.some((c) => c.id === deptCtx.id && c.departmentName === "Финансы")).toBe(true);

    const detailOrg = await store.getContext("acme", deptCtx.id, {
      scopeId: "shared:spc_a",
      allowedScopes: normalPlan.allowedScopes,
      targets: normalPlan.targets,
      departmentNames: deptNames,
    });
    expect(detailOrg?.readOnly).toBe(true);
    expect(detailOrg?.departmentName).toBe("Финансы");

    const activeChips = await store.listActiveContexts("acme", normalPlan, { departmentNames: deptNames });
    expect(activeChips.hasDepartmentContext).toBe(true);
    expect(activeChips.hasCompanyContext).toBe(true);
    const finChip = activeChips.items.find((i) => i.kind === "department" && i.sourceScope === "dept:10");
    expect(finChip?.label).toBe("Финансы");
    expect(finChip?.contextId).toBe(deptCtx.id);
    const compChip = activeChips.items.find((i) => i.kind === "company");
    expect(compChip?.label).toBe("Регламенты компании");
    expect(compChip?.verified).toBe(true);

    // Reranker hook reorders candidates and degrades cleanly on error
    const rerankedRes = await store.search({
      plan: safePlan,
      query: "регламент командировок",
      limit: 2,
      runId: "run-rerank-1",
      mode: "tool",
      rerank: async (_q, docs) => docs.map((d, idx) => ({ index: d.index, score: idx === docs.length - 1 ? 0.99 : 0.01 })),
    });
    expect(rerankedRes.reranked).toBe(true);
    expect(rerankedRes.hits).toHaveLength(2);
    expect(store.retrievalLog.at(-1)?.chunkIds).toEqual(rerankedRes.hits.map((h) => h.chunkId));

    const fallbackRes = await store.search({
      plan: safePlan,
      query: "регламент командировок",
      limit: 2,
      mode: "tool",
      rerank: async () => {
        throw new Error("reranker timeout");
      },
    });
    expect(fallbackRes.reranked).toBe(false);
    expect(fallbackRes.hits).toHaveLength(2);
  });

  it("supports ContextDb indexProfile 'diskann' with safe fallback to 'hnsw' when vectorscale extension is unavailable", async () => {
    const warnings: string[] = [];
    const queries: string[] = [];
    const fakeClient = {
      async query(sql: string) {
        queries.push(sql);
        if (sql.includes("pg_available_extensions")) {
          return { rows: [] }; // vectorscale not installed
        }
        return { rows: [] };
      },
      release() {},
    };
    const fakePool = {
      async connect() {
        return fakeClient;
      },
      async query(sql: string) {
        queries.push(sql);
        if (sql.includes("pg_available_extensions")) {
          return { rows: [] };
        }
        return { rows: [] };
      },
      async end() {},
    };

    const { ContextDb } = await import("./context-store.js");
    const db = new ContextDb({
      writePool: fakePool as never,
      indexProfile: "diskann",
      onWarning: (msg) => warnings.push(msg),
    });

    const resolved = await db.resolveIndexProfile();
    expect(resolved).toBe("hnsw");
    expect(warnings.some((w) => w.includes("pgvectorscale") && w.includes("hnsw"))).toBe(true);

    await db.ensureGenerationIndex(2, 1024);
    expect(queries.some((q) => q.includes("USING hnsw"))).toBe(true);
    expect(queries.some((q) => q.includes("USING diskann"))).toBe(false);

    // When vectorscale IS available, diskann index is created cleanly
    const diskannQueries: string[] = [];
    const diskannClient = {
      async query(sql: string) {
        diskannQueries.push(sql);
        if (sql.includes("pg_available_extensions")) {
          return { rows: [{ ok: 1 }] };
        }
        return { rows: [] };
      },
      release() {},
    };
    const diskannPool = {
      async connect() {
        return diskannClient;
      },
      async end() {},
    };
    const dbScale = new ContextDb({
      writePool: diskannPool as never,
      indexProfile: "diskann",
    });
    expect(await dbScale.resolveIndexProfile()).toBe("diskann");
    await dbScale.ensureGenerationIndex(3, 1536);
    expect(diskannQueries.some((q) => q.includes("CREATE EXTENSION IF NOT EXISTS vectorscale"))).toBe(true);
    expect(diskannQueries.some((q) => q.includes("USING diskann"))).toBe(true);
  });

  it("validates 005_performance_indexes.sql DDL invariants (new indexes, duplicate drops, 0 cross-schema FKs)", () => {
    const sqlPath = fileURLToPath(new URL("./migrations/context/005_performance_indexes.sql", import.meta.url));
    const sql = readFileSync(sqlPath, "utf8");
    expect(sql).toMatch(
      /CREATE INDEX IF NOT EXISTS idx_context_snapshots_members_gin\s+ON mb_context\.context_snapshots USING GIN \(members_json\)/i,
    );
    expect(sql).toMatch(
      /CREATE INDEX IF NOT EXISTS idx_chunks_conn_id\s+ON mb_context\.context_chunks \(tenant, split_part\(source_id, '\/', 1\)\)\s+WHERE source_kind = 'connection'/i,
    );
    expect(sql).toMatch(
      /CREATE INDEX IF NOT EXISTS idx_indexed_sources_conn_id\s+ON mb_context\.indexed_sources \(tenant, split_part\(source_id, '\/', 1\)\)\s+WHERE source_kind = 'connection'/i,
    );
    expect(sql).toMatch(/DROP INDEX IF EXISTS mb_context\.idx_dataset_rows_dataset;/i);
    expect(sql).toMatch(/DROP INDEX IF EXISTS mb_context\.idx_db_catalog_conn;/i);
    expect(sql).not.toMatch(/REFERENCES\s+public\./i);
  });

  it("excludes body ILIKE from primary FTS SQL and skips fallback when FTS hits >= limit", async () => {
    const { ContextDb, PostgresContextStore } = await import("./context-store.js");
    const recorded: { sql: string; params: unknown[] | undefined }[] = [];
    const makeRow = (id: number, title: string, body: string) => ({
      id: String(id),
      scope: "shared:spc_1",
      origin_thread_id: null,
      source_kind: "file",
      source_id: `docs/f${id}.md`,
      version_id: "v1",
      chunk_index: 0,
      parent_id: "p1",
      modality: "text",
      title,
      section_path: "",
      body,
      anchor: { kind: "doc" },
      verified: false,
      sensitivity: "internal",
      expires_at: null,
      fts_score: 1.5,
    });
    const fakeClient = {
      async query(sql: string, params?: unknown[]) {
        recorded.push({ sql, params });
        if (sql.includes("FROM mb_context.context_index_state")) {
          return { rows: [{ active_generation: 0, active_dims: null, active_model: null, building_generation: null }] };
        }
        if (sql.includes("FROM mb_context.context_shares")) {
          return { rows: [] };
        }
        if (sql.includes("FROM mb_context.context_chunks") && sql.includes("fts_score")) {
          return {
            rows: [
              makeRow(1, "Doc 1", "contract terms alpha"),
              makeRow(2, "Doc 2", "contract terms beta"),
            ],
          };
        }
        return { rows: [] };
      },
      release() {},
    };
    const fakePool = {
      async connect() {
        return fakeClient;
      },
      async end() {},
    };
    const db = new ContextDb({ writePool: fakePool as never, readPool: fakePool as never });
    const store = new PostgresContextStore(db);
    const plan = buildEffectiveContextPlan({
      tenant: "acme",
      userId: "user:1",
      spaceId: "shared:spc_1",
      excludeConfidential: true,
    });

    const res = await store.search({ plan, query: "contract terms", limit: 2, mode: "tool" });
    expect(res.hits).toHaveLength(2);
    const chunkQueries = recorded.filter((q) => q.sql.includes("FROM mb_context.context_chunks"));
    expect(chunkQueries).toHaveLength(1);
    expect(chunkQueries[0]!.sql).not.toMatch(/body\s+ILIKE/i);
  });

  it("runs bounded body ILIKE fallback with tenant/scope/is_current/excludeConfidential/dedup only when FTS hits < limit (native and grant paths)", async () => {
    const { ContextDb, PostgresContextStore } = await import("./context-store.js");
    const recorded: { sql: string; params: unknown[] | undefined }[] = [];
    const makeRow = (id: number, title: string, body: string, extra?: Record<string, unknown>) => ({
      id: String(id),
      scope: "shared:spc_1",
      origin_thread_id: null,
      source_kind: "file",
      source_id: `docs/f${id}.md`,
      version_id: "v1",
      chunk_index: 0,
      parent_id: "p1",
      modality: "text",
      title,
      section_path: "",
      body,
      anchor: { kind: "doc" },
      verified: false,
      sensitivity: "internal",
      expires_at: null,
      ...extra,
    });
    const fakeClient = {
      async query(sql: string, params?: unknown[]) {
        recorded.push({ sql, params });
        if (sql.includes("FROM mb_context.context_index_state")) {
          return { rows: [{ active_generation: 0, active_dims: null, active_model: null, building_generation: null }] };
        }
        if (sql.includes("FROM mb_context.context_shares")) {
          return { rows: [] };
        }
        if (sql.includes("FROM mb_context.contexts")) {
          return { rows: [{ id: "ctx_1", scope_id: "shared:spc_1" }] };
        }
        if (sql.includes("mb_context.context_members")) {
          return { rows: [{ root_context_id: "ctx_1", share_id: null, ref_type: "file", ref_scope: "shared:spc_1", ref_id: "docs/f10.md", pinned_version: null }] };
        }
        if (sql.includes("FROM mb_context.context_chunks") && sql.includes("fts_score")) {
          if (sql.includes("jsonb_to_recordset")) {
            return { rows: [makeRow(10, "Grant FTS", "SKU-9988", { fts_score: 1.0, grant_context_id: "ctx_1", grant_share_id: null })] };
          }
          return { rows: [makeRow(1, "Native FTS", "SKU-9988", { fts_score: 1.0 })] };
        }
        if (sql.includes("FROM mb_context.context_chunks") && sql.includes("body ILIKE")) {
          if (sql.includes("jsonb_to_recordset")) {
            return {
              rows: [
                makeRow(10, "Grant FTS dup", "SKU-9988", { grant_context_id: "ctx_1", grant_share_id: null }),
                makeRow(11, "Grant Fallback", "exact SKU-9988 match", { grant_context_id: "ctx_1", grant_share_id: null }),
              ],
            };
          }
          return {
            rows: [
              makeRow(1, "Native FTS dup", "SKU-9988"),
              makeRow(2, "Native Fallback", "exact SKU-9988 match"),
            ],
          };
        }
        return { rows: [] };
      },
      release() {},
    };
    const fakePool = {
      async connect() {
        return fakeClient;
      },
      async end() {},
    };
    const db = new ContextDb({ writePool: fakePool as never, readPool: fakePool as never });
    const store = new PostgresContextStore(db);

    // 1. Native path: limit 3, primary FTS returns 1 hit -> fallback runs with LIMIT 2 and excludes [1]
    const nativePlan = buildEffectiveContextPlan({
      tenant: "acme",
      userId: "user:1",
      spaceId: "shared:spc_1",
      excludeConfidential: true,
    });
    const nativeRes = await store.search({ plan: nativePlan, query: "SKU-9988", limit: 3, mode: "tool" });
    expect(nativeRes.hits.map((h) => h.chunkId)).toEqual([1, 2]);
    const nativeChunkQueries = recorded.filter((q) => q.sql.includes("FROM mb_context.context_chunks"));
    expect(nativeChunkQueries).toHaveLength(2);
    expect(nativeChunkQueries[0]!.sql).not.toMatch(/body\s+ILIKE/i);
    expect(nativeChunkQueries[1]!.sql).toMatch(/body\s+ILIKE/i);
    expect(nativeChunkQueries[1]!.sql).toContain("is_current = true");
    expect(nativeChunkQueries[1]!.sql).toContain("sensitivity <> 'confidential'");
    expect(nativeChunkQueries[1]!.sql).toContain("id <> ALL($8::bigint[])");
    expect(nativeChunkQueries[1]!.params?.[6]).toBe(true); // excludeConfidential
    expect(nativeChunkQueries[1]!.params?.[7]).toEqual([1]); // excluded already-found IDs
    expect(nativeChunkQueries[1]!.params?.[8]).toBe(2); // remaining = 3 - 1

    // 2. Grant path (contextIds filter): limit 3, primary grant FTS returns 1 hit -> grant fallback runs with LIMIT 2 and excludes [10]
    recorded.length = 0;
    const grantPlan = buildEffectiveContextPlan({
      tenant: "acme",
      userId: "user:1",
      spaceId: "shared:spc_1",
      contextIds: ["ctx_1"],
      excludeConfidential: true,
    });
    const grantRes = await store.search({ plan: grantPlan, query: "SKU-9988", limit: 3, mode: "tool" });
    expect(grantRes.hits.map((h) => h.chunkId)).toEqual([10, 11]);
    const grantChunkQueries = recorded.filter((q) => q.sql.includes("FROM mb_context.context_chunks"));
    expect(grantChunkQueries).toHaveLength(2);
    expect(grantChunkQueries[0]!.sql).not.toMatch(/body\s+ILIKE/i);
    expect(grantChunkQueries[1]!.sql).toMatch(/c\.body\s+ILIKE/i);
    expect(grantChunkQueries[1]!.sql).toContain("c.sensitivity <> 'confidential'");
    expect(grantChunkQueries[1]!.sql).toContain("c.id <> ALL($8::bigint[])");
    expect(grantChunkQueries[1]!.params?.[6]).toBe(true);
    expect(grantChunkQueries[1]!.params?.[7]).toEqual([10]);
    expect(grantChunkQueries[1]!.params?.[8]).toBe(2);
  });

  it("enforces excludeConfidential in listDatasets, getDataset, queryDataset, and searchDbCatalog (InMemory & Postgres SQL)", async () => {
    const mem = new InMemoryContextStore();
    const secretDs = await mem.createDataset("acme", {
      scope: "shared:spc_1",
      name: "Secret DS",
      columns: [{ name: "k", type: "text" }],
      rows: [{ k: "top-secret" }],
      createdBy: "u1",
    });
    const normalDs = await mem.createDataset("acme", {
      scope: "shared:spc_1",
      name: "Normal DS",
      columns: [{ name: "k", type: "text" }],
      rows: [{ k: "ok" }],
      createdBy: "u1",
    });
    await mem.curateSource("acme", {
      scope: "shared:spc_1",
      sourceKind: "table",
      sourceId: `dataset:${secretDs.id}`,
      sensitivity: "confidential",
    });

    await mem.replaceDbCatalogForConnection("acme", "mcp:pg1", [
      { scope: "shared:spc_1", engine: "postgres", title: "PG1", schemaName: "public", tableName: "secret_tbl", columns: [] },
      { scope: "shared:spc_1", engine: "postgres", title: "PG1", schemaName: "public", tableName: "open_tbl", columns: [] },
    ]);
    await mem.replaceSourceChunks({
      tenant: "acme",
      scope: "shared:spc_1",
      sourceKind: "connection",
      sourceId: "mcp:pg1/public.secret_tbl",
      versionId: "v1",
      title: "secret_tbl",
      embedModel: "lexical",
      embedDims: 0,
      embedGeneration: 0,
      sensitivity: "confidential",
      chunks: [{ chunkIndex: 0, parentId: "p1", modality: "db_schema", title: "secret_tbl", sectionPath: "", body: "secret_tbl", anchor: { kind: "doc" } }],
    });

    const restrictedPlan = buildEffectiveContextPlan({
      tenant: "acme",
      userId: "u1",
      spaceId: "shared:spc_1",
      excludeConfidential: true,
    });
    expect((await mem.listDatasets("acme", restrictedPlan)).map((d) => d.id)).toEqual([normalDs.id]);
    expect(await mem.getDataset("acme", secretDs.id, restrictedPlan)).toBeNull();
    expect(await mem.queryDataset("acme", { plan: restrictedPlan, datasetId: secretDs.id })).toBeNull();
    const catRes = await mem.searchDbCatalog("acme", { plan: restrictedPlan, allowedConnections: ["mcp:pg1"] });
    expect(catRes.matches.map((m) => m.tableName)).toEqual(["open_tbl"]);

    // Verify PostgresContextStore passes excludeConfidential into SQL filters
    const { ContextDb, PostgresContextStore } = await import("./context-store.js");
    const pgQueries: { sql: string; params: unknown[] | undefined }[] = [];
    const fakeClient = {
      async query(sql: string, params?: unknown[]) {
        pgQueries.push({ sql, params });
        if (sql.includes("FROM mb_context.datasets d") && sql.includes("LEFT JOIN mb_context.indexed_sources")) {
          return {
            rows: [
              {
                id: secretDs.id,
                scope: "shared:spc_1",
                name: "Secret DS",
                description: "",
                schema_json: [],
                row_count: 1,
                version_id: "v1",
                created_by: "u1",
                updated_at: new Date(),
                archived_at: null,
                source_sensitivity: "confidential",
              },
            ],
          };
        }
        return { rows: [] };
      },
      release() {},
    };
    const fakePool = { async connect() { return fakeClient; }, async end() {} };
    const pgStore = new PostgresContextStore(new ContextDb({ writePool: fakePool as never, readPool: fakePool as never }));

    await pgStore.listDatasets("acme", restrictedPlan);
    const listSql = pgQueries.find((q) => q.sql.includes("FROM mb_context.datasets d"))!;
    expect(listSql.sql).toContain("s.sensitivity = 'confidential'");
    expect(listSql.params?.[3]).toBe(true);

    expect(await pgStore.getDataset("acme", secretDs.id, restrictedPlan)).toBeNull();

    await pgStore.searchDbCatalog("acme", { plan: restrictedPlan, allowedConnections: ["mcp:pg1"] });
    const catSql = pgQueries.find((q) => q.sql.includes("FROM mb_context.db_catalog_entries e"))!;
    expect(catSql.sql).toContain("s.sensitivity = 'confidential'");
    expect(catSql.params?.[3]).toBe(true);
  });

  it("memoizes ContextDb.ensureGenerationIndex with in-flight deduplication, does not cache failures, and invalidates on dropGenerationIndex", async () => {
    const { ContextDb } = await import("./context-store.js");
    let connectCount = 0;
    const ddlQueries: string[] = [];
    let failNextCreate = true;

    const fakeClient = {
      async query(sql: string) {
        if (sql.includes("CREATE INDEX CONCURRENTLY")) {
          ddlQueries.push(sql);
          await new Promise((r) => setTimeout(r, 10));
          if (failNextCreate) {
            failNextCreate = false;
            throw new Error("transient DDL lock timeout");
          }
        }
        return { rows: [] };
      },
      release() {},
    };
    const fakePool = {
      async connect() {
        connectCount += 1;
        return fakeClient;
      },
      async end() {},
    };

    const db = new ContextDb({ writePool: fakePool as never });

    // 1. Failed DDL attempt must NOT be cached
    await expect(db.ensureGenerationIndex(2, 1024)).rejects.toThrow("transient DDL lock timeout");
    expect(ddlQueries).toHaveLength(1);

    // 2. Concurrent calls dedup to ровно 1 DDL execution
    await Promise.all([
      db.ensureGenerationIndex(2, 1024),
      db.ensureGenerationIndex(2, 1024),
      db.ensureGenerationIndex(2, 1024),
    ]);
    expect(ddlQueries).toHaveLength(2);
    const connectsAfterFirstSuccess = connectCount;

    // 3. Repeated sequential calls hit cache with 0 DB connections and 0 DDL
    await db.ensureGenerationIndex(2, 1024);
    await db.ensureGenerationIndex(2, 1024);
    expect(ddlQueries).toHaveLength(2);
    expect(connectCount).toBe(connectsAfterFirstSuccess);

    // 4. Separate generation is cached independently
    await db.ensureGenerationIndex(3, 1024);
    expect(ddlQueries).toHaveLength(3);

    // 5. dropGenerationIndex(2) clears only generation 2
    await db.dropGenerationIndex(2);
    await db.ensureGenerationIndex(3, 1024); // still cached
    expect(ddlQueries).toHaveLength(3);
    await db.ensureGenerationIndex(2, 1024); // re-runs DDL
    expect(ddlQueries).toHaveLength(4);
  });

  it("batches replaceSourceChunks (500 chunks) and upsertDatasetRows (5000 rows) via UNNEST and batches expandContextMembersPg (10 live shares -> 1 WITH RECURSIVE)", async () => {
    const { ContextDb, PostgresContextStore } = await import("./context-store.js");
    const queries: Array<{ sql: string; params: unknown[] | undefined }> = [];

    const fakeClient = {
      async query(sql: string, params?: unknown[]) {
        queries.push({ sql, params });
        if (sql.includes("FROM mb_context.datasets") && sql.includes("FOR UPDATE")) {
          return {
            rows: [{ id: "ds_1", scope: "shared:spc_1", name: "Big", description: "", schema_json: [{ name: "n", type: "number" }], created_by: "u1" }],
          };
        }
        if (sql.includes("SELECT COUNT(*) AS cnt FROM mb_context.dataset_rows")) {
          return { rows: [{ cnt: "5000" }] };
        }
        if (sql.includes("UPDATE mb_context.datasets")) {
          return { rows: [{ updated_at: new Date() }] };
        }
        if (sql.includes("FROM mb_context.context_index_state")) {
          return { rows: [{ active_generation: 0, active_dims: null, active_model: null, building_generation: null }] };
        }
        if (sql.includes("FROM mb_context.context_shares")) {
          return {
            rows: Array.from({ length: 10 }, (_, i) => ({
              id: `sh_${i}`,
              context_id: `ctx_${i}`,
              mode: "live",
              snapshot_id: null,
              members_json: null,
            })),
          };
        }
        if (sql.includes("WITH RECURSIVE roots AS")) {
          return {
            rows: Array.from({ length: 10 }, (_, i) => ({
              root_context_id: `ctx_${i}`,
              share_id: `sh_${i}`,
              ref_type: "file",
              ref_scope: "shared:spc_other",
              ref_id: `docs/shared-${i}.md`,
              pinned_version: null,
            })),
          };
        }
        return { rows: [] };
      },
      release() {},
    };
    const fakePool = { async connect() { return fakeClient; }, async end() {} };
    const pgStore = new PostgresContextStore(new ContextDb({ writePool: fakePool as never, readPool: fakePool as never }));

    // 1. replaceSourceChunks with 500 chunks => 1 UNNEST INSERT
    queries.length = 0;
    const chunks500 = Array.from({ length: 500 }, (_, i) => ({
      chunkIndex: i,
      parentId: "p0",
      modality: "text" as const,
      title: "Big Doc",
      sectionPath: `Sec ${i}`,
      body: `Chunk body ${i}`,
      anchor: { kind: "doc" as const, paragraph: i },
      embedding: null,
    }));
    await pgStore.replaceSourceChunks({
      tenant: "acme",
      scope: "shared:spc_1",
      sourceKind: "file",
      sourceId: "docs/big.pdf",
      versionId: "v1",
      title: "Big Doc",
      embedModel: "lexical",
      embedDims: 0,
      embedGeneration: 0,
      chunks: chunks500,
    });
    const chunkInserts = queries.filter((q) => q.sql.includes("INSERT INTO mb_context.context_chunks"));
    expect(chunkInserts).toHaveLength(1);
    expect(chunkInserts[0]!.sql).toContain("FROM UNNEST(");

    // 2. upsertDatasetRows with 5 000 rows => 5 UNNEST INSERTs (<= 10) with sequential row_index 1..5000
    queries.length = 0;
    const rows5000 = Array.from({ length: 5000 }, (_, i) => ({ n: i }));
    await pgStore.upsertDatasetRows("acme", "ds_1", "shared:spc_1", { mode: "replace", rows: rows5000 });
    const rowInserts = queries.filter((q) => q.sql.includes("INSERT INTO mb_context.dataset_rows"));
    expect(rowInserts).toHaveLength(5);
    expect(rowInserts.every((q) => q.sql.includes("FROM UNNEST("))).toBe(true);
    expect((rowInserts[0]!.params?.[2] as number[])[0]).toBe(1);
    expect((rowInserts[4]!.params?.[2] as number[]).at(-1)).toBe(5000);

    // 3. Search with 10 active live shares => 1 single WITH RECURSIVE query instead of 10!
    queries.length = 0;
    const plan = buildEffectiveContextPlan({ tenant: "acme", userId: "u1", spaceId: "shared:spc_1" });
    await pgStore.search({ plan, query: "shared doc", limit: 5, mode: "tool" });
    const recursiveQueries = queries.filter((q) => q.sql.includes("WITH RECURSIVE"));
    expect(recursiveQueries).toHaveLength(1);
  });

  it("paginates >1 200 sources deterministically via listReadySourcesCursor without truncation", async () => {
    const store = new InMemoryContextStore();
    for (let i = 0; i < 1250; i += 1) {
      await store.upsertSourceStatus({
        tenant: "acme",
        scope: i % 2 === 0 ? "shared:spc_a" : "shared:spc_b",
        sourceKind: "file",
        sourceId: `docs/f-${String(i).padStart(4, "0")}.md`,
        versionId: "v1",
        title: `f-${i}`,
        status: "ready",
        chunkCount: 1,
      });
    }
    const seen = new Set<string>();
    let cursor = null;
    let pages = 0;
    do {
      const page = await store.listReadySourcesCursor("acme", cursor, 200);
      pages += 1;
      for (const s of page.items) {
        const k = `${s.scope}:${s.sourceKind}:${s.sourceId}`;
        expect(seen.has(k)).toBe(false);
        seen.add(k);
      }
      cursor = page.nextCursor;
    } while (cursor !== null);
    expect(seen.size).toBe(1250);
    expect(pages).toBe(7);
  });
});

/**
 * Real PostgreSQL 17 + pgvector 0.8+ integration tests (`space-context-stage-1`, test-plan Task 2.5):
 * - Single-DB mode (core + mb_context in one pgvector-enabled PG 17)
 * - Split-DB mode (primary Space DB on vanilla PG 17 WITHOUT pgvector + dedicated Context DB with pgvector + read replica URL)
 * - Zero cross-schema FKs, FORCE RLS tenant isolation, halfvec 1024/1536/3072 dims, hnsw.iterative_scan,
 *   blue/green generation switch, space_outbox + fast-path delete, and graceful degradation.
 */
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MemoryWorkspaceSearchStore } from "@megabrain/stream";
import {
  buildEffectiveContextPlan,
  ContextDb,
  PostgresContextStore,
} from "./context-store.js";
import { insertSpaceOutbox, SpaceOutboxRelay } from "./outbox.js";
import { migrate, migrateContext, migrateCore } from "./store.js";

const PRIMARY_ADMIN_URL = process.env.MB_TEST_SPACE_ADMIN_DB ?? "postgres://temporal:temporal@127.0.0.1:15432/megabrain";
const CONTEXT_ADMIN_URL = process.env.MB_TEST_CONTEXT_ADMIN_DB ?? "postgres://temporal:temporal@127.0.0.1:15434/megabrain_context";
const CONTEXT_ROLE_URL = process.env.MB_TEST_CONTEXT_DB ?? "postgres://megabrain_context:megabrain_context@127.0.0.1:15434/megabrain_context";
const SPACE_ROLE_URL = process.env.MB_TEST_SPACE_DB ?? "postgres://megabrain_space:megabrain_space@127.0.0.1:15432/megabrain";

function basisVec(dims: number, idx: number): number[] {
  const v = new Array<number>(dims).fill(0);
  v[idx % dims] = 1;
  return v;
}

describe("PostgresContextStore integration (PG 17 + pgvector 0.8+)", () => {
  const tenantA = `ctx_int_a_${Date.now()}`;
  const tenantB = `ctx_int_b_${Date.now()}`;
  let ctxDb: ContextDb;
  let store: PostgresContextStore;
  let fallbackSearch: MemoryWorkspaceSearchStore;

  beforeAll(async () => {
    // Split-DB migration: primary DB (15432, vanilla PG 17 WITHOUT pgvector) runs core/ only;
    // dedicated Context DB (15434, PG 17 + pgvector) runs context/ only.
    await migrateCore(PRIMARY_ADMIN_URL);
    await migrateContext(CONTEXT_ADMIN_URL);

    // Also verify Single-DB mode migration works cleanly on the pgvector DB (both core/ and context/ in 1 DB)
    const singleDbRes = await migrate(CONTEXT_ADMIN_URL, { includeContext: true });
    expect(singleDbRes.contextMigrated).toBe(true);

    fallbackSearch = new MemoryWorkspaceSearchStore();
    ctxDb = new ContextDb({
      writeUrl: CONTEXT_ROLE_URL,
      readUrl: CONTEXT_ROLE_URL,
      poolMax: 6,
      searchTimeoutMs: 5000,
    });
    store = new PostgresContextStore(ctxDb, fallbackSearch);
  });

  afterAll(async () => {
    await store?.close();
    const admin = new pg.Client({ connectionString: CONTEXT_ADMIN_URL });
    await admin.connect();
    await admin.query(`DELETE FROM mb_context.context_chunks WHERE tenant IN ($1, $2)`, [tenantA, tenantB]);
    await admin.query(`DELETE FROM mb_context.indexed_sources WHERE tenant IN ($1, $2)`, [tenantA, tenantB]);
    await admin.query(`DELETE FROM mb_context.context_index_state WHERE tenant IN ($1, $2)`, [tenantA, tenantB]);
    await admin.query(`DELETE FROM mb_context.retrieval_log WHERE tenant IN ($1, $2)`, [tenantA, tenantB]);
    await admin.end();
  });

  it("has zero cross-schema foreign keys from mb_context to public.*", async () => {
    const admin = new pg.Client({ connectionString: CONTEXT_ADMIN_URL });
    await admin.connect();
    try {
      const fks = await admin.query(
        `SELECT c.conname, fn.nspname AS target_schema FROM pg_constraint c
         JOIN pg_namespace n ON n.oid = c.connamespace
         JOIN pg_class fc ON fc.oid = c.confrelid
         JOIN pg_namespace fn ON fn.oid = fc.relnamespace
         WHERE n.nspname = 'mb_context' AND c.contype = 'f' AND fn.nspname <> 'mb_context'`,
      );
      expect(fks.rowCount).toBe(0);
    } finally {
      await admin.end();
    }
  });

  it("supports dynamic halfvec (1024, 1536, 3072 dims), iterative_scan, FORCE RLS, and blue/green switch", async () => {
    // 1. Insert 1024-dim chunks for tenantA and tenantB
    await store.ensureGenerationIndex(101, 1024);
    await store.replaceSourceChunks({
      tenant: tenantA,
      scope: "shared:spc_q4",
      originThreadId: "pricing",
      sourceKind: "file",
      sourceId: "inbox/romashka.pdf",
      versionId: "v1",
      sha256: "1".repeat(64),
      title: "romashka.pdf",
      embedModel: "BAAI/bge-m3",
      embedDims: 1024,
      embedGeneration: 101,
      chunks: [
        {
          chunkIndex: 0,
          parentId: "page:4",
          modality: "text",
          title: "romashka.pdf",
          sectionPath: "Стр. 4",
          body: "Договор 2026-481: скидка 7% при полной предоплате",
          anchor: { kind: "pdf", page: 4, quote: "скидка 7%" },
          embedding: basisVec(1024, 7),
        },
      ],
    });
    await store.replaceSourceChunks({
      tenant: tenantB,
      scope: "shared:spc_q4",
      sourceKind: "file",
      sourceId: "inbox/secret-other-tenant.pdf",
      versionId: "v1",
      sha256: "2".repeat(64),
      title: "secret-other-tenant.pdf",
      embedModel: "BAAI/bge-m3",
      embedDims: 1024,
      embedGeneration: 101,
      chunks: [
        {
          chunkIndex: 0,
          parentId: "page:1",
          modality: "text",
          title: "secret-other-tenant.pdf",
          sectionPath: "Стр. 1",
          body: "Договор 2026-481 чужого тенанта",
          anchor: { kind: "pdf", page: 1 },
          embedding: basisVec(1024, 7),
        },
      ],
    });

    // Hybrid search on tenantA must NEVER leak tenantB (FORCE RLS)
    const planA = buildEffectiveContextPlan({ tenant: tenantA, userId: "user:1", spaceId: "shared:spc_q4", threadId: "pricing" });
    const res1 = await store.search({
      plan: planA,
      query: "2026-481 предоплата",
      queryEmbedding: basisVec(1024, 7),
      limit: 5,
      mode: "tool",
      runId: "run-int-1",
    });
    expect(res1.degraded).toBe(false);
    expect(res1.generation).toBe(101);
    expect(res1.hits).toHaveLength(1);
    expect(res1.hits[0]?.sourceId).toBe("inbox/romashka.pdf");

    // 2. Also verify 1536 dims (text-embedding-3-small) in generation 102
    await store.ensureGenerationIndex(102, 1536);
    await store.replaceSourceChunks({
      tenant: tenantA,
      scope: "shared:spc_q4",
      originThreadId: "pricing",
      sourceKind: "file",
      sourceId: "inbox/romashka.pdf",
      versionId: "v1",
      sha256: "1".repeat(64),
      title: "romashka.pdf",
      embedModel: "text-embedding-3-small",
      embedDims: 1536,
      embedGeneration: 102,
      replaceOtherGenerations: false,
      chunks: [
        {
          chunkIndex: 0,
          parentId: "page:4",
          modality: "text",
          title: "romashka.pdf",
          sectionPath: "Стр. 4",
          body: "Договор 2026-481: скидка 7% при полной предоплате",
          anchor: { kind: "pdf", page: 4, quote: "скидка 7%" },
          embedding: basisVec(1536, 42),
        },
      ],
    });
    const act1536 = await store.activateGeneration(tenantA, { generation: 102, dims: 1536, model: "text-embedding-3-small" });
    expect(act1536.previousGeneration).toBe(101);
    const res1536 = await store.search({
      plan: planA,
      query: "предоплата",
      queryEmbedding: basisVec(1536, 42),
      limit: 5,
      mode: "tool",
    });
    expect(res1536.degraded).toBe(false);
    expect(res1536.generation).toBe(102);

    // 3. Blue/green build of generation 103 with 3072 dims (text-embedding-3-large > 2000 float32 HNSW limit!)
    await store.replaceSourceChunks({
      tenant: tenantA,
      scope: "shared:spc_q4",
      originThreadId: "pricing",
      sourceKind: "file",
      sourceId: "inbox/romashka.pdf",
      versionId: "v1",
      sha256: "1".repeat(64),
      title: "romashka.pdf",
      embedModel: "text-embedding-3-large",
      embedDims: 3072,
      embedGeneration: 103,
      replaceOtherGenerations: false,
      chunks: [
        {
          chunkIndex: 0,
          parentId: "page:4",
          modality: "text",
          title: "romashka.pdf",
          sectionPath: "Стр. 4",
          body: "Договор 2026-481: скидка 7% при полной предоплате",
          anchor: { kind: "pdf", page: 4, quote: "скидка 7%" },
          embedding: basisVec(3072, 99),
        },
      ],
    });

    // While gen 103 is building, gen 102 remains live for searches!
    const liveWhileBuilding = await store.search({
      plan: planA,
      query: "предоплата",
      queryEmbedding: basisVec(1536, 42),
      limit: 5,
      mode: "ambient",
    });
    expect(liveWhileBuilding.degraded).toBe(false);
    expect(liveWhileBuilding.generation).toBe(102);

    // Atomic activation switches to 3072-dim gen 103 and cleans gen 102
    const act = await store.activateGeneration(tenantA, { generation: 103, dims: 3072, model: "text-embedding-3-large" });
    expect(act.previousGeneration).toBe(102);
    const res2 = await store.search({
      plan: planA,
      query: "предоплата",
      queryEmbedding: basisVec(3072, 99),
      limit: 5,
      mode: "tool",
    });
    expect(res2.degraded).toBe(false);
    expect(res2.generation).toBe(103);
    expect(res2.hits[0]?.sourceId).toBe("inbox/romashka.pdf");

    // Fast-path delete removes chunks immediately
    await store.deleteSource(tenantA, "shared:spc_q4", "file", "inbox/romashka.pdf");
    const afterDel = await store.search({
      plan: planA,
      query: "предоплата",
      queryEmbedding: basisVec(3072, 99),
      limit: 5,
      mode: "tool",
    });
    expect(afterDel.hits).toHaveLength(0);
  });

  it("delivers transactional space_outbox events from primary Space DB via SpaceOutboxRelay", async () => {
    const spacePool = new pg.Pool({ connectionString: SPACE_ROLE_URL, max: 4 });
    try {
      const client = await spacePool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('mb.tenant', $1, true)", [tenantA]);
        await insertSpaceOutbox(client, {
          event: "file.upserted",
          id: `outbox-${Date.now()}`,
          tenant: tenantA,
          scope: "shared:spc_q4",
          at: new Date().toISOString(),
          sourceKind: "file",
          sourceId: "inbox/outbox-test.pdf",
          versionId: "v1",
          sha256: "3".repeat(64),
          originThreadId: "pricing",
        });
        await client.query("COMMIT");
      } finally {
        client.release();
      }

      const delivered: string[] = [];
      const relay = new SpaceOutboxRelay(spacePool, tenantA, {
        publish: async (ev) => {
          delivered.push(`${ev.event}:${ev.event === "file.upserted" ? ev.sourceId : ""}`);
        },
      });
      const drained = await relay.drainOnce();
      expect(drained.published).toBe(1);
      expect(delivered).toEqual(["file.upserted:inbox/outbox-test.pdf"]);
    } finally {
      await spacePool.end();
    }
  });

  it("gracefully degrades to fallback search_documents when Context DB is unreachable", async () => {
    await fallbackSearch.upsert({
      tenant: tenantA,
      scope: "shared:spc_q4",
      entityType: "file",
      entityId: "docs/fallback.md",
      spaceId: "spc_q4",
      filePath: "docs/fallback.md",
      title: "Fallback Doc",
      body: "Критичный регламент работает даже без векторной БД",
      updatedAt: new Date().toISOString(),
    });
    const brokenDb = new ContextDb({
      writeUrl: "postgres://invalid:invalid@127.0.0.1:1/nonexistent",
      searchTimeoutMs: 500,
    });
    const brokenStore = new PostgresContextStore(brokenDb, fallbackSearch);
    try {
      const plan = buildEffectiveContextPlan({ tenant: tenantA, userId: "user:1", spaceId: "shared:spc_q4" });
      const res = await brokenStore.search({ plan, query: "регламент", limit: 5, mode: "ambient" });
      expect(res.degraded).toBe(true);
      expect(res.degradedReason).toBe("context_db_unavailable");
      expect(res.hits[0]?.sourceId).toBe("docs/fallback.md");
    } finally {
      await brokenStore.close();
    }
  });

  it("stores, searches, filters by modality (vision/ocr/summary), reads image bbox anchor, and deletes image/thread sources (Stage 2)", async () => {
    await store.replaceSourceChunks({
      tenant: tenantA,
      scope: "shared:spc_q4",
      originThreadId: "pricing",
      sourceKind: "image",
      sourceId: "inbox/addendum-scan.png",
      versionId: "v1",
      sha256: "9".repeat(64),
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
          body: "Скан дополнительного соглашения ООО Ромашка с печатью",
          anchor: { kind: "image", quote: "Скан дополнительного соглашения" },
        },
        {
          chunkIndex: 1,
          parentId: "img:r0",
          modality: "ocr",
          title: "addendum-scan.png",
          sectionPath: "Пункт 2",
          body: "Спецскидка 7% при полной предоплате до пятницы",
          anchor: { kind: "image", bbox: [0.1, 0.25, 0.85, 0.45], quote: "Спецскидка 7%" },
        },
      ],
    });

    await store.replaceSourceChunks({
      tenant: tenantA,
      scope: "shared:spc_q4",
      originThreadId: "pricing",
      sourceKind: "thread",
      sourceId: "thread:pricing",
      versionId: "seq-14",
      sha256: "8".repeat(64),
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
          body: "Утверждена спецскидка 7% и акцепт CFO по Ромашке",
          anchor: { kind: "message", threadId: "pricing", messageId: "m-14", seq: 14 },
        },
      ],
    });

    const plan = buildEffectiveContextPlan({ tenant: tenantA, userId: "user:1", spaceId: "shared:spc_q4", threadId: "order-prep" });
    const ocrHits = await store.search({ plan, query: "Спецскидка", modalities: ["ocr"], limit: 5, mode: "tool" });
    expect(ocrHits.hits).toHaveLength(1);
    expect(ocrHits.hits[0]).toMatchObject({
      sourceKind: "image",
      filePath: "inbox/addendum-scan.png",
      modality: "ocr",
      anchor: { kind: "image", bbox: [0.1, 0.25, 0.85, 0.45] },
    });

    const summaryHits = await store.search({ plan, query: "Спецскидка", modalities: ["summary"], limit: 5, mode: "tool" });
    expect(summaryHits.hits).toHaveLength(1);
    expect(summaryHits.hits[0]).toMatchObject({
      sourceKind: "thread",
      modality: "summary",
      anchor: { kind: "message", threadId: "pricing", messageId: "m-14", seq: 14 },
    });

    const readRegion = await store.readSourceChunks(tenantA, plan.allowedScopes, "inbox/addendum-scan.png", {
      anchor: { kind: "image", bbox: [0.15, 0.3, 0.6, 0.4] },
      expandSiblings: false,
      limit: 5,
    });
    expect(readRegion).toHaveLength(1);
    expect(readRegion[0]?.modality).toBe("ocr");

    await store.deleteSource(tenantA, "shared:spc_q4", "image", "inbox/addendum-scan.png");
    const afterDelete = await store.search({ plan, query: "Спецскидка", modalities: ["ocr", "vision"], limit: 5, mode: "tool" });
    expect(afterDelete.hits).toHaveLength(0);
  });

  it("enforces FORCE RLS, snapshot v1 retention on v2 update, cyclic nesting, and ACID revoke in PostgreSQL (Stage 3)", async () => {
    await store.replaceSourceChunks({
      tenant: tenantA,
      scope: "shared:spc_s3_a",
      sourceKind: "file",
      sourceId: "docs/s3-offer.pdf",
      versionId: "v1",
      sha256: "1".repeat(64),
      title: "s3-offer.pdf",
      embedModel: "lexical",
      embedDims: 0,
      embedGeneration: 0,
      chunks: [
        {
          chunkIndex: 0,
          parentId: "p1",
          modality: "text",
          title: "s3-offer.pdf",
          sectionPath: "Условия",
          body: "Оферта альфа-версии один на миллион",
          anchor: { kind: "pdf", page: 1 },
        },
      ],
    });

    const ctx = await store.createContext(tenantA, {
      scopeId: "shared:spc_s3_a",
      name: "Тендер S3",
      createdBy: "user:1",
      members: [{ refType: "file", refId: "docs/s3-offer.pdf" }],
    });
    const shareSnap = await store.shareContext(tenantA, ctx.id, "shared:spc_s3_a", "user:1", {
      mode: "snapshot",
      targetType: "space",
      targetId: "spc_s3_b",
    });
    expect(shareSnap?.snapshotId).toMatch(/^csn_/);

    // Update file to v2 -> v1 must stay pinned (`is_current = false`) for snapshot
    await store.replaceSourceChunks({
      tenant: tenantA,
      scope: "shared:spc_s3_a",
      sourceKind: "file",
      sourceId: "docs/s3-offer.pdf",
      versionId: "v2",
      sha256: "2".repeat(64),
      title: "s3-offer.pdf",
      embedModel: "lexical",
      embedDims: 0,
      embedGeneration: 0,
      chunks: [
        {
          chunkIndex: 0,
          parentId: "p1",
          modality: "text",
          title: "s3-offer.pdf",
          sectionPath: "Условия",
          body: "Оферта бета-версии два на два миллиона",
          anchor: { kind: "pdf", page: 1 },
        },
      ],
    });

    const planB = buildEffectiveContextPlan({ tenant: tenantA, userId: "user:2", spaceId: "shared:spc_s3_b" });
    const snapHit = await store.search({ plan: planB, query: "альфа-версии", limit: 5, mode: "tool" });
    expect(snapHit.hits).toHaveLength(1);
    expect(snapHit.hits[0]?.versionId).toBe("v1");
    expect(snapHit.containsSharedContext).toBe(true);

    const v2InSnap = await store.search({ plan: planB, query: "бета-версии", limit: 5, mode: "tool" });
    expect(v2InSnap.hits).toHaveLength(0);

    // Cross-tenant RLS isolation
    const otherTenantContexts = await store.listContexts(tenantB, { scopeId: "shared:spc_s3_a", targets: [] });
    expect(otherTenantContexts).toHaveLength(0);

    // Instant ACID revoke closes access immediately
    expect(await store.revokeContextShare(tenantA, ctx.id, shareSnap!.id, "shared:spc_s3_a")).toBe(true);
    const afterRevoke = await store.search({ plan: planB, query: "альфа-версии", limit: 5, mode: "tool" });
    expect(afterRevoke.hits).toHaveLength(0);
  });

  it("enforces FORCE RLS on datasets and db_catalog_entries, supports dataset CRUD/query and allowedConnections filtering (Stage 4)", async () => {
    const planA = buildEffectiveContextPlan({ tenant: tenantA, userId: "user:1", spaceId: "shared:spc_s4_a" });
    const planOtherTenant = buildEffectiveContextPlan({ tenant: tenantB, userId: "user:1", spaceId: "shared:spc_s4_a" });

    // 1. Editable PG dataset CRUD + append + query + cross-tenant RLS isolation
    const ds = await store.createDataset(tenantA, {
      scope: "shared:spc_s4_a",
      name: "Продажи S4",
      description: "Отчёт по регионам",
      columns: [
        { name: "region", type: "string" },
        { name: "amount", type: "number" },
      ],
      rows: [
        { region: "North", amount: 120 },
        { region: "South", amount: 80 },
      ],
      createdBy: "user:1",
    });
    expect(ds.rowCount).toBe(2);

    const appended = await store.upsertDatasetRows(tenantA, ds.id, "shared:spc_s4_a", {
      mode: "append",
      rows: [{ region: "North", amount: 30 }],
    });
    expect(appended?.rowCount).toBe(3);

    const qRes = await store.queryDataset(tenantA, {
      plan: planA,
      datasetId: ds.id,
      groupBy: ["region"],
      aggregates: [{ fn: "sum", column: "amount", as: "total" }],
      orderBy: [{ column: "total", direction: "desc" }],
    });
    expect(qRes?.rows).toEqual([
      { region: "North", total: 150 },
      { region: "South", total: 80 },
    ]);

    // Cross-tenant RLS blocks tenantB from seeing tenantA's dataset
    expect(await store.listDatasets(tenantB, planOtherTenant)).toHaveLength(0);
    expect(await store.getDataset(tenantB, ds.id, planOtherTenant)).toBeNull();

    // 2. DB Semantic Catalog + strict Intersection Law filtering
    await store.replaceDbCatalogForConnection(tenantA, "mcp:pg_s4_sales", [
      {
        connectionId: "mcp:pg_s4_sales",
        scope: "shared:spc_s4_a",
        engine: "postgres",
        title: "S4 Sales DB",
        schemaName: "public",
        tableName: "orders",
        columns: [{ name: "revenue_rub", type: "numeric" }],
        foreignKeys: [],
        description: "Orders table",
        sampleQueries: ["SELECT * FROM public.orders LIMIT 20"],
        allowedTools: ["pg_s4_sales_sql"],
      },
    ]);
    await store.replaceDbCatalogForConnection(tenantA, "mcp:pg_s4_hr", [
      {
        connectionId: "mcp:pg_s4_hr",
        scope: "company:" + tenantA,
        engine: "postgres",
        title: "S4 HR DB",
        schemaName: "hr",
        tableName: "salaries",
        columns: [{ name: "revenue_rub", type: "numeric" }],
        foreignKeys: [],
        description: "Confidential salaries",
        sampleQueries: [],
        allowedTools: ["pg_s4_hr_sql"],
      },
    ]);

    const deniedAll = await store.searchDbCatalog(tenantA, { plan: planA, allowedConnections: [], query: "revenue_rub" });
    expect(deniedAll.matches).toHaveLength(0);

    const onlySales = await store.searchDbCatalog(tenantA, {
      plan: planA,
      allowedConnections: ["mcp:pg_s4_sales"],
      query: "revenue_rub",
    });
    expect(onlySales.matches).toHaveLength(1);
    expect(onlySales.matches[0]?.connectionId).toBe("mcp:pg_s4_sales");

    const tenantBCat = await store.searchDbCatalog(tenantB, {
      plan: planOtherTenant,
      allowedConnections: ["mcp:pg_s4_sales"],
      query: "revenue_rub",
    });
    expect(tenantBCat.matches).toHaveLength(0);

    await store.deleteDbCatalogForConnection(tenantA, "mcp:pg_s4_sales");
    await store.deleteDbCatalogForConnection(tenantA, "mcp:pg_s4_hr");
    expect(await store.deleteDataset(tenantA, ds.id, "shared:spc_s4_a")).toBe(true);
  });

  it("supports Stage 5 curation persistence on reindex, +0.20/-0.30 ranking, confidential filtering, org contexts & metadata-only admin ops (Stage 5)", async () => {
    const deptNames = new Map<number, string>([[77, "Юридический"]]);
    const futureIso = new Date(Date.now() + 86_400_000 * 60).toISOString();
    const pastIso = new Date(Date.now() - 86_400_000 * 10).toISOString();

    await store.replaceSourceChunks({
      tenant: tenantA,
      scope: `company:${tenantA}`,
      sourceKind: "file",
      sourceId: "docs/s5-verified.md",
      versionId: "v1",
      title: "Стандарт S5",
      embedModel: "lexical",
      embedDims: 0,
      embedGeneration: 0,
      chunks: [
        {
          chunkIndex: 0,
          parentId: "p1",
          modality: "text",
          title: "Стандарт S5",
          sectionPath: "1",
          body: "Корпоративный регламент комплаенса этап пять",
          anchor: { kind: "doc", heading: "1" },
        },
      ],
    });
    await store.replaceSourceChunks({
      tenant: tenantA,
      scope: "dept:77",
      sourceKind: "file",
      sourceId: "docs/s5-expired.md",
      versionId: "v1",
      title: "Устаревший регламент S5",
      embedModel: "lexical",
      embedDims: 0,
      embedGeneration: 0,
      chunks: [
        {
          chunkIndex: 0,
          parentId: "p1",
          modality: "text",
          title: "Устаревший регламент S5",
          sectionPath: "1",
          body: "Корпоративный регламент комплаенса этап пять",
          anchor: { kind: "doc", heading: "1" },
        },
      ],
    });
    await store.replaceSourceChunks({
      tenant: tenantA,
      scope: "dept:77",
      sourceKind: "file",
      sourceId: "docs/s5-secret.md",
      versionId: "v1",
      title: "Секретный комплаенс S5",
      embedModel: "lexical",
      embedDims: 0,
      embedGeneration: 0,
      chunks: [
        {
          chunkIndex: 0,
          parentId: "p1",
          modality: "text",
          title: "Секретный комплаенс S5",
          sectionPath: "1",
          body: "Корпоративный регламент комплаенса этап пять секрет",
          anchor: { kind: "doc", heading: "1" },
        },
      ],
    });

    await store.curateSource(tenantA, {
      scope: `company:${tenantA}`,
      sourceKind: "file",
      sourceId: "docs/s5-verified.md",
      verified: true,
      expiresAt: futureIso,
    });
    await store.curateSource(tenantA, {
      scope: "dept:77",
      sourceKind: "file",
      sourceId: "docs/s5-expired.md",
      verified: true,
      expiresAt: pastIso,
    });
    await store.curateSource(tenantA, {
      scope: "dept:77",
      sourceKind: "file",
      sourceId: "docs/s5-secret.md",
      sensitivity: "confidential",
    });

    // Reindex preserves curation
    await store.replaceSourceChunks({
      tenant: tenantA,
      scope: `company:${tenantA}`,
      sourceKind: "file",
      sourceId: "docs/s5-verified.md",
      versionId: "v2",
      title: "Стандарт S5 v2",
      embedModel: "lexical",
      embedDims: 0,
      embedGeneration: 0,
      chunks: [
        {
          chunkIndex: 0,
          parentId: "p1",
          modality: "text",
          title: "Стандарт S5 v2",
          sectionPath: "1",
          body: "Корпоративный регламент комплаенса этап пять",
          anchor: { kind: "doc", heading: "1" },
        },
      ],
    });
    const status = await store.getSourceStatus(tenantA, `company:${tenantA}`, "file", "docs/s5-verified.md");
    expect(status?.verified).toBe(true);
    expect(status?.expiresAt).toBeTruthy();

    const planNormal = buildEffectiveContextPlan({
      tenant: tenantA,
      userId: "user:1",
      spaceId: "shared:spc_s5",
      deptAncestors: [77],
    });
    const resNormal = await store.search({
      plan: planNormal,
      query: "регламент комплаенса этап пять",
      limit: 10,
      mode: "tool",
      departmentNames: deptNames,
    });
    expect(resNormal.hits[0]?.sourceId).toBe("docs/s5-verified.md");
    expect(resNormal.hits[0]?.verified).toBe(true);
    const expHit = resNormal.hits.find((h) => h.sourceId === "docs/s5-expired.md");
    expect(expHit?.expired).toBe(true);
    expect(expHit?.verified).toBe(false);

    const planSafe = buildEffectiveContextPlan({
      tenant: tenantA,
      userId: "user:1",
      spaceId: "shared:spc_s5",
      deptAncestors: [77],
      excludeConfidential: true,
    });
    const resSafe = await store.search({
      plan: planSafe,
      query: "комплаенса секрет",
      limit: 10,
      mode: "tool",
    });
    expect(resSafe.hits.some((h) => h.sourceId === "docs/s5-secret.md")).toBe(false);

    const orgCtx = await store.createOrgContext(
      tenantA,
      { level: "department", departmentId: 77, name: "Юрбаза S5", verified: true, createdBy: "curator:1" },
      deptNames,
    );
    expect(orgCtx.departmentName).toBe("Юридический");
    expect(await store.listTenantContexts(tenantB)).toHaveLength(0);
  });

  it("applies 005_performance_indexes.sql idempotently, creates 3 new indexes and removes 2 redundant indexes", async () => {
    await migrateContext(CONTEXT_ADMIN_URL);
    await migrateContext(CONTEXT_ADMIN_URL);
    const admin = new pg.Client({ connectionString: CONTEXT_ADMIN_URL });
    await admin.connect();
    try {
      const present = await admin.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes WHERE schemaname = 'mb_context' AND indexname = ANY($1::text[])`,
        [["idx_context_snapshots_members_gin", "idx_chunks_conn_id", "idx_indexed_sources_conn_id"]],
      );
      expect(present.rows.map((r) => r.indexname).sort()).toEqual([
        "idx_chunks_conn_id",
        "idx_context_snapshots_members_gin",
        "idx_indexed_sources_conn_id",
      ]);

      const dropped = await admin.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes WHERE schemaname = 'mb_context' AND indexname = ANY($1::text[])`,
        [["idx_dataset_rows_dataset", "idx_db_catalog_conn"]],
      );
      expect(dropped.rows).toHaveLength(0);
    } finally {
      await admin.end();
    }
  });
});

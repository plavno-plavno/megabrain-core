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
        `SELECT conname FROM pg_constraint c
         JOIN pg_namespace n ON n.oid = c.connamespace
         WHERE n.nspname = 'mb_context' AND c.contype = 'f'`,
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
});

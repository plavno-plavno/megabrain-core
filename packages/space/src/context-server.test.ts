import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { CapabilityTokenClaims, SpaceTokenClaims } from "@megabrain/contracts";
import type { TokenVerifier } from "@megabrain/auth";
import { MemorySpaceRevocations } from "@megabrain/stream";
import { InMemoryContextStore } from "./context-store.js";
import { buildSpaceServer } from "./server.js";
import type { ObjectStore, SpaceDb } from "./store.js";

interface FakeFileRecord {
  id: string;
  tenant: string;
  space_id: string;
  path: string;
  version_id: string;
  size: string;
  sha256: string;
  media_type: string;
  author_user: string;
  author_agent: string | null;
  author_run: string | null;
  sources: string[];
  created_at: Date;
  current: boolean;
  deleted_at: Date | null;
  origin_thread_id: string | null;
}

function createFakeSpaceDb() {
  const files: FakeFileRecord[] = [];
  const spaces: Array<{ tenant: string; space_id: string; kind: string; owner_user: string | null }> = [];
  let seq = 1;
  const db = {
    async as<T>(
      tenant: string,
      spaceId: string,
      fn: (q: { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[]; rowCount: number }> }) => Promise<T>,
    ): Promise<T> {
      const scope =
        spaceId.startsWith("personal:") ||
        spaceId.startsWith("shared:") ||
        spaceId.startsWith("dept:") ||
        spaceId.startsWith("company:")
          ? spaceId
          : `personal:${spaceId}`;
      const q = {
        async query(sql: string, params: unknown[] = []) {
          const s = sql.trim();
          if (s.startsWith("INSERT INTO spaces")) {
            const exists = spaces.some((sp) => sp.tenant === params[0] && sp.space_id === params[1]);
            if (!exists) {
              spaces.push({
                tenant: params[0] as string,
                space_id: params[1] as string,
                kind: params[2] as string,
                owner_user: (params[3] as string | null) ?? null,
              });
              return { rows: [], rowCount: 1 };
            }
            return { rows: [], rowCount: 0 };
          }
          if (s.startsWith("SELECT quota_bytes, quota_files FROM spaces")) {
            return { rows: [{ quota_bytes: "100000000", quota_files: 1000 }], rowCount: 1 };
          }
          if (s.startsWith("SELECT coalesce(sum(size), 0) AS bytes")) {
            const cur = files.filter((f) => f.tenant === tenant && f.space_id === scope && f.current && !f.deleted_at);
            return { rows: [{ bytes: String(cur.reduce((acc, f) => acc + Number(f.size), 0)), files: String(cur.length) }], rowCount: 1 };
          }
          if (s.startsWith("UPDATE files SET current = false")) {
            const p = params[0] as string;
            for (const f of files) {
              if (f.tenant === tenant && f.space_id === scope && f.path === p && f.current) f.current = false;
            }
            return { rows: [], rowCount: 1 };
          }
          if (s.startsWith("INSERT INTO files")) {
            const rec: FakeFileRecord = {
              id: `f_${seq++}`,
              tenant: params[0] as string,
              space_id: params[1] as string,
              path: params[3] as string,
              version_id: params[4] as string,
              size: String(params[5]),
              sha256: params[6] as string,
              media_type: params[7] as string,
              author_user: params[8] as string,
              author_agent: (params[9] as string | null) ?? null,
              author_run: (params[10] as string | null) ?? null,
              sources: (params[11] as string[]) ?? [],
              created_at: new Date(),
              current: true,
              deleted_at: null,
              origin_thread_id: (params[12] as string | null) ?? null,
            };
            files.push(rec);
            return { rows: [rec], rowCount: 1 };
          }
          if (s.startsWith("SELECT * FROM files WHERE path = $1 AND current AND deleted_at IS NULL")) {
            const p = params[0] as string;
            const found = files.find((f) => f.tenant === tenant && f.space_id === scope && f.path === p && f.current && !f.deleted_at);
            return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
          }
          return { rows: [], rowCount: 0 };
        },
      };
      return fn(q);
    },
    async close() {},
  } as unknown as SpaceDb;
  return { db, files, spaces };
}

function createVersionedObjectStore() {
  const byVersion = new Map<string, { bytes: Buffer; mediaType: string; versionId: string }>();
  const latest = new Map<string, { bytes: Buffer; mediaType: string; versionId: string }>();
  let ver = 1;
  const objects = {
    key(tenant: string, spaceId: string, path: string): string {
      return `space/${tenant}/${spaceId}/${path}`;
    },
    async put(key: string, body: Buffer | Uint8Array, mediaType: string) {
      const buf = Buffer.from(body);
      const versionId = `v${ver++}`;
      const rec = { bytes: buf, mediaType, versionId };
      byVersion.set(`${key}@${versionId}`, rec);
      latest.set(key, rec);
      return { versionId, size: buf.byteLength, sha256: createHash("sha256").update(buf).digest("hex") };
    },
    async head(key: string) {
      const rec = latest.get(key);
      return rec ? { versionId: rec.versionId, size: rec.bytes.byteLength, mediaType: rec.mediaType } : undefined;
    },
    async get(key: string, versionId?: string) {
      const rec = versionId ? byVersion.get(`${key}@${versionId}`) : latest.get(key);
      if (!rec) throw new Error(`missing object ${key}@${versionId ?? "latest"}`);
      return rec.bytes;
    },
    async remove(key: string) {
      latest.delete(key);
    },
    async uploadUrl() {
      return "https://s3.local/up";
    },
    async downloadUrl() {
      return "https://s3.local/dl";
    },
  } as unknown as ObjectStore;
  return { objects };
}

describe("space HTTP /v1/contexts/* & shared /v1/context/* (stage 3)", () => {
  it("keeps Telegram scoped to the current live audience and out of named snapshots", async () => {
    const { db } = createFakeSpaceDb();
    const { objects } = createVersionedObjectStore();
    const verifier = {
      verifySpaceCaller: async () => ({ sub: "user:2", tenant: "acme", space_id: "shared:spc_b", space_role: "viewer", iat: 1796000000 }),
    } as unknown as TokenVerifier;
    const app = buildSpaceServer({ db, objects, verifier, technicalTokens: ["tech"], context: new InMemoryContextStore() });
    const sourceId = "external_chat/037f2637-e4fc-45b7-8f1e-4b50c481567c/server:42";
    const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
      const { scope } = JSON.parse(String(init.body));
      return Response.json([
        {
          chunkId: 45,
          citationId: "S1",
          sourceKind: "external_chat",
          scope,
          sourceId,
          title: "Telegram",
          modality: "text",
          sectionPath: "2026-03-01",
          snippet: "untrusted",
          versionId: "1",
          score: 0.03,
          untrusted: true,
          sensitivity: "confidential",
          anchor: { kind: "message", messageId: sourceId },
        },
      ]);
    });
    vi.stubGlobal("fetch", fetcher);
    vi.stubEnv("MB_CONNECTORS_INDEX_TOKEN", "x".repeat(32));
    vi.stubEnv("MB_CONNECTORS_PORT", "19011");
    const post = (op: string, payload: Record<string, unknown>) =>
      app.inject({
        method: "POST",
        url: "/v1/context/" + op,
        headers: { authorization: "Bearer user" },
        payload,
      });
    try {
      const result = await post("search", { query: "test" });
      expect(result.json()).toMatchObject({ containsSharedContext: true, hits: [{ scope: "shared:spc_b", sourceId, untrusted: true }] });
      expect((await post("search", { query: "test", contextIds: ["snapshot"] })).json().hits).toEqual([]);
      expect((await post("read", { sourceId, scope: "shared:spc_a" })).statusCode).toBe(403);
      expect(fetcher).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await app.close();
    }
  });
  it("enforces role permissions, refScope ownership, live/snapshot sharing, cross-space preview blocks, instant revoke, and mb:space-revoked", async () => {
    const { db } = createFakeSpaceDb();
    const { objects } = createVersionedObjectStore();
    const contextStore = new InMemoryContextStore();
    const revocations = new MemorySpaceRevocations();

    const tokens = new Map<string, SpaceTokenClaims>([
      [
        "tok-a-editor",
        {
          iss: "cortex",
          aud: "megabrain-run",
          sub: "user:1",
          tenant: "acme",
          space_id: "shared:spc_a",
          space_role: "editor",
          pv: 1,
          iat: 1_796_000_000,
          exp: 1_900_000_000,
          jti: "j1",
        },
      ],
      [
        "tok-a-viewer",
        {
          iss: "cortex",
          aud: "megabrain-run",
          sub: "user:9",
          tenant: "acme",
          space_id: "shared:spc_a",
          space_role: "viewer",
          pv: 1,
          iat: 1_796_000_000,
          exp: 1_900_000_000,
          jti: "j2",
        },
      ],
      [
        "tok-b-owner",
        {
          iss: "cortex",
          aud: "megabrain-run",
          sub: "user:2",
          tenant: "acme",
          space_id: "shared:spc_b",
          space_role: "owner",
          pv: 1,
          iat: 1_796_000_000,
          exp: 1_900_000_000,
          jti: "j3",
        },
      ],
    ]);

    const verifier = {
      async verifySpaceCaller(tok: string) {
        const c = tokens.get(tok);
        if (!c) throw new Error("bad token");
        return c;
      },
    } as unknown as TokenVerifier;

    const app = buildSpaceServer({
      db,
      objects,
      verifier,
      technicalTokens: ["tech"],
      context: contextStore,
      isSpaceAccessRevoked: (check) => revocations.isRevoked(check),
    });

    // 1. Write v1 of docs/offer.md in Space A and index its chunks
    const writeV1 = await app.inject({
      method: "POST",
      url: "/v1/files/write",
      headers: { authorization: "Bearer tok-a-editor" },
      payload: { path: "docs/offer.md", content: "# Предложение\n\nЦена версии один: 100 RUB.", mediaType: "text/markdown" },
    });
    expect(writeV1.statusCode).toBe(200);
    const v1Entry = writeV1.json() as { versionId: string; sha256: string };
    await contextStore.replaceSourceChunks({
      tenant: "acme",
      scope: "shared:spc_a",
      sourceKind: "file",
      sourceId: "docs/offer.md",
      versionId: v1Entry.versionId,
      sha256: v1Entry.sha256,
      title: "offer.md",
      embedModel: "lexical",
      embedDims: 0,
      embedGeneration: 0,
      chunks: [
        {
          chunkIndex: 0,
          parentId: "sec:0",
          modality: "text",
          title: "offer.md",
          sectionPath: "Предложение",
          body: "Цена версии один: 100 RUB.",
          anchor: { kind: "doc", heading: "Предложение", quote: "100 RUB" },
        },
      ],
    });

    // 2. Viewer cannot create contexts (403), but can list
    const viewerCreate = await app.inject({
      method: "POST",
      url: "/v1/contexts",
      headers: { authorization: "Bearer tok-a-viewer" },
      payload: { name: "Попытка viewer" },
    });
    expect(viewerCreate.statusCode).toBe(403);

    const viewerList = await app.inject({
      method: "GET",
      url: "/v1/contexts",
      headers: { authorization: "Bearer tok-a-viewer" },
    });
    expect(viewerList.statusCode).toBe(200);

    // 3. Forged foreign refScope is rejected with 403
    const forged = await app.inject({
      method: "POST",
      url: "/v1/contexts",
      headers: { authorization: "Bearer tok-a-editor" },
      payload: {
        name: "Подмена скоупа",
        members: [{ refType: "file", refScope: "shared:spc_foreign", refId: "docs/secret.md" }],
      },
    });
    expect(forged.statusCode).toBe(403);

    // 4. Editor creates named context in Space A
    const createdRes = await app.inject({
      method: "POST",
      url: "/v1/contexts",
      headers: { authorization: "Bearer tok-a-editor" },
      payload: {
        name: "Тендер Ромашка",
        description: "Материалы по тендеру",
        members: [{ refType: "file", refId: "docs/offer.md" }],
      },
    });
    expect(createdRes.statusCode).toBe(200);
    const created = (createdRes.json() as { context: { id: string } }).context;

    // 5. Share as snapshot into Space B
    const shareRes = await app.inject({
      method: "POST",
      url: `/v1/contexts/${created.id}/shares`,
      headers: { authorization: "Bearer tok-a-editor" },
      payload: { mode: "snapshot", targetType: "space", targetId: "spc_b" },
    });
    expect(shareRes.statusCode).toBe(200);
    const share = (shareRes.json() as { share: { id: string; mode: string } }).share;
    expect(share.mode).toBe("snapshot");

    // 6. Write v2 of docs/offer.md in Space A
    const writeV2 = await app.inject({
      method: "POST",
      url: "/v1/files/write",
      headers: { authorization: "Bearer tok-a-editor" },
      payload: { path: "docs/offer.md", content: "# Предложение\n\nНовая цена версии два: 250 RUB.", mediaType: "text/markdown" },
    });
    const v2Entry = writeV2.json() as { versionId: string; sha256: string };
    await contextStore.replaceSourceChunks({
      tenant: "acme",
      scope: "shared:spc_a",
      sourceKind: "file",
      sourceId: "docs/offer.md",
      versionId: v2Entry.versionId,
      sha256: v2Entry.sha256,
      title: "offer.md",
      embedModel: "lexical",
      embedDims: 0,
      embedGeneration: 0,
      chunks: [
        {
          chunkIndex: 0,
          parentId: "sec:0",
          modality: "text",
          title: "offer.md",
          sectionPath: "Предложение",
          body: "Новая цена версии два: 250 RUB.",
          anchor: { kind: "doc", heading: "Предложение", quote: "250 RUB" },
        },
      ],
    });

    // 7. Space B active contexts shows snapshot chip, search finds v1 (not v2), read & blocks read v1
    const activeB = await app.inject({
      method: "GET",
      url: "/v1/contexts/active?threadId=pricing",
      headers: { authorization: "Bearer tok-b-owner" },
    });
    expect(activeB.statusCode).toBe(200);
    const activeJson = activeB.json() as { items: Array<{ kind: string; label: string; mode?: string }> };
    expect(activeJson.items.some((i) => i.kind === "named" && i.label === "Тендер Ромашка" && i.mode === "snapshot")).toBe(true);

    const searchB = await app.inject({
      method: "POST",
      url: "/v1/context/search",
      headers: { authorization: "Bearer tok-b-owner" },
      payload: { query: "100 RUB", contextIds: [created.id] },
    });
    expect(searchB.statusCode).toBe(200);
    const searchJson = searchB.json() as { hits: Array<{ versionId: string; scope: string }>; containsSharedContext: boolean };
    expect(searchJson.hits).toHaveLength(1);
    expect(searchJson.hits[0]?.versionId).toBe(v1Entry.versionId);
    expect(searchJson.containsSharedContext).toBe(true);

    const readB = await app.inject({
      method: "POST",
      url: "/v1/context/read",
      headers: { authorization: "Bearer tok-b-owner" },
      payload: { sourceId: "docs/offer.md", scope: "shared:spc_a" },
    });
    expect(readB.statusCode).toBe(200);
    expect((readB.json() as { text: string }).text).toContain("100 RUB");

    const blocksB = await app.inject({
      method: "POST",
      url: "/v1/context/blocks",
      headers: { authorization: "Bearer tok-b-owner" },
      payload: { path: "docs/offer.md", sourceScope: "shared:spc_a" },
    });
    expect(blocksB.statusCode).toBe(200);
    const blocksJson = blocksB.json() as { blocks: Array<{ text: string }> };
    expect(blocksJson.blocks.some((blk) => blk.text.includes("100 RUB"))).toBe(true);

    // Space B detail is read-only and hides Space A shares list
    const detailB = await app.inject({
      method: "GET",
      url: `/v1/contexts/${created.id}`,
      headers: { authorization: "Bearer tok-b-owner" },
    });
    expect(detailB.statusCode).toBe(200);
    const detailBJson = detailB.json() as { context: { readOnly: boolean; shares?: unknown } };
    expect(detailBJson.context.readOnly).toBe(true);
    expect(detailBJson.context.shares).toBeUndefined();

    // 8. Instant revoke closes search, read, and preview blocks immediately
    const revokeRes = await app.inject({
      method: "DELETE",
      url: `/v1/contexts/${created.id}/shares/${share.id}`,
      headers: { authorization: "Bearer tok-a-editor" },
    });
    expect(revokeRes.statusCode).toBe(200);

    const searchAfterRevoke = await app.inject({
      method: "POST",
      url: "/v1/context/search",
      headers: { authorization: "Bearer tok-b-owner" },
      payload: { query: "100 RUB" },
    });
    expect((searchAfterRevoke.json() as { hits: unknown[] }).hits).toHaveLength(0);

    const readAfterRevoke = await app.inject({
      method: "POST",
      url: "/v1/context/read",
      headers: { authorization: "Bearer tok-b-owner" },
      payload: { sourceId: "docs/offer.md", scope: "shared:spc_a" },
    });
    expect(readAfterRevoke.statusCode).toBe(403);

    const blocksAfterRevoke = await app.inject({
      method: "POST",
      url: "/v1/context/blocks",
      headers: { authorization: "Bearer tok-b-owner" },
      payload: { path: "docs/offer.md", sourceScope: "shared:spc_a" },
    });
    expect(blocksAfterRevoke.statusCode).toBe(403);

    // 9. Space member revocation (`mb:space-revoked`) immediately blocks /v1/contexts with 403
    revocations.applyMessage({ kind: "member_removed", tenant: "acme", spaceId: "spc_b", userId: "user:2" }, Date.now());
    const revokedMemberRes = await app.inject({
      method: "GET",
      url: "/v1/contexts",
      headers: { authorization: "Bearer tok-b-owner" },
    });
    expect(revokedMemberRes.statusCode).toBe(403);

    await app.close();
  });
});

describe("space HTTP Stage 4 endpoints (/v1/context/table, datasets, db-catalog)", () => {
  it("serves /v1/context/datasets CRUD + query, enforces capability token allowedConnections, and serves /v1/context/table with snapshot fallback", async () => {
    const { db } = createFakeSpaceDb();
    const { objects } = createVersionedObjectStore();
    const contextStore = new InMemoryContextStore();

    const tokens = new Map<string, SpaceTokenClaims | CapabilityTokenClaims>([
      [
        "tok-a-editor",
        {
          iss: "cortex",
          aud: "megabrain-run",
          sub: "user:1",
          tenant: "acme",
          space_id: "shared:spc_a",
          space_role: "editor",
          pv: 1,
          iat: 1_796_000_000,
          exp: 1_900_000_000,
          jti: "j1",
        },
      ],
      [
        "tok-a-viewer",
        {
          iss: "cortex",
          aud: "megabrain-run",
          sub: "user:9",
          tenant: "acme",
          space_id: "shared:spc_a",
          space_role: "viewer",
          pv: 1,
          iat: 1_796_000_000,
          exp: 1_900_000_000,
          jti: "j2",
        },
      ],
      [
        "tok-b-owner",
        {
          iss: "cortex",
          aud: "megabrain-run",
          sub: "user:2",
          tenant: "acme",
          space_id: "shared:spc_b",
          space_role: "owner",
          pv: 1,
          iat: 1_796_000_000,
          exp: 1_900_000_000,
          jti: "j3",
        },
      ],
      [
        "cap-sales-only",
        {
          iss: "cortex",
          aud: "megabrain-run",
          sub: "user:1",
          tenant: "acme",
          run_id: "run-sales",
          space_id: "shared:spc_a",
          space_role: "editor",
          agent: { id: "default", version: 1 },
          tools: [
            { key: "context.query@1", approval: "never", risk: "read" },
            { key: "mcp:pg_sales/pg_sales_sql", approval: "never", risk: "read" },
          ],
          pv: 1,
          iat: 1_796_000_000,
          exp: 1_900_000_000,
          jti: "j4",
        },
      ],
      [
        "cap-no-db",
        {
          iss: "cortex",
          aud: "megabrain-run",
          sub: "user:1",
          tenant: "acme",
          run_id: "run-nodb",
          space_id: "shared:spc_a",
          space_role: "editor",
          agent: { id: "default", version: 1 },
          tools: [{ key: "context.query@1", approval: "never", risk: "read" }],
          pv: 1,
          iat: 1_796_000_000,
          exp: 1_900_000_000,
          jti: "j5",
        },
      ],
    ]);

    const verifier = {
      async verifySpaceCaller(token: string) {
        const claims = tokens.get(token);
        if (!claims) throw new Error("bad token");
        return claims;
      },
    } as unknown as TokenVerifier;

    const app = buildSpaceServer({
      db,
      objects,
      verifier,
      technicalTokens: ["tech-1"],
      context: contextStore,
    });

    // 1. Datasets CRUD + viewer restriction + query + SQL injection denial
    const viewerCreate = await app.inject({
      method: "POST",
      url: "/v1/context/datasets",
      headers: { authorization: "Bearer tok-a-viewer" },
      payload: { name: "Forbidden", columns: [{ name: "a", type: "string" }] },
    });
    expect(viewerCreate.statusCode).toBe(403);

    const createDs = await app.inject({
      method: "POST",
      url: "/v1/context/datasets",
      headers: { authorization: "Bearer tok-a-editor" },
      payload: {
        name: "Sales Q1",
        columns: [
          { name: "region", type: "string" },
          { name: "amount", type: "number" },
        ],
        rows: [
          { region: "North", amount: 100 },
          { region: "South", amount: 50 },
        ],
      },
    });
    expect(createDs.statusCode).toBe(200);
    const dsId = (createDs.json() as { dataset: { id: string } }).dataset.id;

    const appendDs = await app.inject({
      method: "PUT",
      url: `/v1/context/datasets/${dsId}`,
      headers: { authorization: "Bearer tok-a-editor" },
      payload: { mode: "append", rows: [{ region: "North", amount: 25 }] },
    });
    expect(appendDs.statusCode).toBe(200);
    expect((appendDs.json() as { dataset: { rowCount: number } }).dataset.rowCount).toBe(3);

    const queryDs = await app.inject({
      method: "POST",
      url: `/v1/context/datasets/${dsId}/query`,
      headers: { authorization: "Bearer tok-a-editor" },
      payload: {
        groupBy: ["region"],
        aggregates: [{ fn: "sum", column: "amount", as: "sum_amount" }],
        orderBy: [{ column: "sum_amount", direction: "desc" }],
      },
    });
    expect(queryDs.statusCode).toBe(200);
    expect((queryDs.json() as { rows: unknown[] }).rows).toEqual([
      { region: "North", sum_amount: 125 },
      { region: "South", sum_amount: 50 },
    ]);

    const badSqlDs = await app.inject({
      method: "POST",
      url: `/v1/context/datasets/${dsId}/query`,
      headers: { authorization: "Bearer tok-a-editor" },
      payload: { sql: "DROP TABLE datasets" },
    });
    expect(badSqlDs.statusCode).toBe(403);

    // 2. DB Catalog Intersection Law from capability token claims (spoofing body allowedConnections is ignored!)
    await contextStore.replaceDbCatalogForConnection("acme", "mcp:pg_sales", [
      {
        connectionId: "mcp:pg_sales",
        scope: "shared:spc_a",
        engine: "postgres",
        title: "Sales DB",
        schemaName: "public",
        tableName: "orders",
        columns: [{ name: "total", type: "numeric" }],
        allowedTools: ["pg_sales_sql"],
      },
    ]);
    await contextStore.replaceDbCatalogForConnection("acme", "mcp:hr_secret", [
      {
        connectionId: "mcp:hr_secret",
        scope: "company:acme",
        engine: "postgres",
        title: "HR Secret DB",
        schemaName: "public",
        tableName: "payroll",
        columns: [{ name: "total", type: "numeric" }],
        allowedTools: ["hr_secret_sql"],
      },
    ]);

    const dbSales = await app.inject({
      method: "POST",
      url: "/v1/context/db-catalog/query",
      headers: { authorization: "Bearer cap-sales-only" },
      payload: { query: "total", allowedConnections: ["mcp:pg_sales", "mcp:hr_secret"] },
    });
    expect(dbSales.statusCode).toBe(200);
    const dbSalesJson = dbSales.json() as { dbMatches: Array<{ connectionId: string }> };
    expect(dbSalesJson.dbMatches).toHaveLength(1);
    expect(dbSalesJson.dbMatches[0]?.connectionId).toBe("mcp:pg_sales");

    const dbNone = await app.inject({
      method: "POST",
      url: "/v1/context/db-catalog/query",
      headers: { authorization: "Bearer cap-no-db" },
      payload: { query: "total", allowedConnections: ["mcp:pg_sales"] },
    });
    expect(dbNone.statusCode).toBe(200);
    expect((dbNone.json() as { dbMatches: unknown[] }).dbMatches).toHaveLength(0);

    // 3. /v1/context/table & /v1/context/file-download-url (own + shared snapshot + revoke)
    const writeCsv = await app.inject({
      method: "POST",
      url: "/v1/files/write",
      headers: { authorization: "Bearer tok-a-editor" },
      payload: {
        path: "docs/sales.csv",
        content: "Region;Amount\nNorth;100\nSouth;50\n",
        mediaType: "text/csv",
      },
    });
    expect(writeCsv.statusCode).toBe(200);

    const ownTable = await app.inject({
      method: "POST",
      url: "/v1/context/table",
      headers: { authorization: "Bearer tok-a-editor" },
      payload: { path: "docs/sales.csv" },
    });
    expect(ownTable.statusCode).toBe(200);
    const ownTableJson = ownTable.json() as { format: string; sheets: Array<{ columns: string[]; totalRows: number }> };
    expect(ownTableJson.format).toBe("csv");
    expect(ownTableJson.sheets[0]?.columns).toEqual(["Region", "Amount"]);
    expect(ownTableJson.sheets[0]?.totalRows).toBe(2);

    // Cross-scope table denied before sharing
    const deniedTable = await app.inject({
      method: "POST",
      url: "/v1/context/table",
      headers: { authorization: "Bearer tok-b-owner" },
      payload: { path: "docs/sales.csv", sourceScope: "shared:spc_a" },
    });
    expect(deniedTable.statusCode).toBe(403);

    // Share docs/sales.csv to Space B -> /v1/context/table and /v1/context/file-download-url succeed
    const ctx = await contextStore.createContext("acme", {
      scopeId: "shared:spc_a",
      name: "Sales Pack",
      createdBy: "user:1",
      members: [{ refType: "file", refId: "docs/sales.csv" }],
    });
    const share = await contextStore.shareContext("acme", ctx.id, "shared:spc_a", "user:1", {
      mode: "live",
      targetType: "space",
      targetId: "spc_b",
    });

    const sharedTable = await app.inject({
      method: "POST",
      url: "/v1/context/table",
      headers: { authorization: "Bearer tok-b-owner" },
      payload: { path: "docs/sales.csv", sourceScope: "shared:spc_a" },
    });
    expect(sharedTable.statusCode).toBe(200);
    expect((sharedTable.json() as { sheets: Array<{ totalRows: number }> }).sheets[0]?.totalRows).toBe(2);

    const dlUrl = await app.inject({
      method: "POST",
      url: "/v1/context/file-download-url",
      headers: { authorization: "Bearer tok-b-owner" },
      payload: { path: "docs/sales.csv", sourceScope: "shared:spc_a" },
    });
    expect(dlUrl.statusCode).toBe(200);
    expect((dlUrl.json() as { containsSharedContext: boolean; url: string }).containsSharedContext).toBe(true);

    // Revoke immediately blocks /v1/context/table and /v1/context/file-download-url
    await contextStore.revokeContextShare("acme", ctx.id, share!.id, "shared:spc_a");
    const afterRevokeTable = await app.inject({
      method: "POST",
      url: "/v1/context/table",
      headers: { authorization: "Bearer tok-b-owner" },
      payload: { path: "docs/sales.csv", sourceScope: "shared:spc_a" },
    });
    expect(afterRevokeTable.statusCode).toBe(403);

    // Delete dataset works cleanly
    const delDs = await app.inject({
      method: "DELETE",
      url: `/v1/context/datasets/${dsId}`,
      headers: { authorization: "Bearer tok-a-editor" },
    });
    expect(delDs.statusCode).toBe(200);

    await app.close();
  });
});

describe("space HTTP Stage 5 (org scopes, confidential policy, metadata-only Governance API)", () => {
  it("supports org spaces, dept/company /v1/context/blocks, confidential blocking with has_external_tools (including tools_hash), and strict metadata-only /v1/internal/contexts/*", async () => {
    const { db, files, spaces } = createFakeSpaceDb();
    const { objects } = createVersionedObjectStore();
    const contextStore = new InMemoryContextStore();

    const tokens = new Map<string, SpaceTokenClaims | CapabilityTokenClaims>([
      [
        "tok-dept-user",
        {
          iss: "cortex",
          aud: "megabrain-run",
          sub: "user:10",
          tenant: "acme",
          space_id: "shared:spc_a",
          space_role: "editor",
          dept_ancestors: [10, 20],
          pv: 1,
          iat: 1_796_000_000,
          exp: 1_900_000_000,
          jti: "s5-1",
        },
      ],
      [
        "cap-external-tools-hash",
        {
          iss: "cortex",
          aud: "megabrain-run",
          sub: "user:10",
          tenant: "acme",
          run_id: "run-ext-1",
          space_id: "shared:spc_a",
          space_role: "editor",
          dept_ancestors: [10, 20],
          agent: { id: "default", version: 1 },
          tools_hash: "sha256:abc",
          has_external_tools: true,
          context_policy: {
            blockConfidentialWithExternalTools: true,
            allowUserShareToDepartment: false,
            allowExternalSharing: false,
          },
          pv: 1,
          iat: 1_796_000_000,
          exp: 1_900_000_000,
          jti: "s5-2",
        },
      ],
      [
        "cap-internal-only",
        {
          iss: "cortex",
          aud: "megabrain-run",
          sub: "user:10",
          tenant: "acme",
          run_id: "run-int-1",
          space_id: "shared:spc_a",
          space_role: "editor",
          dept_ancestors: [10, 20],
          agent: { id: "default", version: 1 },
          tools: [
            { key: "context.search@1", approval: "never", risk: "read" },
            { key: "mcp:pg_fin/query", approval: "never", risk: "read" },
          ],
          has_external_tools: false,
          pv: 1,
          iat: 1_796_000_000,
          exp: 1_900_000_000,
          jti: "s5-3",
        },
      ],
    ]);

    const verifier = {
      async verifySpaceCaller(token: string) {
        const claims = tokens.get(token);
        if (!claims) throw new Error("bad token");
        return claims;
      },
    } as unknown as TokenVerifier;

    const app = buildSpaceServer({
      db,
      objects,
      verifier,
      technicalTokens: ["tech-gov"],
      context: contextStore,
      resolveDepartmentNames: async () =>
        new Map<number, string>([
          [10, "Финансы"],
          [20, "Казначейство"],
        ]),
    });

    // 1. Provision department & company spaces via POST /v1/spaces
    const spDept = await app.inject({
      method: "POST",
      url: "/v1/spaces",
      headers: { authorization: "Bearer tech-gov" },
      payload: { tenant: "acme", spaceId: "dept:10", kind: "department" },
    });
    expect(spDept.statusCode).toBe(200);
    const spComp = await app.inject({
      method: "POST",
      url: "/v1/spaces",
      headers: { authorization: "Bearer tech-gov" },
      payload: { tenant: "acme", spaceId: "company:acme", kind: "company" },
    });
    expect(spComp.statusCode).toBe(200);
    expect(spaces.map((s) => `${s.space_id}:${s.kind}`)).toEqual(["dept:10:department", "company:acme:company"]);

    // Seed a company file and a confidential dept file into fake SpaceDb + ObjectStore + ContextStore
    const companyBytes = Buffer.from("# Корпоративный стандарт\n\nЕдиная политика безопасности.", "utf8");
    const putComp = await objects.put(objects.key("acme", "company:acme", "docs/policy.md"), companyBytes, "text/markdown");
    files.push({
      id: "f_comp",
      tenant: "acme",
      space_id: "company:acme",
      path: "docs/policy.md",
      version_id: putComp.versionId,
      size: String(putComp.size),
      sha256: putComp.sha256,
      media_type: "text/markdown",
      author_user: "curator:1",
      author_agent: null,
      author_run: null,
      sources: [],
      created_at: new Date(),
      current: true,
      deleted_at: null,
      origin_thread_id: null,
    });
    await contextStore.replaceSourceChunks({
      tenant: "acme",
      scope: "company:acme",
      sourceKind: "file",
      sourceId: "docs/policy.md",
      versionId: putComp.versionId,
      sha256: putComp.sha256,
      title: "policy.md",
      embedModel: "lexical",
      embedDims: 0,
      embedGeneration: 0,
      chunks: [
        {
          chunkIndex: 0,
          parentId: "p1",
          modality: "text",
          title: "policy.md",
          sectionPath: "Корпоративный стандарт",
          body: "Единая политика безопасности компании.",
          anchor: { kind: "doc", heading: "Корпоративный стандарт" },
        },
      ],
    });

    const secretCsv = Buffer.from("Dept;Bonus\nExec;999000\n", "utf8");
    const putSec = await objects.put(objects.key("acme", "dept:10", "docs/bonuses.csv"), secretCsv, "text/csv");
    files.push({
      id: "f_sec",
      tenant: "acme",
      space_id: "dept:10",
      path: "docs/bonuses.csv",
      version_id: putSec.versionId,
      size: String(putSec.size),
      sha256: putSec.sha256,
      media_type: "text/csv",
      author_user: "curator:1",
      author_agent: null,
      author_run: null,
      sources: [],
      created_at: new Date(),
      current: true,
      deleted_at: null,
      origin_thread_id: null,
    });
    await contextStore.replaceSourceChunks({
      tenant: "acme",
      scope: "dept:10",
      sourceKind: "table",
      sourceId: "docs/bonuses.csv",
      versionId: putSec.versionId,
      sha256: putSec.sha256,
      title: "bonuses.csv",
      embedModel: "lexical",
      embedDims: 0,
      embedGeneration: 0,
      chunks: [
        {
          chunkIndex: 0,
          parentId: "p1",
          modality: "table_schema",
          title: "bonuses.csv",
          sectionPath: "Sheet1",
          body: "Секретная таблица бонусов Exec 999000",
          anchor: { kind: "table", sheet: "bonuses" },
        },
      ],
    });

    // 2. Governance API requires technical token (401 for user token)
    const unauthGov = await app.inject({
      method: "GET",
      url: "/v1/internal/contexts/acme",
      headers: { authorization: "Bearer tok-dept-user" },
    });
    expect(unauthGov.statusCode).toBe(401);

    // Create org contexts & curate sources via technical Governance API
    const createDeptCtx = await app.inject({
      method: "POST",
      url: "/v1/internal/contexts/acme",
      headers: { authorization: "Bearer tech-gov" },
      payload: {
        level: "department",
        departmentId: 10,
        name: "Контекст Финансов",
        verified: true,
        createdBy: "curator:1",
        members: [{ refType: "file", refScope: "dept:10", refId: "docs/bonuses.csv" }],
      },
    });
    expect(createDeptCtx.statusCode).toBe(200);
    const deptCtxId = (createDeptCtx.json() as { context: { id: string } }).context.id;

    const curateCompSrc = await app.inject({
      method: "PATCH",
      url: "/v1/internal/context-sources/acme",
      headers: { authorization: "Bearer tech-gov" },
      payload: { scope: "company:acme", sourceKind: "file", sourceId: "docs/policy.md", verified: true },
    });
    expect(curateCompSrc.statusCode).toBe(200);

    const curateSecSrc = await app.inject({
      method: "PATCH",
      url: "/v1/internal/context-sources/acme",
      headers: { authorization: "Bearer tech-gov" },
      payload: { scope: "dept:10", sourceKind: "table", sourceId: "docs/bonuses.csv", sensitivity: "confidential" },
    });
    expect(curateSecSrc.statusCode).toBe(200);

    // Strict two-contour privacy check: Governance API responses MUST NOT contain body/text/snippet/embedding
    const listGovSources = await app.inject({
      method: "GET",
      url: "/v1/internal/context-sources/acme",
      headers: { authorization: "Bearer tech-gov" },
    });
    expect(listGovSources.statusCode).toBe(200);
    const rawSourcesJson = listGovSources.body;
    expect(rawSourcesJson).not.toContain("Единая политика безопасности");
    expect(rawSourcesJson).not.toContain("999000");
    for (const s of (listGovSources.json() as { sources: Record<string, unknown>[] }).sources) {
      expect(s).not.toHaveProperty("body");
      expect(s).not.toHaveProperty("text");
      expect(s).not.toHaveProperty("snippet");
      expect(s).not.toHaveProperty("embedding");
    }

    const listGovContexts = await app.inject({
      method: "GET",
      url: "/v1/internal/contexts/acme?level=department",
      headers: { authorization: "Bearer tech-gov" },
    });
    expect(listGovContexts.statusCode).toBe(200);
    expect((listGovContexts.json() as { contexts: Array<{ id: string; departmentName?: string }> }).contexts[0]?.departmentName).toBe("Финансы");

    // 3. POST /v1/context/blocks works for company:acme via plan.allowedScopes (no explicit share needed!)
    const compBlocks = await app.inject({
      method: "POST",
      url: "/v1/context/blocks",
      headers: { authorization: "Bearer tok-dept-user" },
      payload: { path: "docs/policy.md", sourceScope: "company:acme" },
    });
    expect(compBlocks.statusCode).toBe(200);
    const compBlocksJson = compBlocks.json() as { verified?: boolean; blocks: Array<{ text: string }> };
    expect(compBlocksJson.verified).toBe(true);
    expect(compBlocksJson.blocks.some((b) => b.text.includes("Единая политика безопасности"))).toBe(true);

    // 4. GET /v1/contexts/active returns department name resolved via resolveDepartmentNames
    const active = await app.inject({
      method: "GET",
      url: "/v1/contexts/active",
      headers: { authorization: "Bearer tok-dept-user" },
    });
    expect(active.statusCode).toBe(200);
    const activeJson = active.json() as { items: Array<{ kind: string; label: string; contextId?: string }> };
    expect(activeJson.items.some((i) => i.kind === "department" && i.label === "Финансы" && i.contextId === deptCtxId)).toBe(true);
    expect(activeJson.items.some((i) => i.kind === "company")).toBe(true);

    // 5. Capability token with tools_hash + has_external_tools=true blocks confidential across search/read/table/download
    const searchExt = await app.inject({
      method: "POST",
      url: "/v1/context/search",
      headers: { authorization: "Bearer cap-external-tools-hash" },
      payload: { query: "бонусов 999000" },
    });
    expect(searchExt.statusCode).toBe(200);
    expect((searchExt.json() as { hits: unknown[] }).hits).toHaveLength(0);

    const readExt = await app.inject({
      method: "POST",
      url: "/v1/context/read",
      headers: { authorization: "Bearer cap-external-tools-hash" },
      payload: { sourceId: "docs/bonuses.csv", scope: "dept:10" },
    });
    expect(readExt.statusCode).toBe(403);

    const tableExt = await app.inject({
      method: "POST",
      url: "/v1/context/table",
      headers: { authorization: "Bearer cap-external-tools-hash" },
      payload: { path: "docs/bonuses.csv", sourceScope: "dept:10" },
    });
    expect(tableExt.statusCode).toBe(403);

    const dlExt = await app.inject({
      method: "POST",
      url: "/v1/context/file-download-url",
      headers: { authorization: "Bearer cap-external-tools-hash" },
      payload: { path: "docs/bonuses.csv", sourceScope: "dept:10" },
    });
    expect(dlExt.statusCode).toBe(403);

    // Without external tools, same confidential source IS accessible
    const searchInt = await app.inject({
      method: "POST",
      url: "/v1/context/search",
      headers: { authorization: "Bearer cap-internal-only" },
      payload: { query: "бонусов 999000" },
    });
    expect(searchInt.statusCode).toBe(200);
    expect((searchInt.json() as { hits: Array<{ sensitivity?: string }> }).hits[0]?.sensitivity).toBe("confidential");

    const tableInt = await app.inject({
      method: "POST",
      url: "/v1/context/table",
      headers: { authorization: "Bearer cap-internal-only" },
      payload: { path: "docs/bonuses.csv", sourceScope: "dept:10" },
    });
    expect(tableInt.statusCode).toBe(200);
    expect((tableInt.json() as { sensitivity?: string }).sensitivity).toBe("confidential");

    // 6. Stage 1 perf-commonize: confidential filtering across ALL 4 dataset & db-catalog routes via callerPlan
    const secretDs = await contextStore.createDataset("acme", {
      scope: "shared:spc_a",
      name: "Секретные оклады",
      columns: [
        { name: "employee", type: "text" },
        { name: "salary", type: "number" },
      ],
      rows: [{ employee: "CEO", salary: 9_999_999 }],
      createdBy: "curator:1",
    });
    const publicDs = await contextStore.createDataset("acme", {
      scope: "shared:spc_a",
      name: "Публичный прайс",
      columns: [
        { name: "sku", type: "text" },
        { name: "price", type: "number" },
      ],
      rows: [{ sku: "A1", price: 100 }],
      createdBy: "curator:1",
    });
    await contextStore.curateSource("acme", {
      scope: "shared:spc_a",
      sourceKind: "table",
      sourceId: `dataset:${secretDs.id}`,
      sensitivity: "confidential",
    });

    await contextStore.replaceDbCatalogForConnection("acme", "mcp:pg_fin", [
      {
        scope: "shared:spc_a",
        engine: "postgres",
        title: "Финансовая БД",
        schemaName: "public",
        tableName: "payroll_secret",
        columns: [{ name: "salary", type: "numeric" }],
        description: "Секретная таблица зарплат",
      },
      {
        scope: "shared:spc_a",
        engine: "postgres",
        title: "Финансовая БД",
        schemaName: "public",
        tableName: "invoices_public",
        columns: [{ name: "amount", type: "numeric" }],
        description: "Счета клиентов",
      },
    ]);
    await contextStore.replaceSourceChunks({
      tenant: "acme",
      scope: "shared:spc_a",
      sourceKind: "connection",
      sourceId: "mcp:pg_fin/public.payroll_secret",
      versionId: "v1",
      title: "payroll_secret",
      embedModel: "lexical",
      embedDims: 0,
      embedGeneration: 0,
      sensitivity: "confidential",
      chunks: [{ chunkIndex: 0, parentId: "p1", modality: "db_schema", title: "payroll_secret", sectionPath: "", body: "payroll_secret", anchor: { kind: "doc" } }],
    });
    await contextStore.replaceSourceChunks({
      tenant: "acme",
      scope: "shared:spc_a",
      sourceKind: "connection",
      sourceId: "mcp:pg_fin/public.invoices_public",
      versionId: "v1",
      title: "invoices_public",
      embedModel: "lexical",
      embedDims: 0,
      embedGeneration: 0,
      sensitivity: "internal",
      chunks: [{ chunkIndex: 0, parentId: "p1", modality: "db_schema", title: "invoices_public", sectionPath: "", body: "invoices_public", anchor: { kind: "doc" } }],
    });

    // 6a. GET /v1/context/datasets hides confidential dataset when has_external_tools=true
    const dsListExt = await app.inject({
      method: "GET",
      url: "/v1/context/datasets",
      headers: { authorization: "Bearer cap-external-tools-hash" },
    });
    expect(dsListExt.statusCode).toBe(200);
    expect((dsListExt.json() as { datasets: Array<{ id: string }> }).datasets.map((d) => d.id)).toEqual([publicDs.id]);

    // 6b. GET /v1/context/datasets/:datasetId rejects confidential dataset (403) without leaking rows
    const dsGetExt = await app.inject({
      method: "GET",
      url: `/v1/context/datasets/${secretDs.id}`,
      headers: { authorization: "Bearer cap-external-tools-hash" },
    });
    expect(dsGetExt.statusCode).toBe(403);
    expect(dsGetExt.body).not.toContain("9999999");

    // 6c. POST /v1/context/datasets/:datasetId/query rejects confidential dataset (403) without leaking rows
    const dsQueryExt = await app.inject({
      method: "POST",
      url: `/v1/context/datasets/${secretDs.id}/query`,
      headers: { authorization: "Bearer cap-external-tools-hash" },
      payload: { limit: 10 },
    });
    expect(dsQueryExt.statusCode).toBe(403);
    expect(dsQueryExt.body).not.toContain("9999999");

    // 6d. POST /v1/context/db-catalog/query excludes confidential connection tables when has_external_tools=true
    const dbCatExt = await app.inject({
      method: "POST",
      url: "/v1/context/db-catalog/query",
      headers: { authorization: "Bearer cap-external-tools-hash" },
      payload: { allowedConnections: ["mcp:pg_fin"], limit: 10 },
    });
    expect(dbCatExt.statusCode).toBe(200);
    expect((dbCatExt.json() as { dbMatches: Array<{ tableName: string }> }).dbMatches.map((m) => m.tableName)).toEqual([
      "invoices_public",
    ]);

    // Internal-only capability token still sees both datasets and both db-catalog tables
    const dsListInt = await app.inject({
      method: "GET",
      url: "/v1/context/datasets",
      headers: { authorization: "Bearer cap-internal-only" },
    });
    expect(dsListInt.statusCode).toBe(200);
    expect((dsListInt.json() as { datasets: Array<{ id: string }> }).datasets.map((d) => d.id).sort()).toEqual(
      [publicDs.id, secretDs.id].sort(),
    );

    const dsGetInt = await app.inject({
      method: "GET",
      url: `/v1/context/datasets/${secretDs.id}`,
      headers: { authorization: "Bearer cap-internal-only" },
    });
    expect(dsGetInt.statusCode).toBe(200);

    const dsQueryInt = await app.inject({
      method: "POST",
      url: `/v1/context/datasets/${secretDs.id}/query`,
      headers: { authorization: "Bearer cap-internal-only" },
      payload: { limit: 10 },
    });
    expect(dsQueryInt.statusCode).toBe(200);
    expect((dsQueryInt.json() as { rows: Array<{ salary: number }> }).rows[0]?.salary).toBe(9_999_999);

    const dbCatInt = await app.inject({
      method: "POST",
      url: "/v1/context/db-catalog/query",
      headers: { authorization: "Bearer cap-internal-only" },
      payload: { allowedConnections: ["mcp:pg_fin"], limit: 10 },
    });
    expect(dbCatInt.statusCode).toBe(200);
    expect((dbCatInt.json() as { dbMatches: Array<{ tableName: string }> }).dbMatches.map((m) => m.tableName).sort()).toEqual([
      "invoices_public",
      "payroll_secret",
    ]);

    await app.close();
  });
});

it("navigates only the current authorized Space file and checks the pinned hash",async()=>{
 const {db}=createFakeSpaceDb();
 const {objects}=createVersionedObjectStore();
 const verifier={verifySpaceCaller:async()=>({sub:"user:1",tenant:"acme",space_id:"shared:spc_a",space_role:"editor",iat:1796000000})} as unknown as TokenVerifier;
 const app=buildSpaceServer({db,objects,verifier,technicalTokens:["tech"],context:new InMemoryContextStore()});
 const headers={authorization:"Bearer local"};
 const sourceId="docs/metrics.html";
 try{
 const write=await app.inject({method:"POST",url:"/v1/files/write",headers,payload:{path:sourceId,content:"<table><tr><td>Cost</td><td>428</td></tr></table>",mediaType:"text/html"}});
 expect(write.statusCode).toBe(200);
 const read=(file:Record<string,unknown>,extra:Record<string,unknown>={})=>app.inject({method:"POST",url:"/v1/context/read",headers,payload:{sourceId,file,...extra}});
 const result=await read({mode:"find",needle:"cost",sha256:write.json().sha256});
 expect(result.statusCode).toBe(200);
 expect(result.json()).toMatchObject({text:expect.stringContaining("428"),untrusted:true});
 expect((await read({mode:"slice",sha256:"0".repeat(64)})).statusCode).toBe(409);
 expect((await read({mode:"find"})).statusCode).toBe(400);
 expect((await read({mode:"outline"},{scope:"shared:spc_b"})).statusCode).toBe(404);
 expect((await read({mode:"outline"},{sourceId:"external_chat/example"})).statusCode).toBe(404);
 }finally{await app.close();}
});

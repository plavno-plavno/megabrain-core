import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { PDFDocument, StandardFonts } from "pdf-lib";
import type { CapabilityTokenClaims, SpaceTokenClaims } from "@megabrain/contracts";
import type { TokenVerifier } from "@megabrain/auth";
import { MemorySpaceRevocations } from "@megabrain/stream";
import { InMemoryContextStore } from "./context-store.js";
import { buildSpaceServer, type ContextIndexingNotification } from "./server.js";
import type { ObjectStore, SpaceDb } from "./store.js";

function unitVec(dims: number, idx: number): number[] {
  const v = new Array<number>(dims).fill(0);
  v[idx % dims] = 1;
  return v;
}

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
  const outbox: Array<{ tenant: string; scope: string; event: string; payload: unknown }> = [];
  let seq = 1;

  const db = {
    async as<T>(tenant: string, spaceId: string, fn: (q: { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[]; rowCount: number }> }) => Promise<T>): Promise<T> {
      const scope = spaceId.startsWith("personal:") || spaceId.startsWith("shared:") ? spaceId : `personal:${spaceId}`;
      const q = {
        async query(sql: string, params: unknown[] = []) {
          const s = sql.trim();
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
          if (s.startsWith("INSERT INTO space_outbox")) {
            outbox.push({
              tenant: params[0] as string,
              scope: params[1] as string,
              event: params[2] as string,
              payload: JSON.parse(params[3] as string),
            });
            return { rows: [], rowCount: 1 };
          }
          if (s.startsWith("SELECT * FROM files WHERE path = $1 AND current AND deleted_at IS NULL")) {
            const p = params[0] as string;
            const found = files.find((f) => f.tenant === tenant && f.space_id === scope && f.path === p && f.current && !f.deleted_at);
            return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
          }
          if (s.startsWith("SELECT * FROM files WHERE current AND deleted_at IS NULL")) {
            const cur = files.filter((f) => f.tenant === tenant && f.space_id === scope && f.current && !f.deleted_at && !f.path.startsWith(".derived/"));
            return { rows: cur, rowCount: cur.length };
          }
          if (s.startsWith("UPDATE files SET deleted_at = now() WHERE path = $1")) {
            const p = params[0] as string;
            const matched = files.filter((f) => f.tenant === tenant && f.space_id === scope && f.path === p && f.current && !f.deleted_at);
            for (const f of matched) f.deleted_at = new Date();
            return { rows: matched.map((f) => ({ id: f.id, media_type: f.media_type })), rowCount: matched.length };
          }
          return { rows: [], rowCount: 0 };
        },
      };
      return fn(q);
    },
    async close() {},
  } as unknown as SpaceDb;

  return { db, files, outbox };
}

function createFakeObjectStore() {
  const store = new Map<string, { bytes: Buffer; mediaType: string; versionId: string }>();
  let ver = 1;
  const objects = {
    key(tenant: string, spaceId: string, path: string): string {
      return `space/${tenant}/${spaceId}/${path}`;
    },
    async put(key: string, body: Buffer | Uint8Array, mediaType: string) {
      const buf = Buffer.from(body);
      const versionId = `v${ver++}`;
      store.set(key, { bytes: buf, mediaType, versionId });
      return {
        versionId,
        size: buf.byteLength,
        sha256: createHash("sha256").update(buf).digest("hex"),
      };
    },
    async head(key: string) {
      const hit = store.get(key);
      if (!hit) return undefined;
      return { versionId: hit.versionId, size: hit.bytes.byteLength, mediaType: hit.mediaType };
    },
    async get(key: string) {
      const hit = store.get(key);
      if (!hit) throw new Error(`missing object ${key}`);
      return new Uint8Array(hit.bytes);
    },
    async remove(key: string) {
      store.delete(key);
    },
  } as unknown as ObjectStore;
  return { objects, store };
}

function makeFakeVerifier(tokens: Record<string, CapabilityTokenClaims | SpaceTokenClaims>): TokenVerifier {
  return {
    async verifySpaceCaller(raw: string) {
      const hit = tokens[raw];
      if (!hit) throw new Error("invalid token");
      return hit;
    },
  } as unknown as TokenVerifier;
}

async function makePdf(pages: readonly string[]): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const text of pages) {
    const page = doc.addPage([400, 400]);
    page.drawText(text, { x: 40, y: 340, size: 12, font });
  }
  return Buffer.from(await doc.save());
}

describe("space server: outbox, fast-path delete, and /v1/context/* retrieval", () => {
  it("writes transactional space_outbox with originThreadId and deletes indexed chunks immediately on DELETE /v1/files", async () => {
    const { db, outbox } = createFakeSpaceDb();
    const { objects } = createFakeObjectStore();
    const context = new InMemoryContextStore();
    const notifications: ContextIndexingNotification[] = [];
    const nowSec = Math.floor(Date.now() / 1000);

    const tokenClaims: SpaceTokenClaims = {
      iss: "cortex",
      aud: "megabrain-space",
      sub: "user:42",
      tenant: "acme",
      space_id: "shared:spc_1",
      space_role: "owner",
      iat: nowSec,
      exp: nowSec + 3600,
      jti: "jti-1",
    };

    const app = buildSpaceServer({
      db,
      objects,
      verifier: makeFakeVerifier({ tok_owner: tokenClaims }),
      technicalTokens: ["tech"],
      context,
      onContextIndexing: (ev) => {
        notifications.push(ev);
      },
    });

    // Write file into Space thread "pricing"
    const writeRes = await app.inject({
      method: "POST",
      url: "/v1/files/write",
      headers: { authorization: "Bearer tok_owner" },
      payload: {
        path: "inbox/romashka.md",
        content: "# Договор 2026-481\nСкидка 7% при предоплате.",
        encoding: "utf8",
        mediaType: "text/markdown",
        originThreadId: "pricing",
      },
    });
    expect(writeRes.statusCode).toBe(200);
    expect(writeRes.json()).toMatchObject({ path: "inbox/romashka.md", originThreadId: "pricing" });
    expect(outbox).toHaveLength(1);
    expect(outbox[0]).toMatchObject({
      tenant: "acme",
      scope: "shared:spc_1",
      event: "file.upserted",
      payload: { sourceId: "inbox/romashka.md", originThreadId: "pricing" },
    });
    expect(notifications[0]).toMatchObject({ path: "inbox/romashka.md", status: "queued" });

    // Simulate indexing completed in ContextStore
    await context.replaceSourceChunks({
      tenant: "acme",
      scope: "shared:spc_1",
      originThreadId: "pricing",
      sourceKind: "file",
      sourceId: "inbox/romashka.md",
      versionId: "v1",
      title: "romashka.md",
      embedModel: "bge-m3",
      embedDims: 64,
      embedGeneration: 1,
      chunks: [
        {
          chunkIndex: 0,
          parentId: "sec:0",
          modality: "text",
          title: "romashka.md",
          sectionPath: "Договор 2026-481",
          body: "Скидка 7% при предоплате.",
          anchor: { kind: "doc", heading: "Договор 2026-481" },
          embedding: unitVec(64, 1),
        },
      ],
    });

    // DELETE /v1/files must write file.deleted outbox AND perform fast-path delete from ContextStore
    const delRes = await app.inject({
      method: "DELETE",
      url: "/v1/files?path=inbox%2Fromashka.md",
      headers: { authorization: "Bearer tok_owner" },
    });
    expect(delRes.statusCode).toBe(200);
    expect(outbox).toHaveLength(2);
    expect(outbox[1]).toMatchObject({ event: "file.deleted", payload: { sourceId: "inbox/romashka.md" } });

    const searchAfterDel = await app.inject({
      method: "POST",
      url: "/v1/context/search",
      headers: { authorization: "Bearer tok_owner" },
      payload: { query: "2026-481" },
    });
    expect(searchAfterDel.statusCode).toBe(200);
    expect(searchAfterDel.json().hits).toHaveLength(0);
    await app.close();
  });

  it("isolates personal:* from shared Spaces, enforces immediate 403 after revocation, and serves PDF blocks", async () => {
    const { db } = createFakeSpaceDb();
    const { objects } = createFakeObjectStore();
    const context = new InMemoryContextStore();
    const revocations = new MemorySpaceRevocations();
    const issuedSec = Math.floor(Date.now() / 1000) - 5;

    const sharedToken: SpaceTokenClaims = {
      iss: "cortex",
      aud: "megabrain-space",
      sub: "user:42",
      tenant: "acme",
      space_id: "shared:spc_1",
      space_role: "editor",
      dept_ancestors: [10],
      iat: issuedSec,
      exp: issuedSec + 3600,
      jti: "jti-shared",
    };

    const app = buildSpaceServer({
      db,
      objects,
      verifier: makeFakeVerifier({ tok_shared: sharedToken }),
      technicalTokens: ["tech"],
      context,
      embedQuery: async () => ({ embedding: unitVec(64, 2), generation: 1, dims: 64 }),
      isSpaceAccessRevoked: (check) => revocations.isRevoked(check),
    });

    // Seed personal secret, Space thread file, and Company file
    await context.replaceSourceChunks({
      tenant: "acme",
      scope: "personal:user:42",
      sourceKind: "file",
      sourceId: "docs/salary-notes.md",
      versionId: "v1",
      title: "salary-notes.md",
      embedModel: "bge-m3",
      embedDims: 64,
      embedGeneration: 1,
      chunks: [
        {
          chunkIndex: 0,
          parentId: "p0",
          modality: "text",
          title: "salary-notes.md",
          sectionPath: "Личное",
          body: "Секретные условия отсрочки платежа salary-notes",
          anchor: { kind: "doc" },
          embedding: unitVec(64, 2),
        },
      ],
    });
    await context.replaceSourceChunks({
      tenant: "acme",
      scope: "shared:spc_1",
      originThreadId: "pricing",
      sourceKind: "file",
      sourceId: "inbox/contract.pdf",
      versionId: "v1",
      title: "contract.pdf",
      embedModel: "bge-m3",
      embedDims: 64,
      embedGeneration: 1,
      chunks: [
        {
          chunkIndex: 0,
          parentId: "page:2",
          modality: "text",
          title: "contract.pdf",
          sectionPath: "Стр. 2",
          body: "Условия отсрочки платежа 30 дней по договору № 2026-481",
          anchor: { kind: "pdf", page: 2, quote: "отсрочки платежа 30 дней" },
          embedding: unitVec(64, 2),
        },
      ],
    });
    await context.replaceSourceChunks({
      tenant: "acme",
      scope: "company:acme",
      sourceKind: "file",
      sourceId: "docs/company-policy.md",
      versionId: "v1",
      title: "company-policy.md",
      embedModel: "bge-m3",
      embedDims: 64,
      embedGeneration: 1,
      chunks: [
        {
          chunkIndex: 0,
          parentId: "s0",
          modality: "text",
          title: "company-policy.md",
          sectionPath: "Политика",
          body: "Общие условия отсрочки платежа компании",
          anchor: { kind: "doc" },
          embedding: unitVec(64, 2),
        },
      ],
    });

    // Search in shared:spc_1 thread "pricing" -> personal:user:42 MUST NEVER leak, origin_thread_id ranks #1
    const searchRes = await app.inject({
      method: "POST",
      url: "/v1/context/search",
      headers: { authorization: "Bearer tok_shared" },
      payload: { query: "отсрочки платежа", threadId: "pricing", limit: 5 },
    });
    expect(searchRes.statusCode).toBe(200);
    const searchBody = searchRes.json();
    expect(searchBody.containsSharedContext).toBe(true);
    expect(searchBody.hits.map((h: { sourceId: string }) => h.sourceId)).toEqual(["inbox/contract.pdf", "docs/company-policy.md"]);
    expect(searchBody.hits.some((h: { scope: string }) => h.scope.startsWith("personal:"))).toBe(false);

    // /v1/context/read rejects explicit personal scope with 403
    const forbiddenRead = await app.inject({
      method: "POST",
      url: "/v1/context/read",
      headers: { authorization: "Bearer tok_shared" },
      payload: { sourceId: "docs/salary-notes.md", scope: "personal:user:42" },
    });
    expect(forbiddenRead.statusCode).toBe(403);

    // Upload a 2-page PDF and verify /v1/context/blocks returns per-page blocks
    const pdfBytes = await makePdf(["Page One Summary", "Page Two Deferred Payment 30 Days"]);
    const pdfWrite = await app.inject({
      method: "POST",
      url: "/v1/files/write",
      headers: { authorization: "Bearer tok_shared" },
      payload: {
        path: "docs/sample.pdf",
        content: pdfBytes.toString("base64"),
        encoding: "base64",
        mediaType: "application/pdf",
      },
    });
    expect(pdfWrite.statusCode).toBe(200);

    const blocksRes = await app.inject({
      method: "POST",
      url: "/v1/context/blocks",
      headers: { authorization: "Bearer tok_shared" },
      payload: { path: "docs/sample.pdf" },
    });
    expect(blocksRes.statusCode).toBe(200);
    expect(blocksRes.json().totalPages).toBe(2);
    expect(blocksRes.json().blocks).toHaveLength(2);
    expect(blocksRes.json().blocks[1].anchor).toMatchObject({ kind: "pdf", page: 2 });

    // Revoke membership (space.member_removed -> mb:space-revoked) -> immediate 403 on search/read/blocks!
    revocations.applyMessage({ kind: "member_removed", tenant: "acme", spaceId: "spc_1", userId: "user:42" }, Date.now());
    for (const [url, payload] of [
      ["/v1/context/search", { query: "отсрочки" }],
      ["/v1/context/read", { sourceId: "inbox/contract.pdf" }],
      ["/v1/context/blocks", { path: "docs/sample.pdf" }],
    ] as const) {
      const revoked = await app.inject({
        method: "POST",
        url,
        headers: { authorization: "Bearer tok_shared" },
        payload,
      });
      expect(revoked.statusCode).toBe(403);
    }

    await app.close();
  });

  it("emits sourceKind=image for raster uploads/deletes and reads cached .derived blocks for images", async () => {
    const fakeDb = createFakeSpaceDb();
    const fakeObj = createFakeObjectStore();
    const contextStore = new InMemoryContextStore();
    const verifier = makeFakeVerifier({
      tok_img: {
        iss: "megabrain-cortex",
        aud: "megabrain-space",
        sub: "user:42",
        tenant: "acme",
        space_id: "shared:spc_1",
        space_role: "editor",
        jti: "jti-img",
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 300,
      },
    });

    const app = buildSpaceServer({
      db: fakeDb.db,
      objects: fakeObj.objects,
      verifier,
      technicalTokens: ["tech-1"],
      context: contextStore,
    });

    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const writeRes = await app.inject({
      method: "POST",
      url: "/v1/files/write",
      headers: { authorization: "Bearer tok_img" },
      payload: {
        path: "inbox/addendum-scan.png",
        content: pngHeader.toString("base64"),
        encoding: "base64",
        mediaType: "image/png",
        originThreadId: "pricing",
      },
    });
    expect(writeRes.statusCode).toBe(200);
    expect(fakeDb.outbox.at(-1)?.payload).toMatchObject({
      event: "file.upserted",
      sourceKind: "image",
      sourceId: "inbox/addendum-scan.png",
      originThreadId: "pricing",
    });

    // Simulate cached VLM `.derived/inbox/addendum-scan.png.blocks.json`
    const sha256 = createHash("sha256").update(pngHeader).digest("hex");
    await fakeObj.objects.put(
      fakeObj.objects.key("acme", "shared:spc_1", ".derived/inbox/addendum-scan.png.blocks.json"),
      Buffer.from(
        JSON.stringify({
          version: 1,
          path: "inbox/addendum-scan.png",
          mediaType: "image/png",
          sha256,
          blocks: [
            {
              blockIndex: 0,
              parentId: "img:r0",
              sectionPath: "Пункт 2",
              text: "Скидка 7% при предоплате",
              modality: "ocr",
              anchor: { kind: "image", bbox: [0.1, 0.25, 0.85, 0.45], quote: "Скидка 7%" },
            },
          ],
        }),
        "utf8",
      ),
      "application/json",
    );

    const blocksRes = await app.inject({
      method: "POST",
      url: "/v1/context/blocks",
      headers: { authorization: "Bearer tok_img" },
      payload: { path: "inbox/addendum-scan.png" },
    });
    expect(blocksRes.statusCode).toBe(200);
    expect(blocksRes.json().blocks[0]).toMatchObject({
      modality: "ocr",
      anchor: { kind: "image", bbox: [0.1, 0.25, 0.85, 0.45] },
    });

    const readFallback = await app.inject({
      method: "POST",
      url: "/v1/context/read",
      headers: { authorization: "Bearer tok_img" },
      payload: { sourceId: "inbox/addendum-scan.png" },
    });
    expect(readFallback.statusCode).toBe(200);
    expect(readFallback.json().text).toContain("Скидка 7%");

    // Seed an indexed image chunk then DELETE -> fast-path deletes image chunks & emits sourceKind=image
    await contextStore.replaceSourceChunks({
      tenant: "acme",
      scope: "shared:spc_1",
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
          parentId: "img:r0",
          modality: "ocr",
          title: "addendum-scan.png",
          sectionPath: "Пункт 2",
          body: "Скидка 7%",
          anchor: { kind: "image", bbox: [0.1, 0.25, 0.85, 0.45] },
        },
      ],
    });
    const delRes = await app.inject({
      method: "DELETE",
      url: "/v1/files?path=inbox/addendum-scan.png",
      headers: { authorization: "Bearer tok_img" },
    });
    expect(delRes.statusCode).toBe(200);
    expect(fakeDb.outbox.at(-1)?.payload).toMatchObject({
      event: "file.deleted",
      sourceKind: "image",
      sourceId: "inbox/addendum-scan.png",
    });
    const afterDel = await contextStore.getSourceStatus("acme", "shared:spc_1", "image", "inbox/addendum-scan.png");
    expect(afterDel?.status).toBe("deleted");

    await app.close();
  });
});

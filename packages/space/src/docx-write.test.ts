import { createHash, randomUUID } from "node:crypto";
import { Document, Packer, Paragraph, TextRun } from "docx";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { DOCX_MEDIA_TYPE, MAX_BINARY_PAYLOAD_BYTES } from "@megabrain/contracts";
import type { TokenVerifier } from "@megabrain/auth";
import type { WorkspaceSearchStore } from "@megabrain/stream";
import { buildSpaceServer } from "./server.js";
import type { ObjectStore, SpaceDb } from "./store.js";

async function makeDocx(text: string): Promise<Buffer> {
  const doc = new Document({
    sections: [{ children: [new Paragraph({ children: [new TextRun(text)] })] }],
  });
  return Packer.toBuffer(doc);
}

interface StoredFileRow {
  id: string;
  tenant: string;
  space_id: string;
  owner: string;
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
}

class InMemorySpaceHarness {
  readonly files: StoredFileRow[] = [];
  readonly artifacts: Array<{ id: string; file_id: string; title: string; created_at: Date }> = [];
  readonly objectsMap = new Map<string, { bytes: Buffer; versionId: string; mediaType: string }>();
  readonly putCalls: string[] = [];
  readonly searchUpserts: Array<Record<string, unknown>> = [];
  quotaBytes = 20 * 1024 * 1024;
  quotaFiles = 1000;
  private versionSeq = 0;

  readonly db: SpaceDb = {
    pool: {} as pg.Pool,
    as: async <T>(tenant: string, spaceId: string, fn: (q: pg.PoolClient) => Promise<T>): Promise<T> => {
      const q = {
        query: async (sql: string, params: unknown[] = []) => {
          const s = sql.replace(/\s+/g, " ").trim();
          if (s.startsWith("SELECT * FROM files WHERE path = $1 AND current AND deleted_at IS NULL")) {
            const row = this.files.find((f) => f.tenant === tenant && f.space_id === spaceId && f.path === params[0] && f.current && !f.deleted_at);
            return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
          }
          if (s.startsWith("SELECT quota_bytes, quota_files FROM spaces")) {
            return { rows: [{ quota_bytes: String(this.quotaBytes), quota_files: this.quotaFiles }], rowCount: 1 };
          }
          if (s.startsWith("SELECT coalesce(sum(size), 0) AS bytes, count(*) AS files FROM files")) {
            const active = this.files.filter((f) => f.tenant === tenant && f.space_id === spaceId && f.current && !f.deleted_at);
            const bytes = active.reduce((acc, f) => acc + Number(f.size), 0);
            return { rows: [{ bytes: String(bytes), files: String(active.length) }], rowCount: 1 };
          }
          if (s.startsWith("UPDATE files SET current = false WHERE path = $1 AND current")) {
            let count = 0;
            for (const f of this.files) {
              if (f.tenant === tenant && f.space_id === spaceId && f.path === params[0] && f.current) {
                f.current = false;
                count += 1;
              }
            }
            return { rows: [], rowCount: count };
          }
          if (s.startsWith("UPDATE files SET deleted_at = now() WHERE path = $1 AND current AND deleted_at IS NULL")) {
            let count = 0;
            for (const f of this.files) {
              if (f.tenant === tenant && f.space_id === spaceId && f.path === params[0] && f.current && !f.deleted_at) {
                f.deleted_at = new Date();
                count += 1;
              }
            }
            return { rows: [], rowCount: count };
          }
          if (s.startsWith("INSERT INTO files")) {
            const row: StoredFileRow = {
              id: randomUUID(),
              tenant: params[0] as string,
              space_id: params[1] as string,
              owner: params[2] as string,
              path: params[3] as string,
              version_id: params[4] as string,
              size: String(params[5]),
              sha256: params[6] as string,
              media_type: params[7] as string,
              author_user: params[8] as string,
              author_agent: (params[9] as string | null) ?? null,
              author_run: (params[10] as string | null) ?? null,
              sources: JSON.parse(params[11] as string) as string[],
              created_at: new Date(),
              current: true,
              deleted_at: null,
            };
            this.files.push(row);
            return { rows: [row], rowCount: 1 };
          }
          if (s.startsWith("INSERT INTO artifacts")) {
            const a = {
              id: randomUUID(),
              file_id: params[3] as string,
              title: params[5] as string,
              created_at: new Date(),
              pinned: false,
              pinned_by: null,
              pinned_at: null,
              thread_id: (params[6] as string | null) ?? null,
              tags: JSON.parse(params[7] as string) as string[],
            };
            this.artifacts.push({ id: a.id, file_id: a.file_id, title: a.title, created_at: a.created_at });
            return { rows: [a], rowCount: 1 };
          }
          if (s.startsWith("SELECT title FROM artifacts WHERE file_id = $1")) {
            const found = this.artifacts.find((a) => a.file_id === params[0]);
            return { rows: found ? [{ title: found.title }] : [], rowCount: found ? 1 : 0 };
          }
          return { rows: [], rowCount: 0 };
        },
      } as unknown as pg.PoolClient;
      return fn(q);
    },
    close: async () => undefined,
  } as unknown as SpaceDb;

  readonly objects: ObjectStore = {
    key: (tenant: string, spaceId: string, path: string) => `space/${tenant}/${spaceId}/${path}`,
    put: async (key: string, body: string | Uint8Array, mediaType: string) => {
      this.putCalls.push(key);
      const bytes = typeof body === "string" ? Buffer.from(body, "utf8") : Buffer.from(body);
      this.versionSeq += 1;
      const versionId = `v${this.versionSeq}`;
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      this.objectsMap.set(key, { bytes, versionId, mediaType });
      return { versionId, size: bytes.byteLength, sha256 };
    },
    get: async (key: string) => {
      const obj = this.objectsMap.get(key);
      if (!obj) throw new Error(`missing object ${key}`);
      return new Uint8Array(obj.bytes);
    },
    remove: async (key: string) => {
      this.objectsMap.delete(key);
    },
    head: async () => undefined,
    uploadUrl: async () => "https://s3.local/upload",
    downloadUrl: async () => "https://s3.local/download",
  } as unknown as ObjectStore;

  readonly search = {
    upsert: async (doc: Record<string, unknown>) => {
      this.searchUpserts.push(doc);
    },
    deleteDocument: async () => undefined,
  } as unknown as WorkspaceSearchStore;

  readonly verifier: TokenVerifier = {
    verifySpaceCaller: async (token: string) => {
      if (token === "owner-tok") {
        return {
          iss: "test",
          iat: 1,
          exp: 9_999_999_999,
          jti: "j1",
          aud: "megabrain-run" as const,
          sub: "user:42",
          tenant: "acme",
          run_id: "run-1",
          agent: { id: "harness", version: 1 },
          tools: [],
          limits: { maxSteps: 10, maxTokens: 1000, timeout: "5m" },
          pv: 1,
        };
      }
      if (token === "viewer-tok") {
        return {
          iss: "test",
          iat: 1,
          exp: 9_999_999_999,
          jti: "j2",
          aud: "megabrain-run" as const,
          sub: "user:7",
          tenant: "acme",
          space_id: "shared:spc_1",
          space_role: "viewer" as const,
          pv: 1,
        };
      }
      throw new Error("bad token");
    },
  } as unknown as TokenVerifier;
}

describe("space: encoding=base64, expectedSha256 (409), индексация .docx и .derived/{path}.txt", () => {
  const h = new InMemorySpaceHarness();
  const app = buildSpaceServer({
    db: h.db,
    objects: h.objects,
    verifier: h.verifier,
    technicalTokens: ["tech-1"],
    search: h.search,
  });

  beforeAll(async () => {
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it("записывает бинарный .docx, индексирует plain text в search_documents и обновляет .derived/{path}.txt для /v1/files/read", async () => {
    const docxV1 = await makeDocx("Уникальный текст первой версии договора Ромашка");
    const expectedShaV1 = createHash("sha256").update(docxV1).digest("hex");

    const w1 = await app.inject({
      method: "POST",
      url: "/v1/files/write",
      headers: { authorization: "Bearer owner-tok" },
      payload: {
        path: "docs/contract.docx",
        content: docxV1.toString("base64"),
        encoding: "base64",
        mediaType: DOCX_MEDIA_TYPE,
      },
    });
    expect(w1.statusCode).toBe(200);
    const entry1 = w1.json();
    expect(entry1.size).toBe(docxV1.byteLength);
    expect(entry1.sha256).toBe(expectedShaV1);

    // Raw binary stored accurately in S3
    const stored = h.objectsMap.get("space/acme/personal:user:42/docs/contract.docx");
    expect(stored?.bytes.equals(docxV1)).toBe(true);

    // Search index received plain text under file:docs/contract.docx (never .derived/*)
    await app.drainSearchIndex();
    const idx1 = h.searchUpserts.at(-1);
    expect(idx1?.entityId).toBe("docs/contract.docx");
    expect(idx1?.body).toContain("первой версии договора Ромашка");
    expect(h.searchUpserts.every((u) => !String(u.entityId).startsWith(".derived/"))).toBe(true);

    // /v1/files/read reads fresh .derived/docs/contract.docx.txt (plain text, not raw ZIP)
    const r1 = await app.inject({
      method: "POST",
      url: "/v1/files/read",
      headers: { authorization: "Bearer owner-tok" },
      payload: { path: "docs/contract.docx" },
    });
    expect(r1.statusCode).toBe(200);
    expect(r1.json().text).toContain("первой версии договора Ромашка");
    expect(r1.json().untrusted).toBe(true);

    // Overwrite with matching expectedSha256 updates .derived and search index
    const docxV2 = await makeDocx("Обновлённая вторая редакция договора Лютик");
    const w2 = await app.inject({
      method: "POST",
      url: "/v1/files/write",
      headers: { authorization: "Bearer owner-tok" },
      payload: {
        path: "docs/contract.docx",
        content: docxV2.toString("base64"),
        encoding: "base64",
        mediaType: DOCX_MEDIA_TYPE,
        expectedSha256: expectedShaV1,
      },
    });
    expect(w2.statusCode).toBe(200);
    const entry2 = w2.json();
    expect(entry2.sha256).toBe(createHash("sha256").update(docxV2).digest("hex"));
    expect(entry2.versionId).not.toBe(entry1.versionId);

    const r2 = await app.inject({
      method: "POST",
      url: "/v1/files/read",
      headers: { authorization: "Bearer owner-tok" },
      payload: { path: "docs/contract.docx" },
    });
    expect(r2.statusCode).toBe(200);
    expect(r2.json().text).toContain("вторая редакция договора Лютик");
    expect(r2.json().text).not.toContain("первой версии");
  });

  it("возвращает 409 conflict с currentSha256 без мутации S3/БД при устаревшем expectedSha256 или отсутствующем файле", async () => {
    const current = h.files.find((f) => f.path === "docs/contract.docx" && f.current && !f.deleted_at)!;
    const putsBefore = h.putCalls.length;
    const rowsBefore = h.files.length;

    const stale = await app.inject({
      method: "POST",
      url: "/v1/files/write",
      headers: { authorization: "Bearer owner-tok" },
      payload: {
        path: "docs/contract.docx",
        content: Buffer.from("should-not-write").toString("base64"),
        encoding: "base64",
        mediaType: DOCX_MEDIA_TYPE,
        expectedSha256: "0".repeat(64),
      },
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({
      code: "conflict",
      currentSha256: current.sha256,
    });
    expect(h.putCalls.length).toBe(putsBefore);
    expect(h.files.length).toBe(rowsBefore);

    // Missing file with expectedSha256 -> 409 conflict without currentSha256
    const missing = await app.inject({
      method: "POST",
      url: "/v1/files/write",
      headers: { authorization: "Bearer owner-tok" },
      payload: {
        path: "docs/does-not-exist.docx",
        content: Buffer.from("x").toString("base64"),
        encoding: "base64",
        expectedSha256: "1".repeat(64),
      },
    });
    expect(missing.statusCode).toBe(409);
    expect(missing.json().code).toBe("conflict");
    expect(missing.json().currentSha256).toBeUndefined();
    expect(h.putCalls.length).toBe(putsBefore);
  });

  it("отклоняет невалидный base64 и > 10 MiB кодом 400, проверяет квоту по декодированным байтам и запрещает запись viewer (403)", async () => {
    const putsBefore = h.putCalls.length;

    const badB64 = await app.inject({
      method: "POST",
      url: "/v1/files/write",
      headers: { authorization: "Bearer owner-tok" },
      payload: { path: "docs/bad.docx", content: "!!!not-base64!!!", encoding: "base64" },
    });
    expect(badB64.statusCode).toBe(400);
    expect(badB64.json().code).toBe("invalid_request");

    const over10MiB = Buffer.alloc(MAX_BINARY_PAYLOAD_BYTES + 1, 0x20).toString("base64");
    const tooBig = await app.inject({
      method: "POST",
      url: "/v1/files/write",
      headers: { authorization: "Bearer owner-tok" },
      payload: { path: "docs/huge.docx", content: over10MiB, encoding: "base64" },
    });
    expect(tooBig.statusCode).toBe(400);
    expect(tooBig.json().code).toBe("invalid_request");

    // Viewer gets 403
    const viewerWrite = await app.inject({
      method: "POST",
      url: "/v1/files/write",
      headers: { authorization: "Bearer viewer-tok" },
      payload: { path: "docs/view.md", content: "nope" },
    });
    expect(viewerWrite.statusCode).toBe(403);

    expect(h.putCalls.length).toBe(putsBefore);

    // Quota checked against decoded bytes (base64 is 4/3 larger; test with quota slightly above decoded size)
    const prevQuota = h.quotaBytes;
    const activeBytes = h.files.filter((f) => f.current && !f.deleted_at).reduce((acc, f) => acc + Number(f.size), 0);
    const rawBin = Buffer.alloc(3000, 0x41); // base64 length = 4000
    h.quotaBytes = activeBytes + 3500; // > 3000 decoded bytes, < 4000 base64 chars!
    try {
      const okQuota = await app.inject({
        method: "POST",
        url: "/v1/files/write",
        headers: { authorization: "Bearer owner-tok" },
        payload: { path: "docs/quota-fit.bin", content: rawBin.toString("base64"), encoding: "base64", mediaType: "application/octet-stream" },
      });
      expect(okQuota.statusCode).toBe(200);
      expect(okQuota.json().size).toBe(3000);
    } finally {
      h.quotaBytes = prevQuota;
    }
  });

  it("POST /v1/artifacts с encoding=base64 сохраняет бинарный .docx, индексирует текст и обновляет .derived/{path}.txt", async () => {
    const docx = await makeDocx("Агентский отчёт по закупкам за четвёртый квартал");
    const res = await app.inject({
      method: "POST",
      url: "/v1/artifacts",
      headers: { authorization: "Bearer owner-tok" },
      payload: {
        name: "q4-report.docx",
        title: "Отчёт Q4",
        mediaType: DOCX_MEDIA_TYPE,
        encoding: "base64",
        content: docx.toString("base64"),
      },
    });
    expect(res.statusCode).toBe(200);
    const card = res.json();
    expect(card.path).toBe("artifacts/harness/run-1/q4-report.docx");

    const stored = h.objectsMap.get("space/acme/personal:user:42/artifacts/harness/run-1/q4-report.docx");
    expect(stored?.bytes.equals(docx)).toBe(true);

    await app.drainSearchIndex();
    const lastIdx = h.searchUpserts.at(-1);
    expect(lastIdx?.entityId).toBe(card.path);
    expect(lastIdx?.body).toContain("Агентский отчёт по закупкам");

    const read = await app.inject({
      method: "POST",
      url: "/v1/files/read",
      headers: { authorization: "Bearer owner-tok" },
      payload: { path: card.path },
    });
    expect(read.statusCode).toBe(200);
    expect(read.json().text).toContain("Агентский отчёт по закупкам");
  });

  it("удаляет устаревший .derived/{path}.txt при перезаписи .docx пустым документом без текста", async () => {
    const emptyDocx = await makeDocx("");
    const current = h.files.find((f) => f.path === "docs/contract.docx" && f.current && !f.deleted_at)!;
    const w = await app.inject({
      method: "POST",
      url: "/v1/files/write",
      headers: { authorization: "Bearer owner-tok" },
      payload: {
        path: "docs/contract.docx",
        content: emptyDocx.toString("base64"),
        encoding: "base64",
        mediaType: DOCX_MEDIA_TYPE,
        expectedSha256: current.sha256,
      },
    });
    expect(w.statusCode).toBe(200);
    const activeDerived = h.files.find((f) => f.path === ".derived/docs/contract.docx.txt" && f.current && !f.deleted_at);
    expect(activeDerived).toBeUndefined();
  });
});

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { GetObjectCommand, HeadObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import type { TokenVerifier } from "@megabrain/auth";
import { describe, expect, it } from "vitest";
import { buildSpaceServer, decodeUtf8RangeSlice, RANGE_READ_THRESHOLD_BYTES } from "./server.js";
import { ObjectStore, type SpaceDb, toSpaceId } from "./store.js";

describe("collaborative-spaces: toSpaceId и ObjectStore.key", () => {
  const objects = new ObjectStore({
    bucket: "megabrain",
    config: { endpoint: "http://127.0.0.1:18333", credentials: { accessKeyId: "k", secretAccessKey: "s" } },
  });

  it("toSpaceId нормализует личные, общие и организационные пространства без двойного префикса", () => {
    expect(toSpaceId("user:42")).toBe("personal:user:42");
    expect(toSpaceId("personal:user:42")).toBe("personal:user:42");
    expect(toSpaceId("shared:spc_01")).toBe("shared:spc_01");
    expect(toSpaceId("dept:42")).toBe("dept:42");
    expect(toSpaceId("company:acme")).toBe("company:acme");
  });

  it("ObjectStore.key сохраняет префиксы для личных, общих и организационных пространств", () => {
    expect(objects.key("acme", "user:42", "docs/a.md")).toBe("space/acme/user:42/docs/a.md");
    expect(objects.key("acme", "personal:user:42", "docs/a.md")).toBe("space/acme/user:42/docs/a.md");
    expect(objects.key("acme", "shared:spc_01", "docs/a.md")).toBe("space/acme/spaces/spc_01/docs/a.md");
    expect(objects.key("acme", "dept:42", "docs/policy.pdf")).toBe("space/acme/depts/42/docs/policy.pdf");
    expect(objects.key("acme", "company:acme", "docs/handbook.pdf")).toBe("space/acme/company/acme/docs/handbook.pdf");
  });

  it("отклоняет некорректные сегменты пути", () => {
    expect(() => objects.key("acme", "shared:a/b", "docs/a.md")).toThrow();
    expect(() => objects.key("acme", "dept:a/b", "docs/a.md")).toThrow();
    expect(() => objects.key("acme", "company:../bad", "docs/a.md")).toThrow();
    expect(() => objects.key("acme", "..", "docs/a.md")).toThrow();
  });
});

describe("core/006_performance_indexes.sql DDL invariants", () => {
  it("содержит 3 идемпотентных индекса Space DB и не зависит от vector/mb_context", () => {
    const sqlPath = fileURLToPath(new URL("./migrations/core/006_performance_indexes.sql", import.meta.url));
    const sql = readFileSync(sqlPath, "utf8");
    expect(sql).toMatch(/CREATE INDEX IF NOT EXISTS idx_artifacts_space_file\s+ON artifacts \(tenant, space_id, file_id\)/i);
    expect(sql).toMatch(
      /CREATE INDEX IF NOT EXISTS idx_thread_mentions_user_space\s+ON thread_mentions \(tenant, user_id, space_id, thread_id, seq\)/i,
    );
    expect(sql).toMatch(
      /CREATE INDEX IF NOT EXISTS idx_space_outbox_tenant_pending\s+ON space_outbox \(tenant, id ASC\)\s+WHERE published_at IS NULL/i,
    );
    expect(sql.toLowerCase()).not.toContain("vector");
    expect(sql.toLowerCase()).not.toContain("mb_context");
  });
});

describe("ObjectStore.getOptional", () => {
  it("читает существующий объект одним GetObject без HeadObject и возвращает байты с метаданными", async () => {
    const commands: unknown[] = [];
    const fakeClient = {
      async send(cmd: unknown) {
        commands.push(cmd);
        return {
          Body: { transformToByteArray: async () => new Uint8Array([1, 2, 3, 4]) },
          VersionId: "ver-42",
          ContentType: "application/pdf",
          ContentLength: 4,
        };
      },
    } as unknown as S3Client;

    const store = new ObjectStore({
      bucket: "megabrain",
      config: {},
      client: fakeClient,
    });
    const res = await store.getOptional("space/acme/u1/doc.pdf", "ver-42");
    expect(res).toEqual({
      bytes: new Uint8Array([1, 2, 3, 4]),
      versionId: "ver-42",
      mediaType: "application/pdf",
      size: 4,
    });
    expect(commands).toHaveLength(1);
    expect(commands[0]).toBeInstanceOf(GetObjectCommand);
    expect(commands.some((c) => c instanceof HeadObjectCommand)).toBe(false);
  });

  it("возвращает undefined при NoSuchKey/NotFound/NoSuchVersion/404 и пробрасывает 503", async () => {
    for (const notFoundErr of [
      Object.assign(new Error("missing"), { name: "NoSuchKey" }),
      Object.assign(new Error("not found"), { name: "NotFound" }),
      Object.assign(new Error("missing ver"), { name: "NoSuchVersion" }),
      Object.assign(new Error("http 404"), { $metadata: { httpStatusCode: 404 } }),
    ]) {
      const commands: unknown[] = [];
      const store = new ObjectStore({
        bucket: "megabrain",
        config: {},
        client: {
          async send(cmd: unknown) {
            commands.push(cmd);
            throw notFoundErr;
          },
        } as unknown as S3Client,
      });
      expect(await store.getOptional("space/acme/u1/absent.json")).toBeUndefined();
      expect(commands).toHaveLength(1);
      expect(commands[0]).toBeInstanceOf(GetObjectCommand);
    }

    const err503 = Object.assign(new Error("Service Unavailable"), {
      name: "ServiceUnavailable",
      $metadata: { httpStatusCode: 503 },
    });
    const store503 = new ObjectStore({
      bucket: "megabrain",
      config: {},
      client: {
        async send() {
          throw err503;
        },
      } as unknown as S3Client,
    });
    await expect(store503.getOptional("space/acme/u1/doc.pdf")).rejects.toThrow("Service Unavailable");
  });
});

describe("core/007_quota_covering_index.sql, ObjectStore.getStreamAndHash и транзакции Space без S3 I/O (Stage 2 Task 2.1)", () => {
  it("проверяет DDL-инварианты 007_quota_covering_index.sql (INCLUDE size, partial WHERE, без vector/mb_context)", () => {
    const sqlPath = fileURLToPath(new URL("./migrations/core/007_quota_covering_index.sql", import.meta.url));
    const sql = readFileSync(sqlPath, "utf8");
    expect(sql).toMatch(
      /CREATE INDEX IF NOT EXISTS idx_files_space_quota\s+ON files \(tenant, space_id\) INCLUDE \(size\)\s+WHERE current AND deleted_at IS NULL/i,
    );
    expect(sql.toLowerCase()).not.toContain("vector");
    expect(sql.toLowerCase()).not.toContain("mb_context");
  });

  it("ObjectStore.getStreamAndHash потоково вычисляет SHA-256 и останавливается при превышении maxBytes", async () => {
    const parts = [Buffer.from("chunk-one-"), Buffer.from("chunk-two-"), Buffer.from("chunk-three")];
    const full = Buffer.concat(parts);
    const expectedSha = createHash("sha256").update(full).digest("hex");

    const store = new ObjectStore({
      bucket: "megabrain",
      config: {},
      client: {
        async send() {
          return {
            Body: (async function* () {
              for (const p of parts) yield p;
            })(),
            VersionId: "v-stream-1",
            ContentType: "application/pdf",
          };
        },
      } as unknown as S3Client,
    });
    const res = await store.getStreamAndHash("space/acme/u1/big.pdf", { maxBytes: 1024 });
    expect(res).toEqual({
      size: full.byteLength,
      sha256: expectedSha,
      versionId: "v-stream-1",
      mediaType: "application/pdf",
    });

    // Early stop when maxBytes is exceeded without consuming trailing chunks
    let yieldedChunks = 0;
    const limitedStore = new ObjectStore({
      bucket: "megabrain",
      config: {},
      client: {
        async send() {
          return {
            Body: {
              async *[Symbol.asyncIterator]() {
                for (let i = 0; i < 10; i += 1) {
                  yieldedChunks += 1;
                  yield Buffer.alloc(100, i);
                }
              },
            },
            VersionId: "v-big",
            ContentType: "application/octet-stream",
          };
        },
      } as unknown as S3Client,
    });
    const over = await limitedStore.getStreamAndHash("space/acme/u1/huge.bin", { maxBytes: 150 });
    expect(over?.exceededMaxBytes).toBe(true);
    expect(yieldedChunks).toBe(2);

    // 404 -> undefined; 503 -> rethrown
    const missingStore = new ObjectStore({
      bucket: "megabrain",
      config: {},
      client: {
        async send() {
          throw Object.assign(new Error("no key"), { name: "NoSuchKey" });
        },
      } as unknown as S3Client,
    });
    expect(await missingStore.getStreamAndHash("space/acme/u1/none")).toBeUndefined();
  });

  it("не выполняет ни одного S3-вызова внутри PG-транзакций в /v1/files/write, /v1/uploads/:id/confirm и /v1/artifacts", async () => {
    let inTx = false;
    const s3InsideTx: string[] = [];
    const storedObjects = new Map<string, { bytes: Buffer; versionId: string; mediaType: string }>();
    const files: Array<Record<string, unknown>> = [];
    const uploads = new Map<string, Record<string, unknown>>();
    let seq = 1;

    const db = {
      async as<T>(_tenant: string, _spaceId: string, fn: (q: { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[]; rowCount: number }> }) => Promise<T>): Promise<T> {
        inTx = true;
        try {
          return await fn({
            async query(sql: string, params: unknown[] = []) {
              const s = sql.trim();
              if (s.startsWith("SELECT quota_bytes, quota_files FROM spaces")) {
                return { rows: [{ quota_bytes: String(100 * 1024 * 1024), quota_files: 1000 }], rowCount: 1 };
              }
              if (s.startsWith("SELECT coalesce(sum(size)")) {
                return { rows: [{ bytes: "0", count: 0 }], rowCount: 1 };
              }
              if (s.startsWith("SELECT * FROM files WHERE path = $1")) {
                const hit = files.find((f) => f.path === params[0] && f.current);
                return { rows: hit ? [hit] : [], rowCount: hit ? 1 : 0 };
              }
              if (s.startsWith("SELECT * FROM files WHERE id = $1")) {
                const hit = files.find((f) => f.id === params[0]);
                return { rows: hit ? [hit] : [], rowCount: hit ? 1 : 0 };
              }
              if (s.startsWith("UPDATE files SET current = false")) {
                for (const f of files) if (f.path === params[0]) f.current = false;
                return { rows: [], rowCount: 0 };
              }
              if (s.startsWith("INSERT INTO files")) {
                const row = {
                  id: `f-${seq++}`,
                  tenant: params[0],
                  space_id: params[1],
                  path: params[3],
                  version_id: params[4],
                  size: String(params[5]),
                  sha256: params[6],
                  media_type: params[7],
                  author_user: params[8],
                  author_agent: params[9],
                  author_run: params[10],
                  sources: JSON.parse(String(params[11] ?? "[]")),
                  origin_thread_id: params[12] ?? null,
                  created_at: new Date(),
                  current: true,
                };
                files.push(row);
                return { rows: [row], rowCount: 1 };
              }
              if (s.startsWith("INSERT INTO space_outbox")) {
                return { rows: [{ id: String(seq++) }], rowCount: 1 };
              }
              if (s.startsWith("INSERT INTO artifacts")) {
                return {
                  rows: [{ id: `a-${seq++}`, created_at: new Date(), pinned: false, pinned_by: null, pinned_at: null, thread_id: null, tags: [] }],
                  rowCount: 1,
                };
              }
              if (s.startsWith("SELECT * FROM uploads WHERE id = $1")) {
                const up = uploads.get(String(params[0]));
                return { rows: up ? [up] : [], rowCount: up ? 1 : 0 };
              }
              if (s.startsWith("UPDATE uploads SET file_id = $1")) {
                const up = uploads.get(String(params[1]));
                if (up) up.file_id = params[0];
                return { rows: [], rowCount: 1 };
              }
              return { rows: [], rowCount: 0 };
            },
          });
        } finally {
          inTx = false;
        }
      },
    } as unknown as SpaceDb;

    const assertNoTx = (op: string) => {
      if (inTx) s3InsideTx.push(op);
    };

    const objects = {
      key: (tenant: string, spaceId: string, path: string) => `space/${tenant}/${spaceId}/${path}`,
      async put(key: string, body: string | Uint8Array, mediaType: string) {
        assertNoTx(`put:${key}`);
        const bytes = typeof body === "string" ? Buffer.from(body, "utf8") : Buffer.from(body);
        const versionId = `v${seq++}`;
        storedObjects.set(key, { bytes, versionId, mediaType });
        return { versionId, size: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex") };
      },
      async getStreamAndHash(key: string, opts?: { maxBytes?: number }) {
        assertNoTx(`getStreamAndHash:${key}`);
        const obj = storedObjects.get(key);
        if (!obj) return undefined;
        if (opts?.maxBytes !== undefined && obj.bytes.byteLength > opts.maxBytes) {
          return { size: obj.bytes.byteLength, sha256: "", versionId: obj.versionId, mediaType: obj.mediaType, exceededMaxBytes: true };
        }
        return {
          size: obj.bytes.byteLength,
          sha256: createHash("sha256").update(obj.bytes).digest("hex"),
          versionId: obj.versionId,
          mediaType: obj.mediaType,
        };
      },
      async get(key: string) {
        assertNoTx(`get:${key}`);
        const obj = storedObjects.get(key);
        if (!obj) throw new Error(`missing ${key}`);
        return obj.bytes;
      },
      async removeVersion() {},
      async remove() {},
    } as unknown as ObjectStore;

    const verifier = {
      async verifySpaceCaller() {
        return {
          iss: "cortex",
          aud: "megabrain-run",
          sub: "user:42",
          tenant: "acme",
          run_id: "run-1",
          agent: { id: "harness", version: 1 },
          tools: [],
          limits: { maxSteps: 10, maxTokens: 1000, timeout: "1h" },
          pv: 1,
          iat: 1,
          exp: 9_999_999_999,
          jti: "j1",
        };
      },
    } as unknown as TokenVerifier;

    const app = buildSpaceServer({ db, objects, verifier, technicalTokens: ["tech-1"] });

    // 1. POST /v1/files/write
    const w = await app.inject({
      method: "POST",
      url: "/v1/files/write",
      headers: { authorization: "Bearer tok" },
      payload: { path: "docs/note.md", content: "hello tx isolation" },
    });
    expect(w.statusCode).toBe(200);

    // 2. POST /v1/uploads/:uploadId/confirm
    const uploadPayload = Buffer.from("streamed upload body");
    const uploadKey = objects.key("acme", "personal:user:42", "inbox/up.txt");
    storedObjects.set(uploadKey, { bytes: uploadPayload, versionId: "v-up", mediaType: "text/plain" });
    uploads.set("up-1", {
      id: "up-1",
      target_path: "inbox/up.txt",
      object_key: uploadKey,
      max_bytes: "1024",
      file_id: null,
      origin_thread_id: null,
    });
    const conf = await app.inject({
      method: "POST",
      url: "/v1/uploads/up-1/confirm",
      headers: { authorization: "Bearer tok" },
      payload: {
        size: uploadPayload.byteLength,
        sha256: createHash("sha256").update(uploadPayload).digest("hex"),
      },
    });
    expect(conf.statusCode).toBe(200);

    // 3. POST /v1/artifacts
    const art = await app.inject({
      method: "POST",
      url: "/v1/artifacts",
      headers: { authorization: "Bearer tok" },
      payload: { name: "summary.md", title: "Summary", content: "# Done" },
    });
    expect(art.statusCode).toBe(200);

    expect(s3InsideTx).toEqual([]);
    await app.close();
  });

  it("GET /v1/files для агента с 100 файлами выполняет ровно 1 SQL-запрос к таблице grants (Stage 2 Task 2.2)", async () => {
    let grantQueries = 0;
    const rows100 = Array.from({ length: 100 }, (_, i) => ({
      id: `f-${i}`,
      path: i < 20 ? `docs/granted/f-${i}.md` : i === 99 ? "artifacts/supplier-monitor/run-99/out.md" : `docs/private/f-${i}.md`,
      version_id: "v1",
      size: "10",
      sha256: "a".repeat(64),
      media_type: "text/markdown",
      author_user: "user:42",
      author_agent: null,
      author_run: null,
      sources: [],
      created_at: new Date(),
      current: true,
      origin_thread_id: null,
    }));
    const db = {
      async as<T>(_tenant: string, _spaceId: string, fn: (q: { query: (sql: string) => Promise<{ rows: unknown[]; rowCount: number }> }) => Promise<T>) {
        return fn({
          async query(sql: string) {
            if (sql.includes("FROM files")) return { rows: rows100, rowCount: rows100.length };
            if (sql.includes("FROM grants")) {
              grantQueries += 1;
              return { rows: [{ resource: "files:docs/granted/" }], rowCount: 1 };
            }
            return { rows: [], rowCount: 0 };
          },
        });
      },
    } as unknown as SpaceDb;

    const verifier = {
      async verifySpaceCaller() {
        return {
          iss: "cortex",
          aud: "megabrain-run",
          sub: "user:42",
          tenant: "acme",
          run_id: "run-99",
          agent: { id: "supplier-monitor", version: 1 },
          tools: [],
          limits: { maxSteps: 10, maxTokens: 1000, timeout: "1h" },
          pv: 1,
          iat: 1,
          exp: 9_999_999_999,
          jti: "j-agent",
        };
      },
    } as unknown as TokenVerifier;

    const app = buildSpaceServer({
      db,
      objects: new ObjectStore({ bucket: "b", config: {} }),
      verifier,
      technicalTokens: ["tech-1"],
    });
    const res = await app.inject({
      method: "GET",
      url: "/v1/files",
      headers: { authorization: "Bearer agent-tok" },
    });
    expect(res.statusCode).toBe(200);
    expect(grantQueries).toBe(1);
    expect((res.json() as { entries: unknown[] }).entries).toHaveLength(21); // 20 granted + 1 own run artifact
    await app.close();
  });

  it("ObjectStore.getRange и POST /v1/files/read выполняют S3 Range-чтение для крупных файлов с сохранением границ UTF-8 (Stage 2 Task 2.3)", async () => {
    // 1. Unit test ObjectStore.getRange (Range header, ContentRange total, 416, 404)
    const fullText = "Привет мир 🚀 ".repeat(25_000); // > 400 KiB multi-byte UTF-8 (Cyrillic 2-byte + Emoji 4-byte)
    const fullBytes = Buffer.from(fullText, "utf8");
    expect(fullBytes.byteLength).toBeGreaterThan(RANGE_READ_THRESHOLD_BYTES);

    const rangeHeaders: string[] = [];
    const rangeStore = new ObjectStore({
      bucket: "megabrain",
      config: {},
      client: {
        async send(cmd: GetObjectCommand) {
          const rangeHeader = String(cmd.input.Range ?? "");
          rangeHeaders.push(rangeHeader);
          const m = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
          const s = Number(m![1]);
          const e = Math.min(fullBytes.byteLength - 1, Number(m![2]));
          const slice = fullBytes.subarray(s, e + 1);
          return {
            Body: { transformToByteArray: async () => slice },
            ContentRange: `bytes ${s}-${e}/${fullBytes.byteLength}`,
            VersionId: "v-range",
            ContentType: "text/plain; charset=utf-8",
          };
        },
      } as unknown as S3Client,
    });

    const r1 = await rangeStore.getRange("space/acme/u1/big.txt", 10, 50, "v-range");
    expect(r1?.total).toBe(fullBytes.byteLength);
    expect(r1?.start).toBe(10);
    expect(r1?.end).toBe(50);
    expect(rangeHeaders[0]).toBe("bytes=10-50");

    // 2. Verify sequential UTF-8 range chunks concatenate to exact original UTF-8 text without replacement characters
    const step = 1001; // prime step deliberately cuts across 2-byte Cyrillic and 4-byte emoji boundaries!
    let reassembled = "";
    for (let offset = 0; offset < 12_000; offset += step) {
      const padStart = Math.max(0, offset - 4);
      const padEnd = Math.min(fullBytes.byteLength - 1, offset + step + 4 - 1);
      const slice = fullBytes.subarray(padStart, padEnd + 1);
      const { text } = decodeUtf8RangeSlice(slice, padStart, fullBytes.byteLength, offset, step);
      expect(text).not.toContain("\uFFFD");
      reassembled += text;
    }
    expect(fullText.startsWith(reassembled)).toBe(true);
    expect(Buffer.byteLength(reassembled, "utf8")).toBeGreaterThanOrEqual(12_000);

    // 3. POST /v1/files/read uses getRange (0 full `get()` calls) for files >= 256 KiB
    let fullGetCalls = 0;
    const trackedObjects = {
      key: rangeStore.key.bind(rangeStore),
      getRange: rangeStore.getRange.bind(rangeStore),
      async get() {
        fullGetCalls += 1;
        return fullBytes;
      },
    } as unknown as ObjectStore;

    const db = {
      async as<T>(_t: string, _s: string, fn: (q: { query: (sql: string) => Promise<{ rows: unknown[]; rowCount: number }> }) => Promise<T>) {
        return fn({
          async query() {
            return {
              rows: [
                {
                  id: "f-big",
                  path: "docs/big.txt",
                  version_id: "v-range",
                  size: String(fullBytes.byteLength),
                  sha256: "a".repeat(64),
                  media_type: "text/plain; charset=utf-8",
                  author_user: "user:42",
                  author_agent: null,
                  author_run: null,
                  sources: [],
                  created_at: new Date(),
                  current: true,
                },
              ],
              rowCount: 1,
            };
          },
        });
      },
    } as unknown as SpaceDb;

    const verifier = {
      async verifySpaceCaller() {
        return {
          iss: "cortex",
          aud: "megabrain-run",
          sub: "user:42",
          tenant: "acme",
          space_id: "personal:user:42",
          space_role: "owner" as const,
          pv: 1,
          iat: 1,
          exp: 9_999_999_999,
          jti: "j-read",
        };
      },
    } as unknown as TokenVerifier;

    const app = buildSpaceServer({ db, objects: trackedObjects, verifier, technicalTokens: ["tech-1"] });
    const readRes = await app.inject({
      method: "POST",
      url: "/v1/files/read",
      headers: { authorization: "Bearer tok" },
      payload: { path: "docs/big.txt", offset: 1001, length: 500 },
    });
    expect(readRes.statusCode).toBe(200);
    const body = readRes.json() as { text: string; total: number; truncated: boolean };
    expect(fullGetCalls).toBe(0);
    expect(body.total).toBe(fullBytes.byteLength);
    expect(body.truncated).toBe(true);
    expect(body.text).not.toContain("\uFFFD");
    expect(body.text.length).toBeGreaterThan(100);
    await app.close();
  });
});

import { createHash, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import ExcelJS from "exceljs";
import { Document, Packer, Paragraph, TextRun } from "docx";
import { PDFDocument, StandardFonts } from "pdf-lib";
import pg from "pg";
import { TokenVerifier } from "@megabrain/auth";
import { startStub, type RunningStub } from "@megabrain/cortex-stub";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { backfillWorkspaceSearch, createPgBackfillFileSource } from "./search-backfill.js";
import { buildSpaceServer, purgeExpiredInbox } from "./server.js";
import { migrate, ObjectStore, SpaceDb } from "./store.js";
import { PostgresWorkspaceSearchStore } from "./workspace-search.js";

const ADMIN_URL = process.env.MB_SPACE_ADMIN_DB ?? "postgres://temporal:temporal@127.0.0.1:15432/megabrain";
const APP_URL = process.env.MB_SPACE_DB ?? "postgres://megabrain_space:megabrain_space@127.0.0.1:15432/megabrain";
const s3 = { endpoint: process.env.MB_S3_ENDPOINT ?? "http://127.0.0.1:18333", bucket: "megabrain" };

async function makePdf(text: string): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const page = pdf.addPage([595, 842]);
  page.drawText(text, { x: 50, y: 700, size: 14, font });
  return pdf.save();
}

async function makeDocx(text: string): Promise<Uint8Array> {
  const doc = new Document({ sections: [{ children: [new Paragraph({ children: [new TextRun(text)] })] }] });
  return new Uint8Array(await Packer.toBuffer(doc));
}

async function makeXlsx(label: string, code: string): Promise<Uint8Array> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Summary");
  ws.addRow(["Item", "Code"]);
  ws.addRow([label, code]);
  return new Uint8Array(await wb.xlsx.writeBuffer());
}

describe("workspace-search: PostgreSQL 17 RLS, ранжирование, хуки Space и бэкфилл", () => {
  const tag = randomUUID().slice(0, 8);
  const t1 = `t1-${tag}`;
  const t2 = `t2-${tag}`;
  const spShared = `spc-ws-${tag}`;
  const A = "user:42";
  const B = "user:7";

  let stub: RunningStub;
  let db: SpaceDb;
  let search: PostgresWorkspaceSearchStore;
  let objects: ObjectStore;
  let base: string;
  let close: () => Promise<void>;
  let drainSearch: () => Promise<void>;

  const runToken = async (userId: string, agentId: string, version: number, opts?: { spaceId?: string }) => {
    const runId = `run-${randomUUID().slice(0, 8)}`;
    const res = await fetch(`${stub.baseUrl}/internal/v1/runs`, {
      method: "POST",
      headers: { authorization: `Bearer ${stub.technicalToken}`, "content-type": "application/json" },
      body: JSON.stringify({ runId, userId, agentId, version, ...(opts?.spaceId ? { spaceId: opts.spaceId } : {}) }),
    });
    const { token } = (await res.json()) as { token: string };
    return { token, runId };
  };

  const call = async (token: string, method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, json: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
  };

  beforeAll(async () => {
    // Re-running migrations twice verifies 004_workspace_search.sql idempotency.
    await migrate(ADMIN_URL);
    await migrate(ADMIN_URL);

    stub = await startStub((c) => {
      c.tenant = t1;
      c.spaces[spShared] = {
        title: "Финансы",
        slug: "finance",
        description: "Отчёты и бюджеты",
        status: "active",
        quotaBytes: 50_000_000,
        members: { [A]: "owner", [B]: "editor" },
        agents: ["supplier-monitor"],
        connections: [],
      };
    });

    db = new SpaceDb(APP_URL);
    search = new PostgresWorkspaceSearchStore(APP_URL);
    objects = new ObjectStore({
      bucket: s3.bucket,
      config: { endpoint: s3.endpoint, credentials: { accessKeyId: "megabrain", secretAccessKey: "megabrain-dev-secret" } },
    });
    const app = buildSpaceServer({
      db,
      objects,
      verifier: new TokenVerifier({ cortexUrl: stub.baseUrl }),
      technicalTokens: [stub.technicalToken],
      search,
    });
    await app.listen({ port: 0, host: "127.0.0.1" });
    base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    close = () => app.close();
    drainSearch = () => app.drainSearchIndex();

    await call(stub.technicalToken, "POST", "/v1/spaces", { tenant: t1, user: A });
    await call(stub.technicalToken, "POST", "/v1/spaces", { tenant: t1, spaceId: `shared:${spShared}`, kind: "shared" });
  }, 60_000);

  afterAll(async () => {
    // Clean up test rows in search_documents.
    await search?.deleteScope(t1, `personal:${A}`).catch(() => undefined);
    await search?.deleteScope(t1, `personal:${B}`).catch(() => undefined);
    await search?.deleteScope(t1, `shared:${spShared}`).catch(() => undefined);
    await search?.deleteScope(t2, `shared:${spShared}`).catch(() => undefined);
    await close?.();
    await search?.close();
    await db?.close();
    await stub?.close();
  });

  it("FORCE RLS search_tenant под ролью megabrain_space полностью изолирует тенанты и области пользователей", async () => {
    await search.upsertMany([
      {
        tenant: t1,
        scope: `personal:${A}`,
        entityType: "personal_message",
        entityId: "c1:0",
        conversationId: "c1",
        messageId: "0",
        messageSeq: 1,
        title: "Личный чат A",
        body: `Уникальный токен ${tag} договор поставки`,
      },
      {
        tenant: t1,
        scope: `personal:${B}`,
        entityType: "personal_message",
        entityId: "c2:0",
        conversationId: "c2",
        messageId: "0",
        messageSeq: 1,
        title: "Секрет пользователя B",
        body: `Уникальный токен ${tag} договор поставки`,
      },
      {
        tenant: t2,
        scope: `shared:${spShared}`,
        entityType: "thread_message",
        entityId: "thr-t2:1",
        spaceId: spShared,
        threadId: "thr-t2",
        messageId: "m-t2",
        messageSeq: 1,
        title: "Чужой тенант T2",
        body: `Уникальный токен ${tag} договор поставки`,
      },
    ]);

    // Direct query as megabrain_space WITHOUT mb.tenant returns 0 rows (FORCE RLS).
    const rawPool = new pg.Pool({ connectionString: APP_URL, max: 2 });
    try {
      const noTenant = await rawPool.query("SELECT COUNT(*)::int AS cnt FROM search_documents");
      expect(noTenant.rows[0]?.cnt).toBe(0);

      // Setting mb.tenant = t1 cannot see t2 rows even without WHERE tenant filter.
      const client = await rawPool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('mb.tenant', $1, true)", [t1]);
        const leaked = await client.query("SELECT COUNT(*)::int AS cnt FROM search_documents WHERE tenant = $1", [t2]);
        expect(leaked.rows[0]?.cnt).toBe(0);
        await client.query("COMMIT");
      } finally {
        client.release();
      }
    } finally {
      await rawPool.end();
    }

    // Store search for user A in t1 sees only personal:A, never personal:B or t2.
    const res = await search.search({
      tenant: t1,
      allowedScopes: [`personal:${A}`, `shared:${spShared}`],
      query: tag,
      limit: 20,
      offset: 0,
    });
    expect(res.totalByCategory).toEqual({ spaces: 0, chats: 1, threads: 0, files: 0 });
    expect(res.hits).toHaveLength(1);
    expect(res.hits[0]?.title).toBe("Личный чат A");
  });

  it("выполняет двуязычное RU/EN FTS+префикс+триграммное ранжирование (морфология, опечатки, коды, title > body)", async () => {
    const scope = `shared:${spShared}`;
    await search.upsertMany([
      {
        tenant: t1,
        scope,
        entityType: "thread",
        entityId: `thr-title-${tag}`,
        spaceId: spShared,
        threadId: `thr-title-${tag}`,
        title: `Договоры поставки Ромашка ${tag}`,
        body: "Краткое обсуждение",
        updatedAt: "2026-12-11T09:00:00.000Z",
      },
      {
        tenant: t1,
        scope,
        entityType: "thread_message",
        entityId: `thr-body-${tag}:1`,
        spaceId: spShared,
        threadId: `thr-body-${tag}`,
        messageId: "m-body",
        messageSeq: 1,
        title: "Прочие вопросы",
        body: `Упомянут договор поставки Ромашка ${tag} и invoice processing INV-2026-042 с тегом <b>жирный</b> <script>alert(1)</script>`,
        updatedAt: "2026-12-11T09:05:00.000Z",
      },
    ]);

    // 1. Russian morphology ("договор" matches "Договоры"), title ranks above body-only.
    const ru = await search.search({ tenant: t1, allowedScopes: [scope], query: `договор ${tag}`, limit: 10, offset: 0 });
    expect(ru.hits.length).toBeGreaterThanOrEqual(2);
    expect(ru.hits[0]?.threadId).toBe(`thr-title-${tag}`);

    // 2. English morphology ("invoices" matches "invoice").
    const en = await search.search({ tenant: t1, allowedScopes: [scope], query: "invoices", limit: 10, offset: 0 });
    expect(en.hits.some((h) => h.threadId === `thr-body-${tag}`)).toBe(true);

    // 3. Prefix ("постав" matches "поставки").
    const pref = await search.search({ tenant: t1, allowedScopes: [scope], query: "постав", limit: 10, offset: 0 });
    expect(pref.hits.some((h) => h.threadId === `thr-title-${tag}`)).toBe(true);

    // 4. Typo ("догавор" -> "договор" via pg_trgm word_similarity / <% GIN).
    const typo = await search.search({ tenant: t1, allowedScopes: [scope], query: "догавор", limit: 10, offset: 0 });
    expect(typo.hits.some((h) => h.threadId === `thr-body-${tag}`)).toBe(true);

    // 5. Technical code ("INV-2026-042") + zero raw HTML in snippet.
    const code = await search.search({ tenant: t1, allowedScopes: [scope], query: "INV-2026-042", limit: 10, offset: 0 });
    const hit = code.hits.find((h) => h.threadId === `thr-body-${tag}`);
    expect(hit).toBeDefined();
    expect(hit!.snippet).not.toMatch(/<\/?[a-z][^>]*>/i);
    expect(hit!.snippet).not.toContain("alert(1)");
    expect(hit!.snippetHighlights.some((s) => hit!.snippet.slice(s.start, s.end) === "INV-2026-042")).toBe(true);
  });

  it("хуки Space HTTP: .derived обновляет оригинал без .derived-хита, бинарные PDF/DOCX/XLSX извлекаются, HTML получает reportPath, DELETE и purge чистят индекс", async () => {
    const { token } = await runToken(A, "harness", 1, { spaceId: spShared });
    const scope = `shared:${spShared}`;
    const pdfMarker = `PdfUniqueToken${randomUUID().replace(/-/g, "").slice(0, 10)}`;
    const derivedMarker = `DerivedUniqueToken${randomUUID().replace(/-/g, "").slice(0, 10)}`;
    const docxMarker = `DocxUniqueToken${randomUUID().replace(/-/g, "").slice(0, 10)}`;
    const xlsxMarker = `XlsxUniqueToken${randomUUID().replace(/-/g, "").slice(0, 10)}`;
    const htmlMarker = `АналитикаУникал${randomUUID().replace(/-/g, "").slice(0, 10)}`;
    const oldMarker = `OldInboxUnique${randomUUID().replace(/-/g, "").slice(0, 10)}`;

    // 1. Upload binary PDF WITHOUT .derived -> server-side unpdf extraction indexes text.
    const pdfBytes = await makePdf(pdfMarker);
    const pdfSha = createHash("sha256").update(pdfBytes).digest("hex");
    const up1 = await call(token, "POST", "/v1/uploads", {
      targetPath: `inbox/server-${tag}.pdf`,
      maxBytes: pdfBytes.byteLength + 100,
      idempotencyKey: `k-pdf-${tag}`,
    });
    expect(up1.status).toBe(200);
    await fetch(up1.json.url as string, { method: "PUT", body: pdfBytes, headers: { "content-type": "application/pdf" } });
    const c1 = await call(token, "POST", `/v1/uploads/${up1.json.uploadId}/confirm`, { size: pdfBytes.byteLength, sha256: pdfSha });
    expect(c1.status).toBe(200);
    await drainSearch();

    const pdfHit = await search.search({ tenant: t1, allowedScopes: [scope], query: pdfMarker, limit: 10, offset: 0 });
    expect(pdfHit.hits).toHaveLength(1);
    expect(pdfHit.hits[0]).toMatchObject({ kind: "file", filePath: `inbox/server-${tag}.pdf`, section: "inbox/" });

    // 2. Write .derived/{orig}.txt -> updates file:{orig} body without creating any .derived/* hit!
    const wDer = await call(token, "POST", "/v1/files/write", {
      path: `.derived/inbox/server-${tag}.pdf.txt`,
      content: `Клиентский извлечённый текст ${derivedMarker}`,
      mediaType: "text/plain; charset=utf-8",
    });
    expect(wDer.status).toBe(200);
    await drainSearch();

    const derRes = await search.search({ tenant: t1, allowedScopes: [scope], query: derivedMarker, limit: 10, offset: 0 });
    expect(derRes.hits).toHaveLength(1);
    expect(derRes.hits[0]?.filePath).toBe(`inbox/server-${tag}.pdf`);
    expect(derRes.hits.some((h) => h.filePath?.startsWith(".derived/"))).toBe(false);

    // 3. Upload DOCX & XLSX without .derived -> server extraction works.
    for (const [ext, bytes, marker, media] of [
      ["docx", await makeDocx(docxMarker), docxMarker, "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
      ["xlsx", await makeXlsx(xlsxMarker, `CODE-${tag}`), xlsxMarker, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
    ] as const) {
      const sha = createHash("sha256").update(bytes).digest("hex");
      const u = await call(token, "POST", "/v1/uploads", {
        targetPath: `inbox/bin-${tag}.${ext}`,
        maxBytes: bytes.byteLength + 100,
        idempotencyKey: `k-${ext}-${tag}`,
      });
      await fetch(u.json.url as string, { method: "PUT", body: bytes, headers: { "content-type": media } });
      const conf = await call(token, "POST", `/v1/uploads/${u.json.uploadId}/confirm`, { size: bytes.byteLength, sha256: sha });
      expect(conf.status).toBe(200);
      await drainSearch();
      const found = await search.search({ tenant: t1, allowedScopes: [scope], query: marker, limit: 5, offset: 0 });
      expect(found.hits.some((h) => h.filePath === `inbox/bin-${tag}.${ext}`)).toBe(true);
    }

    // 4. Save HTML artifact + paired .report.json -> reportPath linked, <script> stripped.
    const { token: agentTok } = await runToken(A, "supplier-monitor", 8, { spaceId: spShared });
    const htmlArt = await call(agentTok, "POST", "/v1/artifacts", {
      name: `dash-${tag}.html`,
      title: `Дашборд ${tag}`,
      mediaType: "text/html",
      content: `<html><head><script>var secret="NO_INDEX_${tag}";</script></head><body><h1>${htmlMarker}</h1></body></html>`,
    });
    expect(htmlArt.status).toBe(200);
    const htmlPath = htmlArt.json.path as string;

    const repArt = await call(agentTok, "POST", "/v1/artifacts", {
      name: `dash-${tag}.report.json`,
      title: "Report JSON",
      mediaType: "application/json",
      content: JSON.stringify({ status: "passed" }),
    });
    expect(repArt.status).toBe(200);
    await drainSearch();
    const repPath = repArt.json.path as string;

    const htmlFound = await search.search({ tenant: t1, allowedScopes: [scope], query: htmlMarker, limit: 10, offset: 0 });
    expect(htmlFound.hits).toHaveLength(1);
    expect(htmlFound.hits[0]).toMatchObject({
      kind: "file",
      filePath: htmlPath,
      section: "artifacts/",
      reportPath: repPath,
      title: `Дашборд ${tag}`,
    });
    expect(htmlFound.hits[0]?.snippet).not.toContain(`NO_INDEX_${tag}`);

    // 5. DELETE /v1/files immediately removes document from search index.
    const del = await call(token, "DELETE", `/v1/files?path=${encodeURIComponent(`inbox/server-${tag}.pdf`)}`);
    expect(del.status).toBe(200);
    const afterDel = await search.search({ tenant: t1, allowedScopes: [scope], query: derivedMarker, limit: 10, offset: 0 });
    expect(afterDel.hits).toHaveLength(0);

    // 6. purgeExpiredInbox immediately removes expired files from search index.
    const { token: persTok } = await runToken(A, "harness", 1);
    await call(persTok, "POST", "/v1/files/write", {
      path: `inbox/expiring-${tag}.txt`,
      content: `Истекающий файл ${oldMarker}`,
      mediaType: "text/plain; charset=utf-8",
    });
    await drainSearch();
    expect(
      (await search.search({ tenant: t1, allowedScopes: [`personal:${A}`], query: oldMarker, limit: 5, offset: 0 })).hits,
    ).toHaveLength(1);

    const future = new Date(Date.now() + 40 * 86_400_000);
    const purged = await purgeExpiredInbox(db, objects, t1, A, future, search);
    expect(purged).toContain(`inbox/expiring-${tag}.txt`);
    expect(
      (await search.search({ tenant: t1, allowedScopes: [`personal:${A}`], query: oldMarker, limit: 5, offset: 0 })).hits,
    ).toHaveLength(0);

    // 7. Live Postgres + S3 backfill reindexes active files idempotently and ignores deleted/.derived.
    await search.deleteScope(t1, scope);
    const fileSource = createPgBackfillFileSource({
      pool: db.pool,
      objects,
      scopes: [{ tenant: t1, spaceId: scope }],
    });
    const st1 = await backfillWorkspaceSearch({ search, files: fileSource });
    expect(st1.filesIndexed).toBeGreaterThanOrEqual(4); // docx, xlsx, html, report.json (not deleted pdf, not .derived)
    const st2 = await backfillWorkspaceSearch({ search, files: fileSource });
    expect(st2.filesIndexed).toBe(st1.filesIndexed);

    const afterBackfill = await search.search({ tenant: t1, allowedScopes: [scope], query: htmlMarker, limit: 10, offset: 0 });
    expect(afterBackfill.hits).toHaveLength(1);
    expect(afterBackfill.hits[0]?.reportPath).toBe(repPath);
    const deletedStillGone = await search.search({ tenant: t1, allowedScopes: [scope], query: derivedMarker, limit: 10, offset: 0 });
    expect(deletedStillGone.hits).toHaveLength(0);
  });
});

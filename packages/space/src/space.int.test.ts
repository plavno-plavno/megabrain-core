import { createHash, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { TokenVerifier } from "@megabrain/auth";
import { startStub, type RunningStub } from "@megabrain/cortex-stub";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildSpaceServer, purgeExpiredInbox } from "./server.js";
import { migrate, ObjectStore, SpaceDb } from "./store.js";

// Tasks 11.1–11.10 on staging: Postgres with row-level security, versioned SeaweedFS, cortex stub tokens.
const ADMIN_URL = process.env.MB_SPACE_ADMIN_DB ?? "postgres://temporal:temporal@127.0.0.1:15432/megabrain";
const APP_URL = process.env.MB_SPACE_DB ?? "postgres://megabrain_space:megabrain_space@127.0.0.1:15432/megabrain";
const s3 = { endpoint: process.env.MB_S3_ENDPOINT ?? "http://127.0.0.1:18333", bucket: "megabrain" };

describe("user-space: Space-сервис на стенде", () => {
  let stub: RunningStub;
  let db: SpaceDb;
  let objects: ObjectStore;
  let base: string;
  let close: () => Promise<void>;
  const tag = randomUUID().slice(0, 8);
  // Stub users; a unique path prefix isolates test runs from one another.
  const A = "user:42";
  const B = "user:7";
  const V = `user:viewer-${tag}`;
  const S = `user:summary-${tag}`;
  const sp1 = `spc1-${tag}`;
  const sp2 = `spc2-${tag}`;

  const runToken = async (userId: string, agentId: string, version: number, opts?: { runId?: string; spaceId?: string; threadId?: string }) => {
    const runId = opts?.runId ?? `run-${randomUUID().slice(0, 8)}`;
    const res = await fetch(`${stub.baseUrl}/internal/v1/runs`, {
      method: "POST",
      headers: { authorization: `Bearer ${stub.technicalToken}`, "content-type": "application/json" },
      body: JSON.stringify({ runId, userId, agentId, version, ...(opts?.spaceId ? { spaceId: opts.spaceId } : {}), ...(opts?.threadId ? { threadId: opts.threadId } : {}) }),
    });
    const { token } = (await res.json()) as { token: string };
    return { token, runId };
  };
  const memberToken = async (spaceId: string, userId: string) => {
    const res = await fetch(`${stub.baseUrl}/internal/v1/spaces/${encodeURIComponent(spaceId)}/members/${encodeURIComponent(userId)}`, {
      headers: { authorization: `Bearer ${stub.technicalToken}` },
    });
    const body = (await res.json()) as { spaceToken: string };
    return body.spaceToken;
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
    await migrate(ADMIN_URL);
    stub = await startStub((c) => {
      c.users[S] = { ...(c.users[A] as object), email: `summary-${tag}@acme.local`, canRun: ["harness", "supplier-monitor"] } as never;
      c.users[V] = { ...(c.users[A] as object), email: `viewer-${tag}@acme.local`, canRun: ["harness", "supplier-monitor"] } as never;
      for (const u of [A, B]) (c.users[u] as { canRun: string[] }).canRun = ["harness", "supplier-monitor"];
      c.spaces[sp1] = { title: "Shared 1", status: "active", quotaBytes: 10_000_000, members: { [A]: "owner", [B]: "editor", [V]: "viewer" }, agents: ["supplier-monitor"], connections: [] };
      c.spaces[sp2] = { title: "Shared 2", status: "active", quotaBytes: 10_000_000, members: { [B]: "owner" }, agents: ["supplier-monitor"], connections: [] };
    });
    db = new SpaceDb(APP_URL);
    objects = new ObjectStore({ bucket: s3.bucket, config: { endpoint: s3.endpoint, credentials: { accessKeyId: "megabrain", secretAccessKey: "megabrain-dev-secret" } } });
    const app = buildSpaceServer({ db, objects, verifier: new TokenVerifier({ cortexUrl: stub.baseUrl }), technicalTokens: [stub.technicalToken] });
    await app.listen({ port: 0, host: "127.0.0.1" });
    base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    close = () => app.close();
    for (const u of [A, B]) await call(stub.technicalToken, "POST", "/v1/spaces", { tenant: "acme", user: u });
  }, 60_000);

  afterAll(async () => {
    await close?.();
    await db?.close();
    await stub?.close();
  });

  it("user-space: Повторный запрос создания — пространство не меняется", async () => {
    const again = await call(stub.technicalToken, "POST", "/v1/spaces", { tenant: "acme", user: A });
    expect(again).toEqual({ status: 200, json: { created: false } });
  });

  it("user-space: Вызов без полномочий — вызов без действительного токена отклоняется", async () => {
    expect((await call("garbage", "GET", "/v1/files?prefix=docs/")).status).toBe(401);
  });

  it("user-space: Чужое пространство — запрос отклоняется, существование не раскрывается", async () => {
    const a = await runToken(A, "harness", 1);
    const b = await runToken(B, "harness", 1);
    const path = `docs/${tag}/secret.txt`;
    expect((await call(a.token, "POST", "/v1/files/write", { path, content: "только для A" })).status).toBe(200);
    const read = await call(b.token, "POST", "/v1/files/read", { path });
    expect(read.status).toBe(404);
    const list = await call(b.token, "GET", `/v1/files?prefix=docs/${tag}/`);
    expect(list.json.entries).toEqual([]);
  });

  it("user-space: Защита на уровне строк — без mb.owner роль сервиса не видит ни одной строки", async () => {
    const raw = new pg.Client({ connectionString: APP_URL });
    await raw.connect();
    const r = await raw.query("SELECT count(*)::int AS n FROM files");
    await raw.end();
    expect(r.rows[0].n).toBe(0);
  });

  it("user-space: Полный доступ harness'а владельца и Версии файлов: Чтение своего файла, Агент перезаписал файл, Список содержимого", async () => {
    const a = await runToken(A, "harness", 1);
    const path = `docs/${tag}/report.md`;
    await call(a.token, "POST", "/v1/files/write", { path, content: "версия 1" });
    await call(a.token, "POST", "/v1/files/write", { path, content: "версия 2" });
    const read = await call(a.token, "POST", "/v1/files/read", { path });
    expect(read.json).toMatchObject({ text: "версия 2", untrusted: true });
    const versions = await call(a.token, "GET", `/v1/files/versions?path=${encodeURIComponent(path)}`);
    const list = versions.json.versions as { versionId: string; current: boolean }[];
    expect(list).toHaveLength(2);
    const old = list.find((v) => !v.current) as { versionId: string };
    const prev = await call(a.token, "POST", "/v1/files/read", { path, versionId: old.versionId });
    expect(prev.json.text).toBe("версия 1");
    const entry = (await call(a.token, "GET", `/v1/files?prefix=docs/${tag}/`)).json.entries as { author: { user: string } }[];
    expect(entry[0]?.author.user).toBe(A);
  });

  it("keeps the originating thread across edits but not after deletion and re-creation", async () => {
    const { token } = await runToken(A, "harness", 1);
    const path = `docs/${tag}/origin/plan.md`;
    const originThreadId = `thread-${tag}`;
    const list = async () => (await call(token, "GET", `/v1/files?prefix=docs/${tag}/origin/`)).json.entries;
    expect((await call(token, "POST", "/v1/files/write", { path, content: "one", originThreadId })).status).toBe(200);
    expect((await call(token, "POST", "/v1/files/write", { path, content: "two" })).status).toBe(200);
    expect(await list()).toMatchObject([{ path, originThreadId }]);
    expect((await call(token, "DELETE", `/v1/files?path=${encodeURIComponent(path)}`)).status).toBe(200);
    expect((await call(token, "POST", "/v1/files/write", { path, content: "new" })).status).toBe(200);
    expect(await list()).toEqual([expect.objectContaining({ path })]);
    expect(await list()).not.toMatchObject([{ originThreadId }]);
  });

  it("user-space: По умолчанию агент ничего не видит — Чтение без гранта", async () => {
    const h = await runToken(A, "harness", 1);
    await call(h.token, "POST", "/v1/files/write", { path: `inbox/${tag}/offer.pdf`, content: "оферта" });
    const agent = await runToken(A, "supplier-monitor", 7);
    expect((await call(agent.token, "POST", "/v1/files/read", { path: `inbox/${tag}/offer.pdf` })).status).toBe(404);
  });

  it("user-space: Грант на один запуск — Чтение по гранту, Файл вне вложения, Тот же агент у другого сотрудника, После завершения запуска", async () => {
    const h = await runToken(A, "harness", 1);
    await call(h.token, "POST", "/v1/files/write", { path: `inbox/${tag}/g-offer.pdf`, content: "оферта" });
    await call(h.token, "POST", "/v1/files/write", { path: `inbox/${tag}/g-other.pdf`, content: "другое" });
    const agent = await runToken(A, "supplier-monitor", 7);
    const grant = await call(h.token, "POST", "/v1/grants", { runId: agent.runId, resource: `files:inbox/${tag}/g-offer.pdf`, expiresAt: new Date(Date.now() + 3600_000).toISOString() });
    expect(grant.status).toBe(200);
    expect((await call(agent.token, "POST", "/v1/files/read", { path: `inbox/${tag}/g-offer.pdf` })).json.text).toBe("оферта");
    expect((await call(agent.token, "POST", "/v1/files/read", { path: `inbox/${tag}/g-other.pdf` })).status).toBe(404);
    // The same agent launched by another user cannot see the first user's grant.
    const otherUser = await runToken(B, "supplier-monitor", 7);
    expect((await call(otherUser.token, "POST", "/v1/files/read", { path: `inbox/${tag}/g-offer.pdf` })).status).toBe(404);
    // Run completed — grants revoked.
    const closed = await call(stub.technicalToken, "POST", `/v1/runs/${encodeURIComponent(agent.runId)}/close`, { tenant: "acme", owner: A });
    expect(closed.json.revokedGrants).toBe(1);
    expect((await call(agent.token, "POST", "/v1/files/read", { path: `inbox/${tag}/g-offer.pdf` })).status).toBe(404);
  });

  it("user-space: Отзыв действует сразу и Грант отозван во время запуска — следующий вызов агента отклоняется", async () => {
    const h = await runToken(A, "harness", 1);
    await call(h.token, "POST", "/v1/files/write", { path: `docs/${tag}/r.txt`, content: "x" });
    const agent = await runToken(A, "supplier-monitor", 7);
    const g = await call(h.token, "POST", "/v1/grants", { runId: agent.runId, resource: `files:docs/${tag}/`, expiresAt: new Date(Date.now() + 3600_000).toISOString() });
    expect((await call(agent.token, "POST", "/v1/files/read", { path: `docs/${tag}/r.txt` })).status).toBe(200);
    await call(h.token, "DELETE", `/v1/grants/${g.json.id}`);
    expect((await call(agent.token, "POST", "/v1/files/read", { path: `docs/${tag}/r.txt` })).status).toBe(404);
  });

  it("user-space: Сохранение артефакта агента (Агент сохраняет отчёт, Запись вне своей папки) — в папку запуска, вне её запись отклоняется, артефакт остаётся после запуска", async () => {
    const agent = await runToken(A, "supplier-monitor", 7);
    const saved = await call(agent.token, "POST", "/v1/artifacts", { name: "report.md", title: "Отчёт", content: "# Итог", sources: ["https://example.com"] });
    expect(saved.status).toBe(200);
    expect(saved.json.path).toBe(`artifacts/supplier-monitor/${encodeURIComponent(agent.runId)}/report.md`);
    expect((await call(agent.token, "POST", "/v1/artifacts", { name: "../../docs/x.md", title: "x", content: "x" })).status).toBe(400);
    expect((await call(agent.token, "POST", "/v1/files/write", { path: "docs/x.md", content: "x" })).status).toBe(403);
    await call(stub.technicalToken, "POST", `/v1/runs/${encodeURIComponent(agent.runId)}/close`, { tenant: "acme", owner: A });
    const h = await runToken(A, "harness", 1);
    expect((await call(h.token, "POST", "/v1/files/read", { path: saved.json.path })).json.text).toBe("# Итог");
  });

  it("user-space: Приём файла с устройства — ссылка, загрузка, подтверждение платформой, одна запись при повторе", async () => {
    const h = await runToken(A, "harness", 1);
    const key = `harness/acme/${A}/c-${tag}`;
    const up = await call(h.token, "POST", "/v1/uploads", { targetPath: `inbox/${tag}/upload.txt`, maxBytes: 1000, idempotencyKey: key });
    expect(up.status).toBe(200);
    const body = "содержимое с устройства";
    const put = await fetch(up.json.url as string, { method: "PUT", body });
    expect(put.ok).toBe(true);
    const size = Buffer.byteLength(body);
    const sha256 = createHash("sha256").update(body).digest("hex");
    const first = await call(h.token, "POST", `/v1/uploads/${up.json.uploadId}/confirm`, { size, sha256 });
    expect(first.status).toBe(200);
    // Device response lost, call retried: same upload, same catalog entry.
    const again = await call(h.token, "POST", "/v1/uploads", { targetPath: `inbox/${tag}/upload.txt`, maxBytes: 1000, idempotencyKey: key });
    expect(again.json.uploadId).toBe(up.json.uploadId);
    const second = await call(h.token, "POST", `/v1/uploads/${up.json.uploadId}/confirm`, { size, sha256 });
    expect(second.json).toEqual(first.json);
    const list = (await call(h.token, "GET", `/v1/files?prefix=inbox/${tag}/upload`)).json.entries as unknown[];
    expect(list).toHaveLength(1);
  });

  it("user-space: Загрузка не подтверждена — файла нет в каталоге; неверный хэш отклоняется", async () => {
    const h = await runToken(A, "harness", 1);
    const up = await call(h.token, "POST", "/v1/uploads", { targetPath: `inbox/${tag}/unconfirmed.txt`, maxBytes: 1000, idempotencyKey: `k-${randomUUID()}` });
    await fetch(up.json.url as string, { method: "PUT", body: "abc" });
    expect((await call(h.token, "GET", `/v1/files?prefix=inbox/${tag}/unconfirmed`)).json.entries).toEqual([]);
    const bad = await call(h.token, "POST", `/v1/uploads/${up.json.uploadId}/confirm`, { size: 3, sha256: "0".repeat(64) });
    expect(bad.status).toBe(409);
  });

  it("user-space: Ссылка на другой объект и Истёкшая ссылка — хранилище отклоняет", async () => {
    const h = await runToken(A, "harness", 1);
    const up = await call(h.token, "POST", "/v1/uploads", { targetPath: `inbox/${tag}/one.txt`, maxBytes: 1000, idempotencyKey: `k-${randomUUID()}` });
    const url = new URL(up.json.url as string);
    url.pathname = url.pathname.replace("one.txt", "two.txt");
    expect((await fetch(url, { method: "PUT", body: "x" })).ok).toBe(false);
    const short = await objects.uploadUrl(objects.key("acme", A, `inbox/${tag}/exp.txt`), 1);
    await new Promise((r) => setTimeout(r, 2_500));
    expect((await fetch(short, { method: "PUT", body: "x" })).ok).toBe(false);
  });

  it("user-space: Превышена квота — ссылка не выдаётся", async () => {
    const h = await runToken(A, "harness", 1);
    const r = await call(h.token, "POST", "/v1/uploads", { targetPath: `inbox/${tag}/huge.bin`, maxBytes: 50 * 1024 ** 3, idempotencyKey: `k-${randomUUID()}` });
    expect(r.status).toBe(413);
    expect(r.json.code).toBe("quota_exceeded");
  });

  it("user-space: Срок хранения inbox и Истёк срок хранения в inbox — старый файл удаляется и каталог это отражает", async () => {
    const h = await runToken(A, "harness", 1);
    await call(h.token, "POST", "/v1/files/write", { path: `inbox/${tag}/old.txt`, content: "старое" });
    const removed = await purgeExpiredInbox(db, objects, "acme", A, new Date(Date.now() + 31 * 86_400_000));
    expect(removed).toContain(`inbox/${tag}/old.txt`);
    expect((await call(h.token, "GET", `/v1/files?prefix=inbox/${tag}/old`)).json.entries).toEqual([]);
  });

  it("user-space: Удаление — только harness владельца", async () => {
    const h = await runToken(A, "harness", 1);
    await call(h.token, "POST", "/v1/files/write", { path: `docs/${tag}/del.txt`, content: "x" });
    const agent = await runToken(A, "supplier-monitor", 7);
    expect((await call(agent.token, "DELETE", `/v1/files?path=${encodeURIComponent(`docs/${tag}/del.txt`)}`)).status).toBe(403);
    expect((await call(h.token, "DELETE", `/v1/files?path=${encodeURIComponent(`docs/${tag}/del.txt`)}`)).status).toBe(200);
  });

  it("agent-observability: Внутренняя сводка Space — агрегаты без имён файлов, без токена 401, для отсутствующего 404", async () => {
    await call(stub.technicalToken, "POST", "/v1/spaces", { tenant: "acme", user: S, quotaBytes: 1_048_576 });
    const h = await runToken(S, "harness", 1);
    const agent = await runToken(S, "supplier-monitor", 7);

    // Write two files (one will be deleted) and one artifact.
    const liveFile = await call(h.token, "POST", "/v1/files/write", { path: `docs/${tag}/live.txt`, content: "hello" });
    expect(liveFile.status).toBe(200);
    await call(h.token, "POST", "/v1/files/write", { path: `docs/${tag}/gone.txt`, content: "removed" });
    await call(h.token, "DELETE", `/v1/files?path=${encodeURIComponent(`docs/${tag}/gone.txt`)}`);
    const art = await call(agent.token, "POST", "/v1/artifacts", { name: "summary-art.md", title: "Отчёт", content: "1234567890" });
    expect(art.status).toBe(200);

    // Grants: one active, one revoked, one expired.
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const past = new Date(Date.now() - 3_600_000).toISOString();
    const gActive = await call(h.token, "POST", "/v1/grants", { runId: agent.runId, resource: `files:docs/${tag}/`, expiresAt: future });
    expect(gActive.status).toBe(200);
    const gRevoked = await call(h.token, "POST", "/v1/grants", { runId: agent.runId, resource: `files:docs/${tag}/live.txt`, expiresAt: future });
    await call(h.token, "DELETE", `/v1/grants/${gRevoked.json.id as string}`);
    await call(h.token, "POST", "/v1/grants", { runId: agent.runId, resource: `files:inbox/${tag}/`, expiresAt: past });

    const personalSpace = `personal:${S}`;
    const res = await call(stub.technicalToken, "GET", `/v1/internal/spaces/acme/${encodeURIComponent(personalSpace)}/summary`);
    expect(res.status).toBe(200);
    expect(Object.keys(res.json).sort()).toEqual(["activeGrantCount", "artifactCount", "fileCount", "maxBytes", "spaceId", "usedBytes"]);
    expect(res.json).toEqual({
      spaceId: personalSpace,
      usedBytes: 5 + 10,
      maxBytes: 1_048_576,
      fileCount: 2,
      artifactCount: 1,
      activeGrantCount: 1,
    });
    expect(JSON.stringify(res.json)).not.toContain("live.txt");
    expect(JSON.stringify(res.json)).not.toContain("summary-art.md");

    const rawRes = await call(stub.technicalToken, "GET", `/v1/internal/spaces/acme/${encodeURIComponent(S)}/summary`);
    expect(rawRes.status).toBe(200);
    expect(rawRes.json.spaceId).toBe(S);

    // Without a token or with a user token — 401; for a missing space — 404.
    const noAuth = await fetch(`${base}/v1/internal/spaces/acme/${encodeURIComponent(personalSpace)}/summary`);
    expect(noAuth.status).toBe(401);
    expect((await call(h.token, "GET", `/v1/internal/spaces/acme/${encodeURIComponent(personalSpace)}/summary`)).status).toBe(401);
    expect((await call(stub.technicalToken, "GET", `/v1/internal/spaces/acme/missing-${tag}/summary`)).status).toBe(404);
  });

  it("collaborative-spaces: повторная миграция/backfill, изоляция RLS, S3-ключи, роли owner/editor/viewer/agent и закрепление артефактов", async () => {
    // Re-running the migration is idempotent, and legacy records are accessible via personal:user:42.
    await migrate(ADMIN_URL);
    expect(objects.key("acme", A, `docs/${tag}/x.txt`)).toBe(`space/acme/${A}/docs/${tag}/x.txt`);
    expect(objects.key("acme", `shared:${sp1}`, `docs/${tag}/x.txt`)).toBe(`space/acme/spaces/${sp1}/docs/${tag}/x.txt`);

    const create1 = await call(stub.technicalToken, "POST", "/v1/spaces", { tenant: "acme", spaceId: `shared:${sp1}`, kind: "shared", quotaBytes: 5_000_000 });
    expect(create1).toEqual({ status: 200, json: { created: true } });
    await call(stub.technicalToken, "POST", "/v1/spaces", { tenant: "acme", spaceId: `shared:${sp2}`, kind: "shared", quotaBytes: 5_000_000 });

    const ownerTok = await memberToken(sp1, A);
    const editorTok = await memberToken(sp1, B);
    const viewerTok = await memberToken(sp1, V);
    const sp2Tok = await memberToken(sp2, B);

    const retry = await call(stub.technicalToken, "POST", "/v1/spaces", { tenant: "acme", spaceId: `shared:${sp1}`, kind: "shared", quotaBytes: 6_000_000 });
    expect(retry).toEqual({ status: 200, json: { created: false } });
    expect((await call(ownerTok, "GET", "/v1/quota")).json.maxBytes).toBe(6_000_000);
    expect((await call(sp2Tok, "GET", "/v1/quota")).json.maxBytes).toBe(5_000_000);

    // Editor uploads and writes a file with S3 prefix spaces/{sp1}/ check; viewer is restricted to read-only.
    const docPath = `docs/${tag}/shared-plan.md`;
    const written = await call(editorTok, "POST", "/v1/files/write", { path: docPath, content: "общий план" });
    expect(written.status).toBe(200);
    expect((written.json as { author: { user: string } }).author.user).toBe(B);
    expect(await objects.head(objects.key("acme", `shared:${sp1}`, docPath))).toBeDefined();

    // RLS isolation: sp2 and personal space cannot see sp1's file.
    expect((await call(sp2Tok, "POST", "/v1/files/read", { path: docPath })).status).toBe(404);
    const personalA = await runToken(A, "harness", 1);
    expect((await call(personalA.token, "POST", "/v1/files/read", { path: docPath })).status).toBe(404);

    // Viewer: read, list, versions, and download link are allowed; write, upload, delete, and pin -> 403.
    expect((await call(viewerTok, "GET", `/v1/files?prefix=docs/${tag}/`)).json.entries).toHaveLength(1);
    expect((await call(viewerTok, "GET", `/v1/files/versions?path=${encodeURIComponent(docPath)}`)).status).toBe(200);
    expect((await call(viewerTok, "POST", "/v1/files/read", { path: docPath })).json.text).toBe("общий план");
    expect((await call(viewerTok, "POST", "/v1/files/download-url", { path: docPath })).status).toBe(200);
    expect((await call(viewerTok, "GET", "/v1/quota")).status).toBe(200);
    expect((await call(viewerTok, "POST", "/v1/files/write", { path: `docs/${tag}/nope.md`, content: "x" })).status).toBe(403);
    expect((await call(viewerTok, "DELETE", `/v1/files?path=${encodeURIComponent(docPath)}`)).status).toBe(403);
    expect((await call(viewerTok, "POST", "/v1/uploads", { targetPath: `inbox/${tag}/v.txt`, maxBytes: 100, idempotencyKey: `v-${tag}` })).status).toBe(403);

    // File deletion by editor.
    const tmpPath = `docs/${tag}/temp.md`;
    await call(ownerTok, "POST", "/v1/files/write", { path: tmpPath, content: "tmp" });
    expect((await call(editorTok, "DELETE", `/v1/files?path=${encodeURIComponent(tmpPath)}`)).status).toBe(200);

    // Farm agent in Space: cannot see file without grant, reads with grant; saves artifact with threadId/tags.
    const farm = await runToken(B, "supplier-monitor", 7, { spaceId: sp1, threadId: `thr-${tag}` });
    expect((await call(farm.token, "POST", "/v1/files/read", { path: docPath })).status).toBe(404);
    expect((await call(farm.token, "POST", "/v1/files/write", { path: `docs/${tag}/hack.md`, content: "no" })).status).toBe(403);

    const grant = await call(stub.technicalToken, "POST", "/v1/grants", {
      tenant: "acme",
      spaceId: `shared:${sp1}`,
      runId: farm.runId,
      resource: `files:${docPath}`,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    expect(grant.status).toBe(200);
    expect((await call(farm.token, "POST", "/v1/files/read", { path: docPath })).json.text).toBe("общий план");

    const art = await call(farm.token, "POST", "/v1/artifacts", {
      name: "summary.md",
      title: "Итоги",
      content: "# Итоги Space",
      threadId: `thr-${tag}`,
      tags: ["draft"],
    });
    expect(art.status).toBe(200);
    const artifactId = art.json.id as string;
    expect(art.json).toMatchObject({ threadId: `thr-${tag}`, tags: ["draft"], pinned: false });

    // Artifact pinning by editor/owner, denial for viewer and agent, and unpinning.
    expect((await call(viewerTok, "POST", `/v1/artifacts/${artifactId}/pin`, { pinned: true })).status).toBe(403);
    expect((await call(farm.token, "POST", `/v1/artifacts/${artifactId}/pin`, { pinned: true })).status).toBe(403);
    const pinned = await call(editorTok, "POST", `/v1/artifacts/${artifactId}/pin`, { pinned: true, tags: ["curated", "q4"] });
    expect(pinned.status).toBe(200);
    expect(pinned.json).toMatchObject({ id: artifactId, pinned: true, pinnedBy: B, tags: ["curated", "q4"] });
    expect(typeof pinned.json.pinnedAt).toBe("string");

    const unpinned = await call(ownerTok, "POST", `/v1/artifacts/${artifactId}/pin`, { pinned: false });
    expect(unpinned.status).toBe(200);
    expect(unpinned.json).toMatchObject({ id: artifactId, pinned: false, pinnedBy: null, pinnedAt: null, tags: ["curated", "q4"] });
  });

  it("page-generation: сохраняет однофайловый HTML-артефакт размером до 10 МБ", async () => {
    const htmlTag = `html10m-${Date.now()}`;
    const U = `user:${htmlTag}`;
    const runId = `run-${htmlTag}`;
    await call(stub.technicalToken, "POST", "/v1/spaces", { tenant: "acme", user: U, quotaBytes: 50 * 1024 * 1024 });
    const pbRes = await fetch(`${stub.baseUrl}/internal/v1/runs`, {
      method: "POST",
      headers: { authorization: `Bearer ${stub.technicalToken}`, "content-type": "application/json" },
      body: JSON.stringify({ runId, userId: A, agentId: "page-builder", version: 1, clientFacing: true }),
    });
    expect(pbRes.status).toBe(200);
    const { token: pbTok } = (await pbRes.json()) as { token: string };
    const prefix = "<!doctype html><html><body>";
    const suffix = "</body></html>";
    const html = `${prefix}${"x".repeat(10 * 1024 * 1024 - prefix.length - suffix.length)}${suffix}`;
    expect(Buffer.byteLength(html, "utf8")).toBe(10 * 1024 * 1024);

    const saved = await call(pbTok, "POST", "/v1/artifacts", {
      name: "dashboard.html",
      title: "Дашборд 10 МБ",
      mediaType: "text/html",
      content: html,
    });
    expect(saved.status).toBe(200);
    expect(saved.json).toMatchObject({ path: `artifacts/page-builder/${runId}/dashboard.html` });
  });

  it("perf-commonize-stage-1: двойной прогон миграций core/006 идемпотентен и создаёт 3 производственных индекса", async () => {
    await migrate(ADMIN_URL);
    await migrate(ADMIN_URL);
    const admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    try {
      const idx = await admin.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname = ANY($1::text[])`,
        [["idx_artifacts_space_file", "idx_thread_mentions_user_space", "idx_space_outbox_tenant_pending", "idx_files_space_quota"]],
      );
      expect(idx.rows.map((r) => r.indexname).sort()).toEqual([
        "idx_artifacts_space_file",
        "idx_files_space_quota",
        "idx_space_outbox_tenant_pending",
        "idx_thread_mentions_user_space",
      ]);
    } finally {
      await admin.end();
    }
  });
});

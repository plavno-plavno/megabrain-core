import { createHash, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { TokenVerifier } from "@megabrain/auth";
import { startStub, type RunningStub } from "@megabrain/cortex-stub";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildSpaceServer, purgeExpiredInbox } from "./server.js";
import { migrate, ObjectStore, SpaceDb } from "./store.js";

// Задачи 11.1–11.10 на стенде: Postgres с защитой строк, SeaweedFS с версиями, токены заглушки cortex.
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
  // Пользователи заглушки; уникальный префикс путей отделяет прогоны теста друг от друга.
  const A = "user:42";
  const B = "user:7";

  const runToken = async (userId: string, agentId: string, version: number, runId = `run-${randomUUID().slice(0, 8)}`) => {
    const res = await fetch(`${stub.baseUrl}/internal/v1/runs`, {
      method: "POST",
      headers: { authorization: `Bearer ${stub.technicalToken}`, "content-type": "application/json" },
      body: JSON.stringify({ runId, userId, agentId, version }),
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
    await migrate(ADMIN_URL);
    stub = await startStub((c) => {
      for (const u of [A, B]) (c.users[u] as { canRun: string[] }).canRun = ["harness", "supplier-monitor"];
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
    // Тот же агент, запущенный другим пользователем, грант первого не видит.
    const otherUser = await runToken(B, "supplier-monitor", 7);
    expect((await call(otherUser.token, "POST", "/v1/files/read", { path: `inbox/${tag}/g-offer.pdf` })).status).toBe(404);
    // Запуск завершён — гранты погашены.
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
    // Ответ устройства потерян, вызов повторён: та же загрузка, та же запись каталога.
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
});

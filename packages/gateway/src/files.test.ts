import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServerMessage } from "@megabrain/contracts";
import type { SessionTokenClaims } from "@megabrain/contracts/cortex";
import { ClientConnection, type ConnectionDeps } from "./connection.js";
import { FilesError, SpaceFiles, safeFileName, type FilesPort } from "./space-files.js";

const claims = { tenant: "acme", sub: "user:2", exp: Math.floor(Date.now() / 1000) + 3600 } as unknown as SessionTokenClaims;

function connect(files?: FilesPort, runtime: Partial<ConnectionDeps["runtime"]> = {}) {
  const sent: ServerMessage[] = [];
  const deps = { runtime: { sendUserMessage: vi.fn(async () => true), ...runtime }, gatewayId: "gw", ...(files ? { files } : {}) } as unknown as ConnectionDeps;
  const conn = new ClientConnection({ send: (m) => sent.push(m), close: () => undefined }, claims, deps);
  return { conn, sent, deps };
}

const file = { path: "inbox/offer.pdf", size: 3, mediaType: "application/pdf", createdAt: "2026-12-09T10:00:00.000Z", author: { user: "user:2" } };

function fakeFiles(): FilesPort & { calls: unknown[][] } {
  const calls: unknown[][] = [];
  return {
    calls,
    list: async (...a) => (calls.push(["list", ...a]), [file]),
    beginUpload: async (...a) => (calls.push(["begin", ...a]), { uploadId: "u1", url: "http://s3/put", targetPath: "inbox/offer.pdf", expiresAt: "2026-12-09T10:10:00.000Z", maxBytes: 100 }),
    confirmUpload: async (...a) => (calls.push(["confirm", ...a]), file),
    downloadUrl: async (...a) => (calls.push(["download", ...a]), { url: "http://s3/get", expiresAt: "2026-12-09T10:05:00.000Z" }),
    deleteFile: async (...a) => void calls.push(["delete", ...a]),
  };
}

afterEach(() => vi.restoreAllMocks());

describe("client-gateway: Файлы пространства в клиенте", () => {
  it("client-gateway: Удаление файла — владелец из токена, ответ files.deleted с тем же requestId", async () => {
    const files = fakeFiles();
    const { conn, sent } = connect(files);
    await conn.onMessage(JSON.stringify({ type: "files.delete", requestId: "d1", path: "inbox/offer.pdf" }));
    expect(files.calls[0]).toEqual(["delete", "acme", "user:2", "inbox/offer.pdf"]);
    expect(sent).toEqual([{ type: "files.deleted", requestId: "d1", path: "inbox/offer.pdf" }]);
    await conn.dispose();
  });

  it("SpaceFiles.deleteFile: файл и его текст для агента; служебный раздел недоступен", async () => {
    const calls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      calls.push(`${init?.method} ${String(url).replace("http://space", "")}`);
      return String(url).includes(".derived") ? new Response(JSON.stringify({ code: "not_found", message: "file not found" }), { status: 404 }) : new Response(JSON.stringify({ deleted: true }), { status: 200 });
    });
    const sf = new SpaceFiles("http://space", async () => "tok");
    await sf.deleteFile("acme", "user:2", "inbox/offer.pdf");
    expect(calls).toEqual(["DELETE /v1/files?path=inbox%2Foffer.pdf", "DELETE /v1/files?path=.derived%2Finbox%2Foffer.pdf.txt"]);
    await expect(sf.deleteFile("acme", "user:2", ".derived/inbox/offer.pdf.txt")).rejects.toMatchObject({ code: "not_found" });
  });

  it("client-gateway: Список файлов владельца — владелец из токена соединения, ответ с тем же requestId", async () => {
    const files = fakeFiles();
    const { conn, sent } = connect(files);
    await conn.onMessage(JSON.stringify({ type: "files.list", requestId: "r1", prefix: "inbox/" }));
    expect(files.calls[0]).toEqual(["list", "acme", "user:2", "inbox/"]);
    expect(sent).toEqual([{ type: "files.listing", requestId: "r1", files: [file] }]);
    await conn.dispose();
  });

  it("client-gateway: Загрузка файла пользователем — ссылка, подтверждение, извлечённый текст", async () => {
    const files = fakeFiles();
    const { conn, sent } = connect(files);
    await conn.onMessage(JSON.stringify({ type: "files.upload", requestId: "r2", name: "offer.pdf", size: 3, mediaType: "application/pdf" }));
    expect(sent[0]).toMatchObject({ type: "files.upload.ready", requestId: "r2", uploadId: "u1", url: "http://s3/put", targetPath: "inbox/offer.pdf" });
    const sha256 = "a".repeat(64);
    await conn.onMessage(JSON.stringify({ type: "files.upload.confirm", requestId: "r3", uploadId: "u1", size: 3, sha256, text: "Коммерческое предложение" }));
    expect(files.calls[1]).toEqual(["confirm", "acme", "user:2", { uploadId: "u1", size: 3, sha256, text: "Коммерческое предложение" }]);
    expect(sent[1]).toEqual({ type: "files.uploaded", requestId: "r3", file });
    await conn.dispose();
  });

  it("client-gateway: Файл не найден — error с ref = requestId", async () => {
    const files = fakeFiles();
    files.downloadUrl = async () => {
      throw new FilesError("not_found", "file not found");
    };
    const { conn, sent } = connect(files);
    await conn.onMessage(JSON.stringify({ type: "files.download", requestId: "r4", path: "inbox/none.pdf" }));
    expect(sent).toEqual([{ type: "error", code: "not_found", message: "file not found", ref: "r4" }]);
    await conn.dispose();
  });

  it("client-gateway: Space-сервис не настроен — unavailable, соединение открыто", async () => {
    const { conn, sent } = connect();
    await conn.onMessage(JSON.stringify({ type: "files.list", requestId: "r5" }));
    expect(sent[0]).toMatchObject({ type: "error", code: "unavailable", ref: "r5" });
    await conn.dispose();
  });

  it("client-gateway: Реплика с вложениями — пути уходят harness'у", async () => {
    const { conn, deps } = connect(fakeFiles());
    await conn.onMessage(JSON.stringify({ type: "user.message", clientMessageId: "m1", text: "Что в файле?", attachments: ["inbox/offer.pdf"] }));
    expect(deps.runtime.sendUserMessage).toHaveBeenCalledWith("acme", "user:2", { clientMessageId: "m1", text: "Что в файле?", attachments: ["inbox/offer.pdf"] });
    await conn.dispose();
  });
});

describe("SpaceFiles", () => {
  const token = async () => "harness-token";
  const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  it("загрузка идёт в inbox/ под именем без пути, с токеном harness'а и ключом повтора от requestId", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(ok({ uploadId: "u1", url: "http://s3/put", expiresAt: "x", maxBytes: 10 }));
    const sf = new SpaceFiles("http://space", token);
    const r = await sf.beginUpload("acme", "user:2", { requestId: "r1", name: "../../etc/Отчёт.pdf", size: 3 });
    expect(r.targetPath).toBe("inbox/Отчёт.pdf");
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://space/v1/uploads");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer harness-token");
    expect(JSON.parse(init.body as string)).toEqual({ targetPath: "inbox/Отчёт.pdf", maxBytes: 100 * 1024 * 1024, idempotencyKey: "client/acme/user:2/r1" });
  });

  it("файл больше предела отклоняется до обращения к Space", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch");
    const sf = new SpaceFiles("http://space", token, { maxUploadBytes: 10 });
    await expect(sf.beginUpload("acme", "user:2", { requestId: "r1", name: "big.bin", size: 11 })).rejects.toMatchObject({ code: "conflict" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("user-space: Текст документа из клиента — PDF с текстом пишет .derived/{путь}.txt, текстовый файл — нет", async () => {
    const entry = { ...file, sha256: "a".repeat(64), versionId: "v", sources: [] };
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => ok(entry));
    const sf = new SpaceFiles("http://space", token);
    await sf.confirmUpload("acme", "user:2", { uploadId: "u1", size: 3, sha256: "a".repeat(64), text: "текст" });
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual(["http://space/v1/uploads/u1/confirm", "http://space/v1/files/write"]);
    expect(JSON.parse((fetchMock.mock.calls[1]?.[1] as RequestInit).body as string)).toMatchObject({ path: ".derived/inbox/offer.pdf.txt", content: "текст" });

    fetchMock.mockClear();
    fetchMock.mockImplementation(async () => ok({ ...entry, path: "inbox/a.txt" }));
    await sf.confirmUpload("acme", "user:2", { uploadId: "u2", size: 3, sha256: "a".repeat(64), text: "текст" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("client-gateway: Служебный раздел скрыт от клиента", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(ok({ entries: [{ ...file }, { ...file, path: ".derived/inbox/offer.pdf.txt" }] }));
    const sf = new SpaceFiles("http://space", token);
    expect((await sf.list("acme", "user:2")).map((f) => f.path)).toEqual(["inbox/offer.pdf"]);
    await expect(sf.downloadUrl("acme", "user:2", ".derived/inbox/offer.pdf.txt")).rejects.toMatchObject({ code: "not_found" });
    await expect(sf.list("acme", "user:2", ".derived/")).rejects.toMatchObject({ code: "invalid_message" });
  });

  it("ответы Space переводятся в коды протокола", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(ok({ code: "quota_exceeded", message: "space quota would be exceeded" }, 413));
    const sf = new SpaceFiles("http://space", token);
    await expect(sf.beginUpload("acme", "user:2", { requestId: "r", name: "a.pdf", size: 1 })).rejects.toMatchObject({ code: "conflict", message: expect.stringContaining("quota_exceeded") });
  });

  it("safeFileName убирает путь и управляющие символы", () => {
    expect(safeFileName("C:\\Users\\a\\Договор.docx")).toBe("Договор.docx");
    expect(() => safeFileName("dir/")).toThrow(FilesError);
    expect(() => safeFileName("..")).toThrow(FilesError);
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServerMessage } from "@megabrain/contracts";
import type { SessionTokenClaims } from "@megabrain/contracts/cortex";
import { MemorySpaceActivityBus } from "@megabrain/stream";
import { ClientConnection, type ConnectionDeps } from "./connection.js";
import { classifyWsMessageLane, WsMessageDispatcher } from "./server.js";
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
    writeFile: async (...a) => (calls.push(["write", ...a]), file),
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

  it("передаёт исходный тред файла из Space клиенту", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(ok({ entries: [{ ...file, originThreadId: "th_1" }] }));
    const sf = new SpaceFiles("http://space", token, { spaceToken: token });
    expect(await sf.list("acme", "user:2", "inbox/", "spc_1")).toMatchObject([{ originThreadId: "th_1" }]);
  });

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

  it("collaborative-spaces: SpaceFiles с spaceId использует spaceToken, отдельный idempotencyKey и pinArtifact", async () => {
    const calls: { url: string; auth: string; body?: unknown }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const headers = init?.headers as Record<string, string>;
      const body = init?.body ? JSON.parse(init.body as string) : undefined;
      calls.push({ url: String(url), auth: headers.authorization ?? "", body });
      if (String(url).endsWith("/v1/uploads")) {
        return ok({ uploadId: "u-spc", url: "http://s3/spc-put", expiresAt: "x", maxBytes: 100 });
      }
      return ok({
        id: "art-1",
        path: "artifacts/summary.md",
        pinned: true,
        pinnedBy: "user:2",
        pinnedAt: "2026-12-10T10:00:00.000Z",
        threadId: "thr_1",
        tags: ["final"],
      });
    });

    const sf = new SpaceFiles("http://space", token, {
      spaceToken: async (_tenant, spaceId, userId) => `space-tok:${spaceId}:${userId}`,
    });
    await sf.beginUpload("acme", "user:2", { requestId: "req-1", name: "brief.pdf", size: 5, spaceId: "spc_1" });
    expect(calls[0]).toMatchObject({
      url: "http://space/v1/uploads",
      auth: "Bearer space-tok:spc_1:user:2",
      body: { targetPath: "inbox/brief.pdf", idempotencyKey: "client/acme/spc_1/user:2/req-1" },
    });

    const pinned = await sf.pinArtifact("acme", "user:2", {
      spaceId: "spc_1",
      artifactId: "art-1",
      pinned: true,
      tags: ["final"],
    });
    expect(calls[1]).toMatchObject({
      url: "http://space/v1/artifacts/art-1/pin",
      auth: "Bearer space-tok:spc_1:user:2",
      body: { pinned: true, tags: ["final"] },
    });
    expect(pinned).toEqual({
      artifactId: "art-1",
      pinned: true,
      pinnedBy: "user:2",
      pinnedAt: "2026-12-10T10:00:00.000Z",
      tags: ["final"],
    });
  });

  it("collaborative-spaces: ClientConnection блокирует запись в Space для viewer и разрешает для editor", async () => {
    const files = {
      ...fakeFiles(),
      pinArtifact: vi.fn(async () => ({
        artifactId: "art-1",
        pinned: true,
        pinnedBy: "user:2",
        pinnedAt: "2026-12-10T10:00:00.000Z",
        tags: ["q4"],
      })),
    };
    let role: "viewer" | "editor" = "viewer";
    const sent: ServerMessage[] = [];
    const deps = {
      runtime: { sendUserMessage: vi.fn(async () => true) },
      gatewayId: "gw",
      files,
      spaceAccess: {
        getMember: vi.fn(async (_t: string, spaceId: string, userId: string) => ({
          spaceId,
          userId,
          role,
          spaceToken: "tok",
        })),
        invalidate: vi.fn(async () => undefined),
      },
    } as unknown as ConnectionDeps;
    const conn = new ClientConnection({ send: (m) => sent.push(m), close: () => undefined }, claims, deps);

    await conn.onMessage(JSON.stringify({ type: "files.upload", requestId: "r-up", spaceId: "spc_1", name: "a.txt", size: 2 }));
    await conn.onMessage(JSON.stringify({ type: "files.write", requestId: "r-wr", spaceId: "spc_1", path: "docs/a.md", content: "hi" }));
    await conn.onMessage(JSON.stringify({ type: "artifacts.pin", requestId: "r-pin", spaceId: "spc_1", artifactId: "art-1", pinned: true }));
    expect(sent).toEqual([
      { type: "error", code: "forbidden", message: "viewer role is read-only", ref: "r-up" },
      { type: "error", code: "forbidden", message: "viewer role is read-only", ref: "r-wr" },
      { type: "error", code: "forbidden", message: "viewer role is read-only", ref: "r-pin" },
    ]);

    await conn.onMessage(JSON.stringify({ type: "files.list", requestId: "r-list", spaceId: "spc_1" }));
    expect(sent[3]).toEqual({ type: "files.listing", requestId: "r-list", files: [file] });

    role = "editor";
    await conn.onMessage(JSON.stringify({ type: "files.write", requestId: "r-wr-ok", spaceId: "spc_1", path: "docs/a.md", content: "hi", mediaType: "text/markdown" }));
    expect(sent[4]).toEqual({ type: "files.written", requestId: "r-wr-ok", file });
    await conn.onMessage(JSON.stringify({ type: "artifacts.pin", requestId: "r-pin-ok", spaceId: "spc_1", artifactId: "art-1", pinned: true, tags: ["q4"] }));
    expect(sent[5]).toEqual({
      type: "artifact.pinned",
      requestId: "r-pin-ok",
      spaceId: "spc_1",
      artifactId: "art-1",
      pinned: true,
      pinnedBy: "user:2",
      pinnedAt: "2026-12-10T10:00:00.000Z",
      tags: ["q4"],
    });
    await conn.dispose();
  });

  it("SpaceFiles.writeFile отправляет POST /v1/files/write со spaceToken и проверяет раздел", async () => {
    const calls: { url: string; auth: string; body?: unknown }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const headers = init?.headers as Record<string, string>;
      calls.push({ url: String(url), auth: headers.authorization ?? "", body: init?.body ? JSON.parse(init.body as string) : undefined });
      return ok(file);
    });
    const sf = new SpaceFiles("http://space", async () => "harness-tok", {
      spaceToken: async (_tenant, spaceId, userId) => `space-tok:${spaceId}:${userId}`,
    });
    await expect(sf.writeFile("acme", "user:2", { path: ".derived/bad.txt", content: "x", spaceId: "spc_1" })).rejects.toMatchObject({ code: "invalid_message" });
    const written = await sf.writeFile("acme", "user:2", { path: "docs/plan.md", content: "# План", mediaType: "text/markdown", spaceId: "spc_1" });
    expect(written).toEqual(file);
    expect(calls).toEqual([
      {
        url: "http://space/v1/files/write",
        auth: "Bearer space-tok:spc_1:user:2",
        body: { path: "docs/plan.md", content: "# План", mediaType: "text/markdown", sources: [] },
      },
    ]);
  });

  it("docx-editor: files.write пробрасывает encoding/expectedSha256, возвращает sha256 и маппит 409 conflict без разрыва соединения", async () => {
    const newSha = "c".repeat(64);
    const oldSha = "b".repeat(64);
    const b64 = Buffer.from("PK\x03\x04docx").toString("base64");
    const calls: unknown[] = [];

    let conflictMode = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      calls.push(init?.body ? JSON.parse(init.body as string) : undefined);
      if (conflictMode) {
        return ok({ code: "conflict", message: "file was modified concurrently", currentSha256: newSha }, 409);
      }
      return ok({ ...file, path: "docs/memo.docx", sha256: newSha });
    });

    const sf = new SpaceFiles("http://space", async () => "harness-tok");
    let closed = false;
    const sent: ServerMessage[] = [];
    const deps = {
      runtime: { sendUserMessage: vi.fn(async () => true) },
      gatewayId: "gw",
      files: sf,
    } as unknown as ConnectionDeps;
    const conn = new ClientConnection({ send: (m) => sent.push(m), close: () => { closed = true; } }, claims, deps);

    await conn.onMessage(
      JSON.stringify({
        type: "files.write",
        requestId: "req-docx-1",
        path: "docs/memo.docx",
        content: b64,
        encoding: "base64",
        mediaType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        expectedSha256: oldSha,
      }),
    );

    expect(calls[0]).toEqual({
      path: "docs/memo.docx",
      content: b64,
      encoding: "base64",
      mediaType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      expectedSha256: oldSha,
      sources: [],
    });
    expect(sent[0]).toMatchObject({
      type: "files.written",
      requestId: "req-docx-1",
      file: { path: "docs/memo.docx", sha256: newSha },
    });

    // Now simulate HTTP 409 conflict from Space: connection must stay open and emit error { code: "conflict", ref: requestId }
    conflictMode = true;
    await conn.onMessage(
      JSON.stringify({
        type: "files.write",
        requestId: "req-docx-conflict",
        path: "docs/memo.docx",
        content: b64,
        encoding: "base64",
        expectedSha256: oldSha,
      }),
    );
    expect(closed).toBe(false);
    expect(sent[1]).toMatchObject({
      type: "error",
      code: "conflict",
      ref: "req-docx-conflict",
      message: expect.stringContaining(newSha),
    });

    // Verify list and confirmUpload propagate sha256 too
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(ok({ entries: [{ ...file, sha256: newSha, indexStatus: "ready" }] }));
    const listed = await sf.list("acme", "user:2");
    expect(listed[0]?.sha256).toBe(newSha);
    expect(listed[0]?.indexStatus).toBe("ready");

    await conn.dispose();
  });

  it("space-context-stage-1: пробрасывает originThreadId, обрабатывает context.blocks и пушит context.indexing через SpaceActivityBus", async () => {
    const spaceCalls: Array<{ url: string; body: unknown }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      spaceCalls.push({ url, body });
      if (url.endsWith("/v1/uploads")) {
        return ok({ uploadId: "u-ctx", url: "http://s3/put", expiresAt: "2026-12-13T10:10:00.000Z", maxBytes: 1000 });
      }
      if (url.endsWith("/v1/context/blocks")) {
        return ok({
          path: "inbox/contract.pdf",
          mediaType: "application/pdf",
          totalPages: 2,
          blocks: [
            { blockIndex: 0, parentId: "page:1", sectionPath: "Стр. 1", text: "Страница 1", anchor: { kind: "pdf", page: 1 } },
            { blockIndex: 1, parentId: "page:2", sectionPath: "Стр. 2", text: "Скидка 7%", anchor: { kind: "pdf", page: 2 } },
          ],
        });
      }
      return ok({ ...file, indexStatus: "queued" });
    });

    const sf = new SpaceFiles("http://space", async () => "htok", { spaceToken: async () => "stok" });
    const spaceActivity = new MemorySpaceActivityBus();
    const sent: ServerMessage[] = [];
    const conn = new ClientConnection(
      { send: (m) => sent.push(m), close: () => undefined },
      claims,
      {
        runtime: { sendUserMessage: vi.fn(async () => true) },
        gatewayId: "gw",
        files: sf,
        spaceActivity,
        listUserSpaces: async () => ["spc_1"],
        spaceAccess: {
          getMember: async () => ({ role: "editor", spaceToken: "stok" }),
          invalidateSpace: () => undefined,
          invalidateUser: () => undefined,
        },
      } as unknown as ConnectionDeps,
    );

    // Trigger space activity subscriptions via client.hello
    await conn.onMessage(JSON.stringify({ type: "client.hello", protocol: 1, deviceId: "dev-1", capabilities: [], roots: [] }));
    await new Promise((r) => setTimeout(r, 10));

    // Upload with originThreadId
    await conn.onMessage(
      JSON.stringify({
        type: "files.upload",
        requestId: "r-up-ctx",
        spaceId: "spc_1",
        originThreadId: "pricing",
        name: "contract.pdf",
        size: 120,
      }),
    );
    expect(spaceCalls.find((c) => c.url.endsWith("/v1/uploads"))?.body).toMatchObject({
      targetPath: "inbox/contract.pdf",
      originThreadId: "pricing",
    });

    // context.blocks RPC
    await conn.onMessage(
      JSON.stringify({
        type: "context.blocks",
        requestId: "r-blocks-1",
        spaceId: "spc_1",
        path: "inbox/contract.pdf",
      }),
    );
    expect(sent).toContainEqual(
      expect.objectContaining({
        type: "context.blocks.result",
        requestId: "r-blocks-1",
        path: "inbox/contract.pdf",
        totalPages: 2,
      }),
    );

    // context.indexing push via SpaceActivityBus
    await spaceActivity.publish("acme", "spc_1", {
      type: "context.indexing",
      spaceId: "spc_1",
      path: "inbox/contract.pdf",
      status: "ready",
    });
    expect(sent).toContainEqual({
      type: "context.indexing",
      spaceId: "spc_1",
      path: "inbox/contract.pdf",
      status: "ready",
    });

    await conn.dispose();
  });

  it("proxies contexts.* WS messages, forwards sourceScope/versionId in context.blocks, and rejects sharing into a foreign Space", async () => {
    const spaceCalls: Array<{ method: string; url: string; body?: unknown }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const u = String(url).replace("http://space", "");
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      spaceCalls.push({ method: init?.method ?? "GET", url: u, body });
      if (u.startsWith("/v1/contexts/active")) {
        return new Response(
          JSON.stringify({
            items: [{ kind: "space", id: "shared:spc_a", label: "Space A" }],
            hasDepartmentContext: false,
            hasCompanyContext: false,
          }),
          { status: 200 },
        );
      }
      if (u === "/v1/contexts" && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            context: {
              id: "ctx_1",
              level: "space",
              scopeId: "shared:spc_a",
              spaceId: "spc_a",
              name: "Тендер",
              description: "",
              isDefault: false,
              verified: false,
              memberCount: 1,
              shareCount: 0,
              createdBy: "user:2",
              updatedAt: "2026-12-15T00:00:00Z",
              members: [],
              shares: [],
              readOnly: false,
            },
          }),
          { status: 200 },
        );
      }
      if (u === "/v1/contexts/ctx_1/shares" && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            share: {
              id: "csh_1",
              contextId: "ctx_1",
              mode: "snapshot",
              snapshotId: "csn_1",
              targetType: "space",
              targetId: "spc_b",
              permissions: ["search", "read"],
              canReshare: false,
              grantedBy: "user:2",
              createdAt: "2026-12-15T00:00:00Z",
            },
          }),
          { status: 200 },
        );
      }
      if (u === "/v1/contexts/ctx_1/shares/csh_1" && init?.method === "DELETE") {
        return new Response(JSON.stringify({ contextId: "ctx_1", shareId: "csh_1", revoked: true }), { status: 200 });
      }
      if (u === "/v1/context/blocks") {
        return new Response(JSON.stringify({ path: "docs/offer.pdf", mediaType: "application/pdf", totalPages: 1, blocks: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ contexts: [] }), { status: 200 });
    });

    const sf = new SpaceFiles("http://space", async () => "harness-tok", { spaceToken: async () => "space-tok" });
    const sent: ServerMessage[] = [];
    const membership: Record<string, { role: "owner" | "editor" | "viewer" } | undefined> = {
      spc_a: { role: "editor" },
      spc_b: { role: "viewer" },
      spc_viewer_only: { role: "viewer" },
    };
    const deps = {
      runtime: { sendUserMessage: vi.fn(async () => true) },
      gatewayId: "gw",
      files: sf,
      spaceAccess: {
        getMember: async (_t: string, spaceId: string) => membership[spaceId],
      },
    } as unknown as ConnectionDeps;
    const conn = new ClientConnection({ send: (m) => sent.push(m), close: () => undefined }, claims, deps);

    await conn.onMessage(JSON.stringify({ type: "contexts.active", requestId: "c-act", spaceId: "spc_a", threadId: "pricing" }));
    expect(sent).toContainEqual(
      expect.objectContaining({ type: "contexts.active.result", requestId: "c-act", hasDepartmentContext: false }),
    );

    await conn.onMessage(JSON.stringify({ type: "contexts.create", requestId: "c-new", spaceId: "spc_a", name: "Тендер" }));
    expect(sent).toContainEqual(expect.objectContaining({ type: "contexts.created", requestId: "c-new" }));

    // Viewer cannot create a named context in a Space where they are read-only
    await conn.onMessage(JSON.stringify({ type: "contexts.create", requestId: "c-view", spaceId: "spc_viewer_only", name: "No" }));
    expect(sent).toContainEqual(expect.objectContaining({ type: "error", code: "forbidden", ref: "c-view" }));

    // Sharing to a foreign Space where the caller is NOT a member is rejected with forbidden BEFORE hitting Space HTTP
    const callsBeforeForeign = spaceCalls.length;
    await conn.onMessage(
      JSON.stringify({
        type: "contexts.share",
        requestId: "c-foreign",
        spaceId: "spc_a",
        contextId: "ctx_1",
        mode: "snapshot",
        targetType: "space",
        targetId: "spc_foreign",
      }),
    );
    expect(sent).toContainEqual(expect.objectContaining({ type: "error", code: "forbidden", ref: "c-foreign" }));
    expect(spaceCalls.length).toBe(callsBeforeForeign);

    // Sharing to Space B (where caller IS a member) succeeds
    await conn.onMessage(
      JSON.stringify({
        type: "contexts.share",
        requestId: "c-ok",
        spaceId: "spc_a",
        contextId: "ctx_1",
        mode: "snapshot",
        targetType: "space",
        targetId: "spc_b",
      }),
    );
    expect(sent).toContainEqual(expect.objectContaining({ type: "contexts.shared", requestId: "c-ok" }));

    // Revoking share succeeds
    await conn.onMessage(
      JSON.stringify({ type: "contexts.share.revoke", requestId: "c-rev", spaceId: "spc_a", contextId: "ctx_1", shareId: "csh_1" }),
    );
    expect(sent).toContainEqual({ type: "contexts.share.revoked", requestId: "c-rev", contextId: "ctx_1", shareId: "csh_1" });

    // context.blocks forwards sourceScope and versionId
    await conn.onMessage(
      JSON.stringify({
        type: "context.blocks",
        requestId: "c-blk",
        spaceId: "spc_b",
        path: "docs/offer.pdf",
        sourceScope: "shared:spc_a",
        versionId: "v1",
      }),
    );
    expect(spaceCalls.find((c) => c.url === "/v1/context/blocks")?.body).toMatchObject({
      path: "docs/offer.pdf",
      sourceScope: "shared:spc_a",
      versionId: "v1",
    });

    await conn.dispose();
  });

  it("space-context-stage-4: обрабатывает context.table -> context.table.result с проверкой членства в Space", async () => {
    const spaceCalls: Array<{ url: string; body: unknown }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input)).pathname;
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      spaceCalls.push({ url, body });
      if (url === "/v1/context/table") {
        return ok({
          path: "docs/sales.xlsx",
          format: "xlsx",
          sheets: [
            {
              name: "Продажи",
              columns: ["Region", "Amount"],
              rows: [{ Region: "Север", Amount: 100 }],
              totalRows: 1,
              truncated: false,
            },
          ],
        });
      }
      return ok({});
    });

    const sf = new SpaceFiles("http://space", async () => "htok", { spaceToken: async () => "stok" });
    const sent: ServerMessage[] = [];
    const conn = new ClientConnection(
      { send: (m) => sent.push(m), close: () => undefined },
      claims,
      {
        runtime: { sendUserMessage: vi.fn(async () => true) },
        gatewayId: "gw",
        files: sf,
        spaceAccess: {
          getMember: async (_t: string, spaceId: string) =>
            spaceId === "spc_b" ? { role: "viewer", spaceToken: "stok" } : null,
          invalidateSpace: () => undefined,
          invalidateUser: () => undefined,
        },
      } as unknown as ConnectionDeps,
    );

    // Allowed space member -> context.table.result
    await conn.onMessage(
      JSON.stringify({
        type: "context.table",
        requestId: "tbl-1",
        spaceId: "spc_b",
        path: "docs/sales.xlsx",
        sourceScope: "shared:spc_a",
        versionId: "v1",
      }),
    );
    expect(sent).toContainEqual({
      type: "context.table.result",
      requestId: "tbl-1",
      path: "docs/sales.xlsx",
      format: "xlsx",
      sheets: [
        {
          name: "Продажи",
          columns: ["Region", "Amount"],
          rows: [{ Region: "Север", Amount: 100 }],
          totalRows: 1,
          truncated: false,
        },
      ],
    });
    expect(spaceCalls.find((c) => c.url === "/v1/context/table")?.body).toMatchObject({
      path: "docs/sales.xlsx",
      sourceScope: "shared:spc_a",
      versionId: "v1",
    });

    // Non-member space -> forbidden error before hitting Space API
    const callsBefore = spaceCalls.length;
    await conn.onMessage(
      JSON.stringify({
        type: "context.table",
        requestId: "tbl-denied",
        spaceId: "spc_foreign",
        path: "docs/sales.xlsx",
      }),
    );
    expect(sent).toContainEqual(expect.objectContaining({ type: "error", code: "forbidden", ref: "tbl-denied" }));
    expect(spaceCalls.length).toBe(callsBefore);

    await conn.dispose();
  });

  it("space-context-stage-5: запрещает contexts.share в department обычным ролям, разрешает кураторам и пробрасывает verified/sensitivity/expiresAt", async () => {
    const spaceCalls: Array<{ url: string; body: unknown }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input)).pathname;
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      spaceCalls.push({ url, body });
      if (url.endsWith("/shares")) {
        return ok({
          share: {
            id: "csh_1",
            contextId: "ctx_1",
            mode: "live",
            targetType: "department",
            targetId: "10",
            permissions: ["search", "read"],
            canReshare: false,
            grantedBy: "user:2",
            createdAt: "2026-12-17T00:00:00.000Z",
          },
        });
      }
      if (url === "/v1/context/blocks") {
        return ok({
          path: "docs/policy.md",
          mediaType: "text/markdown",
          blocks: [{ blockIndex: 0, parentId: "p1", sectionPath: "1", text: "Текст", anchor: { kind: "doc", heading: "1" } }],
          verified: true,
          sensitivity: "internal",
          expiresAt: "2027-06-01T00:00:00.000Z",
        });
      }
      return ok({});
    });

    const sf = new SpaceFiles("http://space", async () => "htok", { spaceToken: async () => "stok" });

    // Regular employee -> forbidden when sharing to department
    const employeeSent: ServerMessage[] = [];
    const employeeConn = new ClientConnection(
      { send: (m) => employeeSent.push(m), close: () => undefined },
      { ...claims, roles: ["employee"] },
      {
        runtime: { sendUserMessage: vi.fn(async () => true) },
        gatewayId: "gw",
        files: sf,
      } as unknown as ConnectionDeps,
    );
    await employeeConn.onMessage(
      JSON.stringify({
        type: "contexts.share",
        requestId: "sh-emp-denied",
        contextId: "ctx_1",
        mode: "live",
        targetType: "department",
        targetId: "10",
      }),
    );
    expect(employeeSent).toContainEqual(expect.objectContaining({ type: "error", code: "forbidden", ref: "sh-emp-denied" }));
    expect(spaceCalls).toHaveLength(0);
    await employeeConn.dispose();

    // context-curator -> allowed to share to department + context.blocks forwards verified/sensitivity/expiresAt
    const curatorSent: ServerMessage[] = [];
    const curatorConn = new ClientConnection(
      { send: (m) => curatorSent.push(m), close: () => undefined },
      { ...claims, roles: ["employee", "context-curator"] },
      {
        runtime: { sendUserMessage: vi.fn(async () => true) },
        gatewayId: "gw",
        files: sf,
      } as unknown as ConnectionDeps,
    );
    await curatorConn.onMessage(
      JSON.stringify({
        type: "contexts.share",
        requestId: "sh-cur-ok",
        contextId: "ctx_1",
        mode: "live",
        targetType: "department",
        targetId: "10",
      }),
    );
    expect(curatorSent).toContainEqual(expect.objectContaining({ type: "contexts.shared", requestId: "sh-cur-ok" }));

    await curatorConn.onMessage(
      JSON.stringify({
        type: "context.blocks",
        requestId: "blk-meta",
        path: "docs/policy.md",
        sourceScope: "company:acme",
      }),
    );
    expect(curatorSent).toContainEqual(
      expect.objectContaining({
        type: "context.blocks.result",
        requestId: "blk-meta",
        verified: true,
        sensitivity: "internal",
        expiresAt: "2027-06-01T00:00:00.000Z",
      }),
    );
    await curatorConn.dispose();
  });
});

describe("gateway dual-lane WebSocket dispatcher (perf-commonize-stage-2, Task 1.3)", () => {
  it("обрабатывает user.message и approval.decision без ожидания медленных context.table/search.query, сохраняя FIFO и лимит параллелизма чтений", async () => {
    expect(classifyWsMessageLane(JSON.stringify({ type: "context.table" }))).toBe("read");
    expect(classifyWsMessageLane(JSON.stringify({ type: "search.query" }))).toBe("read");
    expect(classifyWsMessageLane(JSON.stringify({ type: "context.blocks" }))).toBe("read");
    expect(classifyWsMessageLane(JSON.stringify({ type: "files.list" }))).toBe("read");
    expect(classifyWsMessageLane(JSON.stringify({ type: "user.message" }))).toBe("ordered");
    expect(classifyWsMessageLane(JSON.stringify({ type: "approval.decision" }))).toBe("ordered");
    expect(classifyWsMessageLane(JSON.stringify({ type: "task.cancel" }))).toBe("ordered");
    expect(classifyWsMessageLane("not-json")).toBe("ordered");

    const order: string[] = [];
    let releaseSlowTable!: () => void;
    const slowTableGate = new Promise<void>((resolve) => {
      releaseSlowTable = resolve;
    });

    let activeReads = 0;
    let peakReads = 0;

    const dispatcher = new WsMessageDispatcher(async (raw) => {
      const msg = JSON.parse(raw) as { type: string; id: string };
      if (msg.type === "context.table" && msg.id === "slow-1") {
        activeReads += 1;
        peakReads = Math.max(peakReads, activeReads);
        order.push("start:slow-table");
        await slowTableGate;
        order.push("end:slow-table");
        activeReads -= 1;
        return;
      }
      if (msg.type === "search.query") {
        activeReads += 1;
        peakReads = Math.max(peakReads, activeReads);
        await new Promise((r) => setTimeout(r, 15));
        order.push(`read:${msg.id}`);
        activeReads -= 1;
        return;
      }
      // Ordered lane messages: ensure FIFO even with staggered delays
      order.push(`start:${msg.id}`);
      await new Promise((r) => setTimeout(r, msg.id === "chat-1" ? 20 : 5));
      order.push(`end:${msg.id}`);
    }, 3);

    // 1. Fire slow context.table, then immediately fire chat + approval -> both complete BEFORE slow-table finishes!
    const pSlow = dispatcher.dispatch(JSON.stringify({ type: "context.table", id: "slow-1" }));
    const pChat1 = dispatcher.dispatch(JSON.stringify({ type: "user.message", id: "chat-1" }));
    const pApproval = dispatcher.dispatch(JSON.stringify({ type: "approval.decision", id: "appr-1" }));
    const pChat2 = dispatcher.dispatch(JSON.stringify({ type: "user.message", id: "chat-2" }));

    await Promise.all([pChat1, pApproval, pChat2]);
    // Ordered messages must finish in strict FIFO order while slow-table is STILL in flight
    expect(order).toEqual([
      "start:slow-table",
      "start:chat-1",
      "end:chat-1",
      "start:appr-1",
      "end:appr-1",
      "start:chat-2",
      "end:chat-2",
    ]);

    // 2. Burst 7 search.query reads while slow-table still occupies 1 of 3 read slots -> peak concurrency <= 3
    const burst = Array.from({ length: 7 }, (_, i) =>
      dispatcher.dispatch(JSON.stringify({ type: "search.query", id: `q-${i}` })),
    );
    await new Promise((r) => setTimeout(r, 25));
    expect(peakReads).toBeLessThanOrEqual(3);
    releaseSlowTable();
    await Promise.all([pSlow, ...burst]);
    expect(peakReads).toBe(3);
    expect(order).toContain("end:slow-table");
  });
});

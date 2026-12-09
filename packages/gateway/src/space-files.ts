import type { SpaceFile } from "@megabrain/contracts";

/** Ошибка файловой операции с кодом протокола (`not_found`, `forbidden`, …) — уходит клиенту в `error`. */
export class FilesError extends Error {
  constructor(
    readonly code: "not_found" | "forbidden" | "invalid_message" | "conflict" | "unavailable",
    message: string,
  ) {
    super(message);
    this.name = "FilesError";
  }
}

/**
 * Файлы пространства владельца для клиента (спека `client-gateway`, «Файлы пространства в клиенте»).
 * Владелец берётся только из проверенного сессионного токена соединения, не из сообщения.
 */
export interface FilesPort {
  list(tenant: string, userId: string, prefix?: string): Promise<SpaceFile[]>;
  beginUpload(tenant: string, userId: string, req: { requestId: string; name: string; size: number }): Promise<{ uploadId: string; url: string; targetPath: string; expiresAt: string; maxBytes: number }>;
  confirmUpload(tenant: string, userId: string, req: { uploadId: string; size: number; sha256: string; text?: string }): Promise<SpaceFile>;
  downloadUrl(tenant: string, userId: string, path: string): Promise<{ url: string; expiresAt: string }>;
  /** Удалить файл владельца вместе с извлечённым текстом; прежние версии остаются в хранилище. */
  deleteFile(tenant: string, userId: string, path: string): Promise<void>;
}

/** Разделы, которые видит пользователь; `.derived/` служебный. */
const USER_SECTIONS = ["inbox/", "docs/", "artifacts/"];
/** Форматы, из которых клиент извлекает текст для агента. */
const BINARY_TEXT_TYPES = /\.(pdf|docx|xlsx)$/i;

/** Имя файла без пути и управляющих символов; пустое после очистки — ошибка. */
export function safeFileName(name: string): string {
  // eslint-disable-next-line no-control-regex -- управляющие символы и есть то, что вырезается
  const base = (name.split(/[\\/]/).pop() ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (!base || base === "." || base === "..") throw new FilesError("invalid_message", "file name is empty");
  return base.slice(0, 255);
}

/**
 * Реализация через Space-сервис: вызов идёт с токеном полномочий harness'а владельца (ключ — идентификатор
 * workflow harness'а), поэтому права проверяет сам Space, как и для инструментов агента.
 */
export class SpaceFiles implements FilesPort {
  constructor(
    private readonly baseUrl: string,
    private readonly harnessToken: (tenant: string, userId: string) => Promise<string>,
    private readonly opts: { maxUploadBytes?: number } = {},
  ) {}

  private async call<T>(tenant: string, userId: string, method: string, path: string, body?: unknown): Promise<T> {
    let token: string;
    try {
      token = await this.harnessToken(tenant, userId);
    } catch {
      throw new FilesError("unavailable", "personal agent is not provisioned yet");
    }
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    const json = text ? (JSON.parse(text) as unknown) : null;
    if (!res.ok) {
      const err = json as { code?: string; message?: string } | null;
      const msg = err?.message ?? `HTTP ${res.status}`;
      if (res.status === 404) throw new FilesError("not_found", msg);
      if (res.status === 403) throw new FilesError("forbidden", msg);
      if (res.status === 400) throw new FilesError("invalid_message", msg);
      if (res.status === 409 || res.status === 413) throw new FilesError("conflict", `${err?.code ?? "conflict"}: ${msg}`);
      throw new FilesError("unavailable", `space: ${msg}`);
    }
    return json as T;
  }

  async list(tenant: string, userId: string, prefix?: string): Promise<SpaceFile[]> {
    if (prefix && !USER_SECTIONS.some((s) => prefix.startsWith(s))) throw new FilesError("invalid_message", "prefix must start with inbox/, docs/ or artifacts/");
    const r = await this.call<{ entries: SpaceFile[] }>(tenant, userId, "GET", `/v1/files?prefix=${encodeURIComponent(prefix ?? "")}`);
    return r.entries
      .filter((e) => USER_SECTIONS.some((s) => e.path.startsWith(s)))
      .map((e) => ({ path: e.path, size: e.size, mediaType: e.mediaType, createdAt: e.createdAt, author: e.author }));
  }

  async beginUpload(tenant: string, userId: string, req: { requestId: string; name: string; size: number }) {
    const max = this.opts.maxUploadBytes ?? 100 * 1024 * 1024;
    if (req.size > max) throw new FilesError("conflict", `too_large: file is larger than ${max} bytes`);
    const targetPath = `inbox/${safeFileName(req.name)}`;
    const up = await this.call<{ uploadId: string; url: string; expiresAt: string; maxBytes: number }>(tenant, userId, "POST", "/v1/uploads", {
      targetPath,
      maxBytes: max,
      // Повтор того же запроса клиента — та же загрузка.
      idempotencyKey: `client/${tenant}/${userId}/${req.requestId}`,
    });
    return { ...up, targetPath };
  }

  async confirmUpload(tenant: string, userId: string, req: { uploadId: string; size: number; sha256: string; text?: string }): Promise<SpaceFile> {
    const e = await this.call<SpaceFile>(tenant, userId, "POST", `/v1/uploads/${encodeURIComponent(req.uploadId)}/confirm`, { size: req.size, sha256: req.sha256 });
    if (req.text && BINARY_TEXT_TYPES.test(e.path)) {
      // Извлечённый текст — рядом в служебном разделе: `space.read` отдаёт его вместо двоичного содержимого.
      await this.call(tenant, userId, "POST", "/v1/files/write", { path: `.derived/${e.path}.txt`, content: req.text, mediaType: "text/plain", sources: [e.path] });
    }
    return { path: e.path, size: e.size, mediaType: e.mediaType, createdAt: e.createdAt, author: e.author };
  }

  async downloadUrl(tenant: string, userId: string, path: string) {
    if (!USER_SECTIONS.some((s) => path.startsWith(s))) throw new FilesError("not_found", "file not found");
    return this.call<{ url: string; expiresAt: string }>(tenant, userId, "POST", "/v1/files/download-url", { path });
  }

  async deleteFile(tenant: string, userId: string, path: string): Promise<void> {
    if (!USER_SECTIONS.some((s) => path.startsWith(s))) throw new FilesError("not_found", "file not found");
    await this.call(tenant, userId, "DELETE", `/v1/files?path=${encodeURIComponent(path)}`);
    // Текст документа для агента удаляется вместе с файлом; его может и не быть.
    await this.call(tenant, userId, "DELETE", `/v1/files?path=${encodeURIComponent(`.derived/${path}.txt`)}`).catch((e: unknown) => {
      if (!(e instanceof FilesError && e.code === "not_found")) throw e;
    });
  }
}

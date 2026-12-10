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

export interface PinArtifactResult {
  readonly artifactId: string;
  readonly pinned: boolean;
  readonly pinnedBy: string | null;
  readonly pinnedAt: string | null;
  readonly tags: string[];
}

/**
 * Файлы пространства владельца или общего Space для клиента (спека `client-gateway`, `collaborative-spaces`).
 * Владелец берётся только из проверенного сессионного токена соединения, не из сообщения.
 */
export interface FilesPort {
  list(tenant: string, userId: string, prefix?: string, spaceId?: string): Promise<SpaceFile[]>;
  beginUpload(tenant: string, userId: string, req: { requestId: string; name: string; size: number; spaceId?: string }): Promise<{ uploadId: string; url: string; targetPath: string; expiresAt: string; maxBytes: number }>;
  confirmUpload(tenant: string, userId: string, req: { uploadId: string; size: number; sha256: string; text?: string; spaceId?: string }): Promise<SpaceFile>;
  downloadUrl(tenant: string, userId: string, path: string, spaceId?: string): Promise<{ url: string; expiresAt: string }>;
  /** Удалить файл вместе с извлечённым текстом; прежние версии остаются в хранилище. */
  deleteFile(tenant: string, userId: string, path: string, spaceId?: string): Promise<void>;
  /** Записать текстовый файл пространства (создаёт новую версию). */
  writeFile?(tenant: string, userId: string, req: { path: string; content: string; mediaType?: string; spaceId?: string }): Promise<SpaceFile>;
  /** Закрепить или открепить артефакт в пространстве. */
  pinArtifact?(tenant: string, userId: string, req: { spaceId: string; artifactId: string; pinned: boolean; tags?: string[] }): Promise<PinArtifactResult>;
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
 * Реализация через Space-сервис: для личных файлов — с токеном полномочий harness'а владельца,
 * для общих Space — с `spaceToken` участника от cortex.
 */
export class SpaceFiles implements FilesPort {
  constructor(
    private readonly baseUrl: string,
    private readonly harnessToken: (tenant: string, userId: string) => Promise<string>,
    private readonly opts: {
      maxUploadBytes?: number;
      spaceToken?: (tenant: string, spaceId: string, userId: string) => Promise<string>;
    } = {},
  ) {}

  private async call<T>(tenant: string, userId: string, method: string, path: string, body?: unknown, spaceId?: string): Promise<T> {
    let token: string;
    if (spaceId) {
      if (!this.opts.spaceToken) throw new FilesError("unavailable", "shared space access is not configured");
      try {
        token = await this.opts.spaceToken(tenant, spaceId, userId);
      } catch (e) {
        if (e instanceof FilesError) throw e;
        throw new FilesError("forbidden", "space access denied");
      }
    } else {
      try {
        token = await this.harnessToken(tenant, userId);
      } catch {
        throw new FilesError("unavailable", "personal agent is not provisioned yet");
      }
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

  async list(tenant: string, userId: string, prefix?: string, spaceId?: string): Promise<SpaceFile[]> {
    if (prefix && !USER_SECTIONS.some((s) => prefix.startsWith(s))) throw new FilesError("invalid_message", "prefix must start with inbox/, docs/ or artifacts/");
    const r = await this.call<{ entries: SpaceFile[] }>(tenant, userId, "GET", `/v1/files?prefix=${encodeURIComponent(prefix ?? "")}`, undefined, spaceId);
    return r.entries
      .filter((e) => USER_SECTIONS.some((s) => e.path.startsWith(s)))
      .map((e) => ({ path: e.path, size: e.size, mediaType: e.mediaType, createdAt: e.createdAt, author: e.author }));
  }

  async beginUpload(tenant: string, userId: string, req: { requestId: string; name: string; size: number; spaceId?: string }) {
    const max = this.opts.maxUploadBytes ?? 100 * 1024 * 1024;
    if (req.size > max) throw new FilesError("conflict", `too_large: file is larger than ${max} bytes`);
    const targetPath = `inbox/${safeFileName(req.name)}`;
    const idempotencyKey = req.spaceId ? `client/${tenant}/${req.spaceId}/${userId}/${req.requestId}` : `client/${tenant}/${userId}/${req.requestId}`;
    const up = await this.call<{ uploadId: string; url: string; expiresAt: string; maxBytes: number }>(
      tenant,
      userId,
      "POST",
      "/v1/uploads",
      {
        targetPath,
        maxBytes: max,
        // Повтор того же запроса клиента — та же загрузка.
        idempotencyKey,
      },
      req.spaceId,
    );
    return { ...up, targetPath };
  }

  async confirmUpload(tenant: string, userId: string, req: { uploadId: string; size: number; sha256: string; text?: string; spaceId?: string }): Promise<SpaceFile> {
    const e = await this.call<SpaceFile>(
      tenant,
      userId,
      "POST",
      `/v1/uploads/${encodeURIComponent(req.uploadId)}/confirm`,
      { size: req.size, sha256: req.sha256 },
      req.spaceId,
    );
    if (req.text && BINARY_TEXT_TYPES.test(e.path)) {
      // Извлечённый текст — рядом в служебном разделе: `space.read` отдаёт его вместо двоичного содержимого.
      await this.call(tenant, userId, "POST", "/v1/files/write", { path: `.derived/${e.path}.txt`, content: req.text, mediaType: "text/plain", sources: [e.path] }, req.spaceId);
    }
    return { path: e.path, size: e.size, mediaType: e.mediaType, createdAt: e.createdAt, author: e.author };
  }

  async downloadUrl(tenant: string, userId: string, path: string, spaceId?: string) {
    if (!USER_SECTIONS.some((s) => path.startsWith(s))) throw new FilesError("not_found", "file not found");
    return this.call<{ url: string; expiresAt: string }>(tenant, userId, "POST", "/v1/files/download-url", { path }, spaceId);
  }

  async deleteFile(tenant: string, userId: string, path: string, spaceId?: string): Promise<void> {
    if (!USER_SECTIONS.some((s) => path.startsWith(s))) throw new FilesError("not_found", "file not found");
    await this.call(tenant, userId, "DELETE", `/v1/files?path=${encodeURIComponent(path)}`, undefined, spaceId);
    // Текст документа для агента удаляется вместе с файлом; его может и не быть.
    await this.call(tenant, userId, "DELETE", `/v1/files?path=${encodeURIComponent(`.derived/${path}.txt`)}`, undefined, spaceId).catch((e: unknown) => {
      if (!(e instanceof FilesError && e.code === "not_found")) throw e;
    });
  }

  async writeFile(
    tenant: string,
    userId: string,
    req: { path: string; content: string; mediaType?: string; spaceId?: string },
  ): Promise<SpaceFile> {
    if (!USER_SECTIONS.some((s) => req.path.startsWith(s))) {
      throw new FilesError("invalid_message", "path must start with inbox/, docs/ or artifacts/");
    }
    const e = await this.call<SpaceFile>(
      tenant,
      userId,
      "POST",
      "/v1/files/write",
      { path: req.path, content: req.content, ...(req.mediaType ? { mediaType: req.mediaType } : {}), sources: [] },
      req.spaceId,
    );
    return { path: e.path, size: e.size, mediaType: e.mediaType, createdAt: e.createdAt, author: e.author };
  }

  async pinArtifact(tenant: string, userId: string, req: { spaceId: string; artifactId: string; pinned: boolean; tags?: string[] }): Promise<PinArtifactResult> {
    const r = await this.call<{ id: string; pinned: boolean; pinnedBy: string | null; pinnedAt: string | null; tags: string[] }>(
      tenant,
      userId,
      "POST",
      `/v1/artifacts/${encodeURIComponent(req.artifactId)}/pin`,
      { pinned: req.pinned, ...(req.tags !== undefined ? { tags: req.tags } : {}) },
      req.spaceId,
    );
    return { artifactId: r.id, pinned: r.pinned, pinnedBy: r.pinnedBy, pinnedAt: r.pinnedAt, tags: r.tags };
  }
}

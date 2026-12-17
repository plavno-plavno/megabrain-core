import type {
  ActiveContextsResponse,
  ContextBlocksResponse,
  ContextMember,
  ContextMemberInput,
  ContextMemberRefType,
  ContextShareMode,
  ContextShareRecord,
  ContextShareTargetType,
  ContextTablePreviewResponse,
  FileEncoding,
  NamedContextDetail,
  NamedContextSummary,
  SpaceFile,
} from "@megabrain/contracts";

/** File operation error with a protocol code (`not_found`, `forbidden`, …) — sent to the client in `error`. */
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
 * Owner or shared Space files for the client (specs `client-gateway`, `collaborative-spaces`).
 * The owner is taken strictly from the connection's verified session token, never from the message.
 */
export interface FilesPort {
  list(tenant: string, userId: string, prefix?: string, spaceId?: string): Promise<SpaceFile[]>;
  beginUpload(
    tenant: string,
    userId: string,
    req: { requestId: string; name: string; size: number; spaceId?: string; originThreadId?: string },
  ): Promise<{ uploadId: string; url: string; targetPath: string; expiresAt: string; maxBytes: number }>;
  confirmUpload(tenant: string, userId: string, req: { uploadId: string; size: number; sha256: string; text?: string; spaceId?: string }): Promise<SpaceFile>;
  downloadUrl(tenant: string, userId: string, path: string, spaceId?: string): Promise<{ url: string; expiresAt: string }>;
  /** Delete file along with extracted text; previous versions remain in storage. */
  deleteFile(tenant: string, userId: string, path: string, spaceId?: string): Promise<void>;
  /** Write a space text or binary (base64) file (creates a new version). */
  writeFile?(
    tenant: string,
    userId: string,
    req: { path: string; content: string; encoding?: FileEncoding; mediaType?: string; spaceId?: string; expectedSha256?: string; originThreadId?: string },
  ): Promise<SpaceFile>;
  /** Read extracted structural blocks (e.g. per-page PDF text) for anchored inline preview. */
  readBlocks?(
    tenant: string,
    userId: string,
    req: { path: string; spaceId?: string; sourceScope?: string; versionId?: string; threadId?: string; conversationId?: string },
  ): Promise<ContextBlocksResponse>;
  /** Read tabular preview (sheets/columns/rows <= 500/sheet) for inline TablePreviewPane (`space-context-stage-4`). */
  readTable?(
    tenant: string,
    userId: string,
    req: { path: string; spaceId?: string; sourceScope?: string; versionId?: string; threadId?: string; conversationId?: string },
  ): Promise<ContextTablePreviewResponse>;
  /** Pin or unpin an artifact in the space. */
  pinArtifact?(tenant: string, userId: string, req: { spaceId: string; artifactId: string; pinned: boolean; tags?: string[] }): Promise<PinArtifactResult>;
  // Stage 3: Named Contexts & Live/Snapshot Sharing
  listContexts?(tenant: string, userId: string, req: { spaceId?: string; includeShared?: boolean }): Promise<NamedContextSummary[]>;
  activeContexts?(
    tenant: string,
    userId: string,
    req: { spaceId?: string; threadId?: string; conversationId?: string },
  ): Promise<ActiveContextsResponse>;
  getContext?(
    tenant: string,
    userId: string,
    req: { contextId: string; spaceId?: string; threadId?: string; conversationId?: string },
  ): Promise<NamedContextDetail>;
  createContext?(
    tenant: string,
    userId: string,
    req: { spaceId?: string; name: string; description?: string; threadId?: string; members?: ContextMemberInput[] },
  ): Promise<NamedContextDetail>;
  updateContext?(
    tenant: string,
    userId: string,
    req: { contextId: string; spaceId?: string; name?: string; description?: string; archive?: boolean },
  ): Promise<NamedContextSummary>;
  addContextMembers?(
    tenant: string,
    userId: string,
    req: { contextId: string; spaceId?: string; members: ContextMemberInput[] },
  ): Promise<ContextMember[]>;
  removeContextMember?(
    tenant: string,
    userId: string,
    req: { contextId: string; spaceId?: string; refType: ContextMemberRefType; refScope: string; refId: string },
  ): Promise<ContextMember[]>;
  shareContext?(
    tenant: string,
    userId: string,
    req: {
      contextId: string;
      spaceId?: string;
      mode: ContextShareMode;
      targetType: ContextShareTargetType;
      targetId: string;
      expiresAt?: string;
    },
  ): Promise<ContextShareRecord>;
  revokeContextShare?(tenant: string, userId: string, req: { contextId: string; shareId: string; spaceId?: string }): Promise<void>;
}

/** Sections visible to the user; `.derived/` is internal. */
const USER_SECTIONS = ["inbox/", "docs/", "artifacts/"];
/** Formats from which the client extracts text for the agent. */
const BINARY_TEXT_TYPES = /\.(pdf|docx|xlsx)$/i;

/** File name without path or control characters; empty after sanitization is an error. */
export function safeFileName(name: string): string {
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is stripped
  const base = (name.split(/[\\/]/).pop() ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (!base || base === "." || base === "..") throw new FilesError("invalid_message", "file name is empty");
  return base.slice(0, 255);
}

/**
 * Implementation via the Space service: for personal files — with the owner's harness capability token,
 * for shared Spaces — with the member's `spaceToken` from cortex.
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
      const err = json as { code?: string; message?: string; currentSha256?: string } | null;
      const msg = err?.message ?? `HTTP ${res.status}`;
      if (res.status === 404) throw new FilesError("not_found", msg);
      if (res.status === 403) throw new FilesError("forbidden", msg);
      if (res.status === 400) throw new FilesError("invalid_message", msg);
      if (res.status === 409 || res.status === 413) {
        const suffix = err?.currentSha256 ? ` (currentSha256=${err.currentSha256})` : "";
        throw new FilesError("conflict", `${err?.code ?? "conflict"}: ${msg}${suffix}`);
      }
      throw new FilesError("unavailable", `space: ${msg}`);
    }
    return json as T;
  }

  async list(tenant: string, userId: string, prefix?: string, spaceId?: string): Promise<SpaceFile[]> {
    if (prefix && !USER_SECTIONS.some((s) => prefix.startsWith(s))) throw new FilesError("invalid_message", "prefix must start with inbox/, docs/ or artifacts/");
    const r = await this.call<{ entries: SpaceFile[] }>(tenant, userId, "GET", `/v1/files?prefix=${encodeURIComponent(prefix ?? "")}`, undefined, spaceId);
    return r.entries
      .filter((e) => USER_SECTIONS.some((s) => e.path.startsWith(s)))
      .map(toSpaceFile);
  }

  async beginUpload(tenant: string, userId: string, req: { requestId: string; name: string; size: number; spaceId?: string; originThreadId?: string }) {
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
        // Repeating the same client request returns the same upload.
        idempotencyKey,
        ...(req.originThreadId ? { originThreadId: req.originThreadId } : {}),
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
      // Extracted text sits nearby in the internal section: `space.read` returns it instead of binary content.
      await this.call(tenant, userId, "POST", "/v1/files/write", { path: `.derived/${e.path}.txt`, content: req.text, mediaType: "text/plain", sources: [e.path] }, req.spaceId);
    }
    return toSpaceFile(e);
  }

  async downloadUrl(tenant: string, userId: string, path: string, spaceId?: string) {
    if (!USER_SECTIONS.some((s) => path.startsWith(s))) throw new FilesError("not_found", "file not found");
    return this.call<{ url: string; expiresAt: string }>(tenant, userId, "POST", "/v1/files/download-url", { path }, spaceId);
  }

  async deleteFile(tenant: string, userId: string, path: string, spaceId?: string): Promise<void> {
    if (!USER_SECTIONS.some((s) => path.startsWith(s))) throw new FilesError("not_found", "file not found");
    await this.call(tenant, userId, "DELETE", `/v1/files?path=${encodeURIComponent(path)}`, undefined, spaceId);
    // Document text for the agent is deleted along with the file; it may not exist.
    await this.call(tenant, userId, "DELETE", `/v1/files?path=${encodeURIComponent(`.derived/${path}.txt`)}`, undefined, spaceId).catch((e: unknown) => {
      if (!(e instanceof FilesError && e.code === "not_found")) throw e;
    });
  }

  async writeFile(
    tenant: string,
    userId: string,
    req: { path: string; content: string; encoding?: FileEncoding; mediaType?: string; spaceId?: string; expectedSha256?: string; originThreadId?: string },
  ): Promise<SpaceFile> {
    if (!USER_SECTIONS.some((s) => req.path.startsWith(s))) {
      throw new FilesError("invalid_message", "path must start with inbox/, docs/ or artifacts/");
    }
    const e = await this.call<SpaceFile>(
      tenant,
      userId,
      "POST",
      "/v1/files/write",
      {
        path: req.path,
        content: req.content,
        ...(req.encoding ? { encoding: req.encoding } : {}),
        ...(req.mediaType ? { mediaType: req.mediaType } : {}),
        ...(req.expectedSha256 ? { expectedSha256: req.expectedSha256 } : {}),
        ...(req.originThreadId ? { originThreadId: req.originThreadId } : {}),
        sources: [],
      },
      req.spaceId,
    );
    return toSpaceFile(e);
  }

  async readBlocks(
    tenant: string,
    userId: string,
    req: { path: string; spaceId?: string; sourceScope?: string; versionId?: string; threadId?: string; conversationId?: string },
  ): Promise<ContextBlocksResponse> {
    if (!USER_SECTIONS.some((s) => req.path.startsWith(s))) {
      throw new FilesError("not_found", "file not found");
    }
    return this.call<ContextBlocksResponse>(
      tenant,
      userId,
      "POST",
      "/v1/context/blocks",
      {
        path: req.path,
        ...(req.sourceScope ? { sourceScope: req.sourceScope } : {}),
        ...(req.versionId ? { versionId: req.versionId } : {}),
        ...(req.threadId ? { threadId: req.threadId } : {}),
        ...(req.conversationId ? { conversationId: req.conversationId } : {}),
      },
      req.spaceId,
    );
  }

  async readTable(
    tenant: string,
    userId: string,
    req: { path: string; spaceId?: string; sourceScope?: string; versionId?: string; threadId?: string; conversationId?: string },
  ): Promise<ContextTablePreviewResponse> {
    if (!USER_SECTIONS.some((s) => req.path.startsWith(s))) {
      throw new FilesError("not_found", "file not found");
    }
    return this.call<ContextTablePreviewResponse>(
      tenant,
      userId,
      "POST",
      "/v1/context/table",
      {
        path: req.path,
        ...(req.sourceScope ? { sourceScope: req.sourceScope } : {}),
        ...(req.versionId ? { versionId: req.versionId } : {}),
        ...(req.threadId ? { threadId: req.threadId } : {}),
        ...(req.conversationId ? { conversationId: req.conversationId } : {}),
      },
      req.spaceId,
    );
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

  async listContexts(tenant: string, userId: string, req: { spaceId?: string; includeShared?: boolean }): Promise<NamedContextSummary[]> {
    const qs = req.includeShared === false ? "?includeShared=false" : "";
    const r = await this.call<{ contexts: NamedContextSummary[] }>(tenant, userId, "GET", `/v1/contexts${qs}`, undefined, req.spaceId);
    return r.contexts;
  }

  async activeContexts(
    tenant: string,
    userId: string,
    req: { spaceId?: string; threadId?: string; conversationId?: string },
  ): Promise<ActiveContextsResponse> {
    const params = new URLSearchParams();
    if (req.threadId) params.set("threadId", req.threadId);
    if (req.conversationId) params.set("conversationId", req.conversationId);
    const qs = params.toString() ? `?${params.toString()}` : "";
    return this.call<ActiveContextsResponse>(tenant, userId, "GET", `/v1/contexts/active${qs}`, undefined, req.spaceId);
  }

  async getContext(
    tenant: string,
    userId: string,
    req: { contextId: string; spaceId?: string; threadId?: string; conversationId?: string },
  ): Promise<NamedContextDetail> {
    const params = new URLSearchParams();
    if (req.threadId) params.set("threadId", req.threadId);
    if (req.conversationId) params.set("conversationId", req.conversationId);
    const qs = params.toString() ? `?${params.toString()}` : "";
    const r = await this.call<{ context: NamedContextDetail }>(
      tenant,
      userId,
      "GET",
      `/v1/contexts/${encodeURIComponent(req.contextId)}${qs}`,
      undefined,
      req.spaceId,
    );
    return r.context;
  }

  async createContext(
    tenant: string,
    userId: string,
    req: { spaceId?: string; name: string; description?: string; threadId?: string; members?: ContextMemberInput[] },
  ): Promise<NamedContextDetail> {
    const r = await this.call<{ context: NamedContextDetail }>(
      tenant,
      userId,
      "POST",
      "/v1/contexts",
      {
        name: req.name,
        ...(req.description !== undefined ? { description: req.description } : {}),
        ...(req.threadId ? { threadId: req.threadId } : {}),
        ...(req.members ? { members: req.members } : {}),
      },
      req.spaceId,
    );
    return r.context;
  }

  async updateContext(
    tenant: string,
    userId: string,
    req: { contextId: string; spaceId?: string; name?: string; description?: string; archive?: boolean },
  ): Promise<NamedContextSummary> {
    const r = await this.call<{ context: NamedContextSummary }>(
      tenant,
      userId,
      "PATCH",
      `/v1/contexts/${encodeURIComponent(req.contextId)}`,
      {
        ...(req.name !== undefined ? { name: req.name } : {}),
        ...(req.description !== undefined ? { description: req.description } : {}),
        ...(req.archive !== undefined ? { archive: req.archive } : {}),
      },
      req.spaceId,
    );
    return r.context;
  }

  async addContextMembers(
    tenant: string,
    userId: string,
    req: { contextId: string; spaceId?: string; members: ContextMemberInput[] },
  ): Promise<ContextMember[]> {
    const r = await this.call<{ contextId: string; members: ContextMember[] }>(
      tenant,
      userId,
      "POST",
      `/v1/contexts/${encodeURIComponent(req.contextId)}/members`,
      { members: req.members },
      req.spaceId,
    );
    return r.members;
  }

  async removeContextMember(
    tenant: string,
    userId: string,
    req: { contextId: string; spaceId?: string; refType: ContextMemberRefType; refScope: string; refId: string },
  ): Promise<ContextMember[]> {
    const r = await this.call<{ contextId: string; members: ContextMember[] }>(
      tenant,
      userId,
      "DELETE",
      `/v1/contexts/${encodeURIComponent(req.contextId)}/members`,
      { refType: req.refType, refScope: req.refScope, refId: req.refId },
      req.spaceId,
    );
    return r.members;
  }

  async shareContext(
    tenant: string,
    userId: string,
    req: {
      contextId: string;
      spaceId?: string;
      mode: ContextShareMode;
      targetType: ContextShareTargetType;
      targetId: string;
      expiresAt?: string;
    },
  ): Promise<ContextShareRecord> {
    const r = await this.call<{ share: ContextShareRecord }>(
      tenant,
      userId,
      "POST",
      `/v1/contexts/${encodeURIComponent(req.contextId)}/shares`,
      {
        mode: req.mode,
        targetType: req.targetType,
        targetId: req.targetId,
        ...(req.expiresAt ? { expiresAt: req.expiresAt } : {}),
      },
      req.spaceId,
    );
    return r.share;
  }

  async revokeContextShare(tenant: string, userId: string, req: { contextId: string; shareId: string; spaceId?: string }): Promise<void> {
    await this.call(
      tenant,
      userId,
      "DELETE",
      `/v1/contexts/${encodeURIComponent(req.contextId)}/shares/${encodeURIComponent(req.shareId)}`,
      undefined,
      req.spaceId,
    );
  }
}

function toSpaceFile(e: SpaceFile): SpaceFile {
  return {
    path: e.path,
    size: e.size,
    mediaType: e.mediaType,
    ...(e.sha256 ? { sha256: e.sha256 } : {}),
    createdAt: e.createdAt,
    author: e.author,
    ...(e.originThreadId ? { originThreadId: e.originThreadId } : {}),
    ...(e.indexStatus ? { indexStatus: e.indexStatus } : {}),
  };
}

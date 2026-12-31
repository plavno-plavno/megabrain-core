import type { PermissionCache } from "@megabrain/auth";
import { z } from "zod";
import { ToolError, type ToolHandler } from "./types.js";

const DEFAULT_MAX_BINARY_DOWNLOAD_BYTES = 15 * 1024 * 1024;

/**
 * Space service client for activities: calls use the authorization token of the run on whose behalf
 * the tool operates (spec `user-space`, "Access only via Space service"): Space itself checks permissions.
 */
export class SpaceClient {
  constructor(
    private readonly baseUrl: string,
    private readonly permissions: Pick<PermissionCache, "get">,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async call<T>(runId: string, method: string, path: string, body?: unknown): Promise<T> {
    const { token } = await this.permissions.get(runId);
    return this.request<T>(token, method, path, body);
  }

  /** Derive request filters from exactly the same verified grant used for transport. */
  async callWithTools<T>(runId: string, path: string, body: (keys: string[]) => unknown): Promise<T> {
    const grant = await this.permissions.get(runId);
    return this.request<T>(grant.token, "POST", path, body(Array.from(grant.tools?.keys() ?? [])));
  }

  private async request<T>(token: string, method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    const json = text ? (JSON.parse(text) as unknown) : null;
    if (res.status >= 500) throw new Error(`space ${method} ${path}: HTTP ${res.status}`);
    if (!res.ok) {
      const err = json as { code?: string; message?: string; currentSha256?: string } | null;
      const baseMsg = err?.message ?? `HTTP ${res.status}`;
      const suffix = err?.currentSha256 ? ` (currentSha256=${err.currentSha256})` : "";
      throw new ToolError(err?.code ?? "space_error", `${baseMsg}${suffix}`);
    }
    return json as T;
  }

  /**
   * Downloads raw binary bytes for a Space file via `POST /v1/files/download-url` (preserving Space grants and RBAC).
   * Enforces http(s) URL scheme, 30s timeout (+ optional caller signal), and a hard byte cap (default 15 MiB).
   */
  async downloadBinary(
    runId: string,
    path: string,
    opts: { versionId?: string; maxBytes?: number; signal?: AbortSignal } = {},
  ): Promise<Uint8Array> {
    const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BINARY_DOWNLOAD_BYTES;
    const { url } = await this.call<{ url: string; expiresAt: string }>(runId, "POST", "/v1/files/download-url", {
      path,
      ...(opts.versionId ? { versionId: opts.versionId } : {}),
    });
    if (!/^https?:\/\//i.test(url)) {
      throw new ToolError("download_failed", "unexpected Space download URL scheme");
    }
    const timeout = AbortSignal.timeout(30_000);
    const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
    const res = await this.fetchImpl(url, { signal });
    if (!res.ok) {
      throw new ToolError("download_failed", `failed to download file from Space (HTTP ${res.status})`);
    }
    const contentLength = Number(res.headers.get("content-length") ?? 0);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      throw new ToolError("too_large", `file exceeds maximum download size (${maxBytes} bytes)`);
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength > maxBytes) {
      throw new ToolError("too_large", `file exceeds maximum download size (${maxBytes} bytes)`);
    }
    return bytes;
  }
}

/** `space.read`, `space.save_artifact`, and `space.delete` — built-in space tools (concept 11.7). */
export function spaceTools(space: SpaceClient): ToolHandler[] {
  return [
    {
      name: "space.read",
      async execute(_key, input, ctx) {
        const b = z.object({ path: z.string(), offset: z.number().int().optional(), length: z.number().int().optional() }).safeParse(input);
        if (!b.success) throw new ToolError("invalid_input", "expected { path }");
        return space.call(ctx.runId, "POST", "/v1/files/read", b.data);
      },
    },
    {
      // Only the owner's harness can delete (checked by Space service); approval is governed by the `irreversible` risk policy.
      name: "space.delete",
      async execute(_key, input, ctx) {
        const b = z.object({ path: z.string() }).safeParse(input);
        if (!b.success) throw new ToolError("invalid_input", "expected { path }");
        return space.call(ctx.runId, "DELETE", `/v1/files?path=${encodeURIComponent(b.data.path)}`);
      },
    },
    {
      name: "space.save_artifact",
      async execute(_key, input, ctx) {
        const b = z
          .object({ name: z.string(), title: z.string(), content: z.string(), mediaType: z.string().optional(), sources: z.array(z.string()).optional() })
          .safeParse(input);
        if (!b.success) throw new ToolError("invalid_input", "expected { name, title, content }");
        return space.call(ctx.runId, "POST", "/v1/artifacts", { ...b.data, ...(ctx.threadId ? { threadId: ctx.threadId } : {}) });
      },
    },
  ];
}

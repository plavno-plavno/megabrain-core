import type { PermissionCache } from "@megabrain/auth";
import { z } from "zod";
import { ToolError, type ToolHandler } from "./types.js";

/**
 * Space service client for activities: calls use the authorization token of the run on whose behalf
 * the tool operates (spec `user-space`, "Access only via Space service"): Space itself checks permissions.
 */
export class SpaceClient {
  constructor(
    private readonly baseUrl: string,
    private readonly permissions: Pick<PermissionCache, "get">,
  ) {}

  async call<T>(runId: string, method: string, path: string, body?: unknown): Promise<T> {
    const { token } = await this.permissions.get(runId);
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    const json = text ? (JSON.parse(text) as unknown) : null;
    if (res.status >= 500) throw new Error(`space ${method} ${path}: HTTP ${res.status}`);
    if (!res.ok) {
      const err = json as { code?: string; message?: string } | null;
      throw new ToolError(err?.code ?? "space_error", err?.message ?? `HTTP ${res.status}`);
    }
    return json as T;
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
        return space.call(ctx.runId, "POST", "/v1/artifacts", b.data);
      },
    },
  ];
}

import type { Redis } from "ioredis";
import type { FsUploadResult } from "@megabrain/contracts";
import { deviceCallId } from "./device.js";
import type { SpaceClient } from "./space.js";
import { ToolError } from "./types.js";

/**
 * `fs.upload` with Space service (design, decision 10): before sending `device.call`, an upload URL for
 * a single object in `inbox/` is acquired; after `device.result` with size and hash, the platform confirms the upload.
 * The `workflowId/toolCallId` operation key makes retries reuse the same upload — keeping a single catalog entry.
 */
export function uploadFlow(deps: { space: SpaceClient; redis: Redis; maxBytes?: number }) {
  const key = (callId: string) => `mb:upload:${callId}`;
  return {
    /** `device.call` arguments for `fs.upload`: upload URL and target path. */
    async prepareArgs(args: Record<string, unknown>, ctx: { workflowId: string; toolCallId: string }): Promise<Record<string, unknown>> {
      const path = String(args.path ?? "");
      const name = path.split("/").pop();
      if (!name) throw new ToolError("invalid_input", "fs.upload needs a file path");
      const up = await deps.space.call<{ uploadId: string; url: string; expiresAt: string; maxBytes: number }>(ctx.workflowId, "POST", "/v1/uploads", {
        targetPath: `inbox/${name}`,
        maxBytes: deps.maxBytes ?? 100 * 1024 * 1024,
        idempotencyKey: `${ctx.workflowId}/${ctx.toolCallId}`,
      });
      await deps.redis.set(key(deviceCallId(ctx.workflowId, ctx.toolCallId)), up.uploadId, "EX", 86_400);
      return { root: args.root, path, uploadUrl: up.url, targetPath: `inbox/${name}`, expiresAt: up.expiresAt, maxBytes: up.maxBytes };
    },
    /** Activity: confirm upload after device response. */
    async confirmUpload(input: { runId: string; workflowId: string; toolCallId: string; result: FsUploadResult }): Promise<unknown> {
      const uploadId = await deps.redis.get(key(deviceCallId(input.workflowId, input.toolCallId)));
      if (!uploadId) throw new ToolError("upload_unknown", "upload was not prepared");
      return deps.space.call(input.runId, "POST", `/v1/uploads/${uploadId}/confirm`, input.result);
    },
  };
}

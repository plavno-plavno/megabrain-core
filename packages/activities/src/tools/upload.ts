import type { Redis } from "ioredis";
import type { FsUploadResult } from "@megabrain/contracts";
import { deviceCallId } from "./device.js";
import type { SpaceClient } from "./space.js";
import { ToolError } from "./types.js";

/**
 * `fs.upload` с Space-сервисом (design, решение 10): перед отправкой `device.call` берётся ссылка загрузки
 * ровно одного объекта в `inbox/`; после `device.result` с размером и хэшем загрузку подтверждает платформа.
 * Ключ операции `workflowId/toolCallId` делает повтор вызова той же загрузкой — в каталоге одна запись.
 */
export function uploadFlow(deps: { space: SpaceClient; redis: Redis; maxBytes?: number }) {
  const key = (callId: string) => `mb:upload:${callId}`;
  return {
    /** Аргументы `device.call` для `fs.upload`: ссылка загрузки и целевой путь. */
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
    /** Activity: подтверждение загрузки после ответа устройства. */
    async confirmUpload(input: { runId: string; workflowId: string; toolCallId: string; result: FsUploadResult }): Promise<unknown> {
      const uploadId = await deps.redis.get(key(deviceCallId(input.workflowId, input.toolCallId)));
      if (!uploadId) throw new ToolError("upload_unknown", "upload was not prepared");
      return deps.space.call(input.runId, "POST", `/v1/uploads/${uploadId}/confirm`, input.result);
    },
  };
}

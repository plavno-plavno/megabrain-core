import { ApplicationFailure, CompleteAsyncError, Context } from "@temporalio/activity";
import { idempotencyKey, routeTool } from "@megabrain/contracts";
import { CortexUnavailableError, RunRevokedError, type PermissionCache } from "@megabrain/auth";
import type { BlobStore } from "../blob/store.js";
import { redactSecrets } from "./redact.js";
import { ToolError, type ExecuteToolInput, type ToolHandler, type ToolOutcome } from "./types.js";

export const RUN_REVOKED_ERROR_TYPE = "RunRevoked";

export interface ToolActivityDeps {
  readonly handlers: readonly ToolHandler[];
  /** Сверка вызова с токеном полномочий (спека `run-authorization`, «Локальная проверка токена»). */
  readonly permissions: Pick<PermissionCache, "get">;
  readonly blobs: BlobStore;
  /** Результат больше порога (байт JSON) уходит в хранилище (design, решение 13: 64 КБ). */
  readonly largeResultBytes?: number;
  /** Длина выжимки крупного результата, символов. */
  readonly summaryChars?: number;
  /** Секреты, которые нельзя вернуть модели: значения вырезаются из результата и ошибок. */
  readonly secrets?: () => readonly string[];
}

/**
 * Activity исполнения инструмента. Регистрируется на воркерах каждой очереди своего класса;
 * какую очередь выбрать, решает workflow по `routeTool`.
 */
export function createToolActivities(deps: ToolActivityDeps) {
  const byName = new Map(deps.handlers.map((h) => [h.name, h]));
  const threshold = deps.largeResultBytes ?? 64 * 1024;
  const summaryChars = deps.summaryChars ?? 2_000;

  const handlerFor = (key: string): ToolHandler | undefined => {
    const route = routeTool(key);
    if (!route) return undefined;
    if (route.source === "mcp") return byName.get(key.split("/")[0] as string);
    return byName.get(route.name);
  };

  return {
    async executeTool(input: ExecuteToolInput): Promise<ToolOutcome> {
      const ctx = Context.current();
      const route = routeTool(input.tool);
      const handler = handlerFor(input.tool);
      if (!route || !handler) return { ok: false, error: { code: "tool_unavailable", message: `tool ${input.tool} is not available` } };

      // Инструменты реестра и подключений разрешает только токен полномочий запуска.
      if (route.source === "registry" || route.source === "mcp") {
        try {
          const grant = await deps.permissions.get(input.runId);
          if (!grant.allows(input.tool)) {
            return { ok: false, error: { code: "denied", message: `tool ${input.tool} is not allowed for this run` } };
          }
        } catch (e) {
          if (e instanceof RunRevokedError) {
            throw ApplicationFailure.create({ type: RUN_REVOKED_ERROR_TYPE, message: e.message, nonRetryable: true });
          }
          if (e instanceof CortexUnavailableError) throw e; // повтор по политике activity
          throw e;
        }
      }

      const secrets = deps.secrets?.() ?? [];
      try {
        const output = await handler.execute(input.tool, input.input, {
          runId: input.runId,
          workflowId: input.workflowId,
          toolCallId: input.toolCallId,
          idempotencyKey: idempotencyKey(input.workflowId, input.toolCallId),
          tenant: input.tenant,
          userId: input.userId,
          agentId: input.agentId,
          ...(input.deviceId ? { deviceId: input.deviceId } : {}),
          signal: ctx.cancellationSignal,
          heartbeat: (d) => ctx.heartbeat(d),
        });
        const json = redactSecrets(JSON.stringify(output ?? null), secrets);
        if (Buffer.byteLength(json, "utf8") <= threshold) return { ok: true, output: JSON.parse(json) as unknown };
        const ref = `blob://results/${encodeURIComponent(input.workflowId)}/${encodeURIComponent(input.toolCallId)}.json`;
        await deps.blobs.putText(ref, json, "application/json");
        return { ok: true, ref, summary: json.slice(0, summaryChars), size: Buffer.byteLength(json, "utf8") };
      } catch (e) {
        if (e instanceof ToolError) {
          return { ok: false, error: { code: e.code, message: redactSecrets(e.message, secrets) } };
        }
        if (e instanceof ApplicationFailure || e instanceof CompleteAsyncError) throw e;
        // Временный сбой: activity повторится по своей политике. Текст ошибки — без секретов.
        throw ApplicationFailure.create({
          type: "ToolFailure",
          message: redactSecrets(e instanceof Error ? e.message : String(e), secrets),
        });
      }
    },
  };
}

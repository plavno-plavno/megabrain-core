import { ApplicationFailure, Context } from "@temporalio/activity";
import type { AuthorAttribution } from "@megabrain/contracts";
import { ModelError, type ModelPort, type ModelRequest, type ModelResponse } from "./port.js";

export interface StreamMeta {
  readonly spaceId?: string;
  readonly threadId?: string;
  readonly runId?: string;
  readonly author?: AuthorAttribution;
}

/** Куда activity пишет фрагменты ответа: поток диалога (`StreamPort`, design, решение 3). */
export interface DeltaSink {
  /** Частичный ответ предыдущей попытки отменяется: клиент получит `assistant.reset`. */
  reset(streamKey: string, responseId: string, meta?: StreamMeta): Promise<void>;
  delta(streamKey: string, responseId: string, text: string, meta?: StreamMeta): Promise<void>;
}

export interface CallModelInput {
  readonly request: ModelRequest;
  /** Куда стримить фрагменты; без него вызов идёт без стрима (агенты фермы, оценки). */
  readonly stream?: { readonly key: string; readonly responseId: string; readonly meta?: StreamMeta };
}

export interface ModelActivityDeps {
  readonly port: ModelPort;
  readonly sink?: DeltaSink;
  /** Не чаще одного heartbeat за этот интервал, мс. */
  readonly heartbeatEveryMs?: number;
}

export const MODEL_ERROR_TYPE = "ModelError";

/**
 * Activity вызова модели в очереди `llm` (design, решение 2): heartbeat на каждой порции потока,
 * прерывание по отмене, повторы — только силами Temporal, частичный ответ при повторе сбрасывается.
 */
export function createModelActivities(deps: ModelActivityDeps) {
  const every = deps.heartbeatEveryMs ?? 1_000;
  return {
    async callModel(input: CallModelInput): Promise<ModelResponse> {
      const ctx = Context.current();
      const { stream } = input;
      if (stream && deps.sink && ctx.info.attempt > 1) {
        if (stream.meta) await deps.sink.reset(stream.key, stream.responseId, stream.meta);
        else await deps.sink.reset(stream.key, stream.responseId);
      }
      let last = 0;
      const beat = (): void => {
        const now = Date.now();
        if (now - last >= every) {
          last = now;
          ctx.heartbeat();
        }
      };
      try {
        return await deps.port.call(input.request, {
          signal: ctx.cancellationSignal,
          onProgress: beat,
          ...(stream && deps.sink
            ? {
                onDelta: (text: string) =>
                  stream.meta
                    ? deps.sink?.delta(stream.key, stream.responseId, text, stream.meta)
                    : deps.sink?.delta(stream.key, stream.responseId, text),
              }
            : {}),
        });
      } catch (e) {
        if (e instanceof ModelError) {
          throw ApplicationFailure.create({
            type: MODEL_ERROR_TYPE,
            message: e.message,
            nonRetryable: !e.retryable,
            ...(e.retryable && e.retryAfterMs ? { nextRetryDelay: e.retryAfterMs } : {}),
            details: [{ status: e.status ?? null }],
          });
        }
        throw e;
      }
    },
  };
}

import type { StreamEventDraft } from "@megabrain/contracts";
import type { RedisStreamPort } from "@megabrain/stream";
import type { DeltaSink } from "../model/activity.js";

/**
 * Поток диалога для activity (design, решение 3): фрагменты ответа модели и события workflow пишутся
 * в Redis Streams напрямую; код workflow в Redis не пишет и публикует события через activity `publishStream`.
 */
export function streamDeltaSink(port: RedisStreamPort): DeltaSink {
  return {
    async reset(streamKey, responseId) {
      await port.publish(streamKey, { type: "assistant.reset", responseId });
    },
    async delta(streamKey, responseId, text) {
      await port.publish(streamKey, { type: "assistant.delta", responseId, text });
    },
  };
}

export function createStreamActivities(port: RedisStreamPort) {
  return {
    async publishStream(input: { streamKey: string; events: readonly StreamEventDraft[] }): Promise<void> {
      for (const e of input.events) await port.publish(input.streamKey, e);
    },
  };
}

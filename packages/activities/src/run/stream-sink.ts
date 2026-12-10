import { AgentEvent, type StreamEventDraft } from "@megabrain/contracts";
import type { Redis } from "ioredis";
import type { RedisStreamPort } from "@megabrain/stream";
import type { DeltaSink, StreamMeta } from "../model/activity.js";

/**
 * Поток диалога для activity (design, решение 3): фрагменты ответа модели и события workflow пишутся
 * в Redis Streams напрямую; код workflow в Redis не пишет и публикует события через activity `publishStream`.
 */
export function streamDeltaSink(port: RedisStreamPort): DeltaSink {
  return {
    async reset(streamKey, responseId, meta?: StreamMeta) {
      await port.publish(streamKey, { type: "assistant.reset", responseId, ...(meta ?? {}) });
    },
    async delta(streamKey, responseId, text, meta?: StreamMeta) {
      await port.publish(streamKey, { type: "assistant.delta", responseId, text, ...(meta ?? {}) });
    },
  };
}

/** Исходящая очередь событий `mb.agent.events` в Redis: ретранслятор доставляет её в Redpanda (спека `agent-events`). */
export const AGENT_EVENTS_OUTBOX = "mb:agent-events:outbox";

export function createStreamActivities(port: RedisStreamPort, outbox?: { redis: Redis; key?: string }) {
  return {
    async publishStream(input: { streamKey: string; events: readonly StreamEventDraft[]; agentEvents?: readonly AgentEvent[] }): Promise<void> {
      // Сначала события шины: повтор activity после сбоя даст дубль с тем же id, потребитель его отсечёт.
      if (outbox && input.agentEvents?.length) {
        const pipe = outbox.redis.pipeline();
        for (const e of input.agentEvents) pipe.xadd(outbox.key ?? AGENT_EVENTS_OUTBOX, "*", "e", JSON.stringify(AgentEvent.parse(e)));
        await pipe.exec();
      }
      for (const e of input.events) await port.publish(input.streamKey, e);
    },
  };
}

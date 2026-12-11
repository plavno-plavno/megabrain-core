import { AgentEvent, type AuthorAttribution, type StreamEventDraft } from "@megabrain/contracts";
import type { Redis } from "ioredis";
import {
  compactThreadPreview,
  type PresenceRegistry,
  type RedisStreamPort,
  type SpaceActivityBus,
  type ThreadStatePort,
} from "@megabrain/stream";
import type { DeltaSink, StreamMeta } from "../model/activity.js";
import type { NotifyInput } from "../notify/notify.js";

/**
 * Dialog stream for activities (design, decision 3): model response chunks and workflow events are written
 * directly to Redis Streams; workflow code does not write to Redis and publishes events via the `publishStream` activity.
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

/** Outbound event queue `mb.agent.events` in Redis: the relay delivers it to Redpanda (spec `agent-events`). */
export const AGENT_EVENTS_OUTBOX = "mb:agent-events:outbox";

export interface ThreadPublishMeta {
  readonly tenant: string;
  readonly title: string;
  readonly mentionedUserIds?: readonly string[];
  readonly autoReadUserId?: string;
}

export interface StreamThreadSync {
  readonly threadState?: ThreadStatePort;
  readonly spaceActivity?: SpaceActivityBus;
  readonly presence?: PresenceRegistry;
  readonly notifyOwner?: (input: NotifyInput) => Promise<unknown>;
}

function parseThreadTenant(streamKey: string, fallback?: string): string | undefined {
  if (fallback) return fallback;
  const m = /^thread\/([^/]+)\/[^/]+\/[^/]+$/.exec(streamKey);
  return m?.[1];
}

export function createStreamActivities(
  port: RedisStreamPort,
  outbox?: { redis: Redis; key?: string },
  threadSync?: StreamThreadSync,
) {
  return {
    async publishStream(input: {
      streamKey: string;
      events: readonly StreamEventDraft[];
      agentEvents?: readonly AgentEvent[];
      threadMeta?: ThreadPublishMeta;
    }): Promise<void> {
      // Bus events first: retrying the activity after a failure produces a duplicate with the same id, which the consumer deduplicates.
      if (outbox && input.agentEvents?.length) {
        const pipe = outbox.redis.pipeline();
        for (const e of input.agentEvents) pipe.xadd(outbox.key ?? AGENT_EVENTS_OUTBOX, "*", "e", JSON.stringify(AgentEvent.parse(e)));
        await pipe.exec();
      }
      for (const e of input.events) await port.publish(input.streamKey, e);

      if (!threadSync) return;
      const tenant = parseThreadTenant(input.streamKey, input.threadMeta?.tenant);
      if (!tenant) return;

      for (const e of input.events) {
        if ((e.type !== "thread.message" && e.type !== "assistant.message") || !e.spaceId || !e.threadId || !e.seq) {
          continue;
        }
        const messageId = e.type === "thread.message" ? e.messageId : e.responseId;
        const ts = e.ts ?? new Date().toISOString();
        const author: AuthorAttribution = e.author ?? { kind: "agent", id: "harness", name: "Оркестратор" };
        const preview = compactThreadPreview(e.text || "[вложения]");
        const mentionedUserIds = e.type === "thread.message" ? (input.threadMeta?.mentionedUserIds ?? []) : [];
        const autoReadUserId = e.type === "thread.message" ? input.threadMeta?.autoReadUserId : undefined;
        const title = input.threadMeta?.title ?? e.threadId;

        const res = await threadSync.threadState
          ?.recordMessage({
            tenant,
            spaceId: e.spaceId,
            threadId: e.threadId,
            ...(input.threadMeta?.title ? { title: input.threadMeta.title } : {}),
            seq: e.seq,
            messageId,
            ts,
            author,
            preview,
            mentionedUserIds,
            ...(autoReadUserId ? { autoReadUserId } : {}),
          })
          .catch((err) => {
            console.warn(`[thread-state] recordMessage failed: ${err instanceof Error ? err.message : String(err)}`);
            return null;
          });

        await threadSync.spaceActivity
          ?.publish(tenant, e.spaceId, {
            type: "thread.activity",
            spaceId: e.spaceId,
            threadId: e.threadId,
            seq: e.seq,
            messageId,
            ts,
            author,
            preview,
            mentionedUserIds: [...mentionedUserIds],
          })
          .catch(() => undefined);

        if (res?.watermarkChanged && autoReadUserId) {
          await threadSync.spaceActivity
            ?.publish(tenant, e.spaceId, {
              type: "thread.read_watermark",
              spaceId: e.spaceId,
              threadId: e.threadId,
              readerUserId: autoReadUserId,
              readerLastReadSeq: res.userLastReadSeq,
              maxReadSeq: res.maxReadSeq,
              maxReadByUser: res.maxReadByUser,
              secondReadSeq: res.secondReadSeq,
            })
            .catch(() => undefined);
        }

        if (threadSync.notifyOwner && threadSync.presence && mentionedUserIds.length > 0) {
          for (const uid of mentionedUserIds) {
            if (!uid || uid === author.id) continue;
            const online = await threadSync.presence.list(tenant, uid).catch(() => []);
            if (online.length > 0) continue;
            await threadSync
              .notifyOwner({
                tenant,
                userId: uid,
                notificationId: `mention:${e.spaceId}:${e.threadId}:${e.seq}:${uid}`,
                title: `${author.name} упомянул вас в «${title}»`,
                body: preview || "Новое упоминание в треде пространства",
              })
              .catch(() => undefined);
          }
        }
      }
    },
  };
}

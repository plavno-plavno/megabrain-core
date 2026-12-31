import { AgentEvent, type AuthorAttribution, type StreamEventDraft } from "@megabrain/contracts";
import type { Redis } from "ioredis";
import {
  recordApproval,
  compactThreadPreview,
  formatMessageBodyForSearch,
  stripAttachmentsForSearch,
  type PresenceRegistry,
  type RedisStreamPort,
  type SearchDocumentInput,
  type SpaceActivityBus,
  type ThreadStatePort,
  type WorkspaceSearchStore,
} from "@megabrain/stream";
import type { DeltaSink, StreamMeta } from "../model/activity.js";
import type { NotifyInput } from "../notify/notify.js";

export interface StreamDeltaSinkOptions {
  /** Coalescing window in ms for sequential `assistant.delta` chunks (default 40ms). */
  readonly coalesceMs?: number;
  /** Immediate flush threshold in UTF-8 bytes (default 4096 bytes). */
  readonly maxBufferBytes?: number;
}

/**
 * Dialog stream for activities (design, decision 3): model response chunks and workflow events are written
 * directly to Redis Streams; workflow code does not write to Redis and publishes events via the `publishStream` activity.
 * Sequential `assistant.delta` chunks for the same `(streamKey, responseId)` are coalesced in a 30–50 ms window
 * (flushed on threshold, before `reset()`, and on step completion) and written via `publishFast` without re-validating Zod.
 */
export function streamDeltaSink(port: RedisStreamPort, opts?: StreamDeltaSinkOptions): DeltaSink {
  const coalesceMs = Math.max(0, opts?.coalesceMs ?? 40);
  const maxBufferBytes = Math.max(1, opts?.maxBufferBytes ?? 4096);

  interface PendingDelta {
    readonly streamKey: string;
    readonly responseId: string;
    text: string;
    bytes: number;
    meta?: StreamMeta;
    timer: ReturnType<typeof setTimeout> | null;
    inFlight: Promise<void>;
  }

  const buffers = new Map<string, PendingDelta>();
  const keyOf = (streamKey: string, responseId: string): string => `${streamKey}\0${responseId}`;

  const publishDelta = (streamKey: string, responseId: string, text: string, meta?: StreamMeta): Promise<unknown> => {
    const draft: StreamEventDraft = { type: "assistant.delta", responseId, text, ...(meta ?? {}) };
    return typeof port.publishFast === "function" ? port.publishFast(streamKey, draft) : port.publish(streamKey, draft);
  };

  const flushByKey = (bufKey: string): Promise<void> => {
    const entry = buffers.get(bufKey);
    if (!entry) return Promise.resolve();
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    const text = entry.text;
    const meta = entry.meta;
    entry.text = "";
    entry.bytes = 0;

    if (!text) {
      return entry.inFlight.finally(() => {
        const cur = buffers.get(bufKey);
        if (cur === entry && cur.text === "" && !cur.timer) {
          buffers.delete(bufKey);
        }
      });
    }

    const write = entry.inFlight
      .catch(() => undefined)
      .then(async () => {
        await publishDelta(entry.streamKey, entry.responseId, text, meta);
      });
    entry.inFlight = write;
    return write.finally(() => {
      const cur = buffers.get(bufKey);
      if (cur === entry && cur.text === "" && !cur.timer && cur.inFlight === write) {
        buffers.delete(bufKey);
      }
    });
  };

  return {
    async reset(streamKey, responseId, meta?: StreamMeta) {
      await flushByKey(keyOf(streamKey, responseId));
      await port.publish(streamKey, { type: "assistant.reset", responseId, ...(meta ?? {}) });
    },
    async delta(streamKey, responseId, text, meta?: StreamMeta) {
      if (!text) return;
      const bufKey = keyOf(streamKey, responseId);
      let entry = buffers.get(bufKey);
      if (!entry) {
        entry = {
          streamKey,
          responseId,
          text: "",
          bytes: 0,
          ...(meta ? { meta } : {}),
          timer: null,
          inFlight: Promise.resolve(),
        };
        buffers.set(bufKey, entry);
      }
      entry.text += text;
      entry.bytes += Buffer.byteLength(text, "utf8");
      if (meta) entry.meta = meta;

      if (coalesceMs === 0 || entry.bytes >= maxBufferBytes) {
        await flushByKey(bufKey);
        return;
      }
      if (!entry.timer) {
        entry.timer = setTimeout(() => {
          entry!.timer = null;
          void flushByKey(bufKey).catch(() => undefined);
        }, coalesceMs);
        entry.timer.unref?.();
      }
    },
    async flush(streamKey, responseId) {
      await flushByKey(keyOf(streamKey, responseId));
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

export interface PersonalSearchMessageMeta {
  readonly role: "user" | "assistant";
  readonly messageId: string;
  readonly seq: number;
  readonly text: string;
  readonly attachments?: readonly string[];
  readonly ts?: string;
}

export interface PersonalPublishMeta {
  readonly removed?: readonly string[];
  readonly tenant: string;
  readonly userId: string;
  readonly conversationId: string;
  readonly title: string;
  readonly updatedAt: string;
  readonly messages?: readonly PersonalSearchMessageMeta[];
}

export interface ThreadArchiveMeta {
  readonly tenant: string;
  readonly spaceId: string;
  readonly threadId: string;
}

export interface StreamThreadSync {
  readonly historyChanged?: (streamKey: string) => void;
  readonly threadState?: ThreadStatePort;
  readonly spaceActivity?: SpaceActivityBus;
  readonly presence?: PresenceRegistry;
  readonly notifyOwner?: (input: NotifyInput) => Promise<unknown>;
  readonly workspaceSearch?: WorkspaceSearchStore;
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
      personalMeta?: PersonalPublishMeta;
      archiveThread?: ThreadArchiveMeta;
    }): Promise<void> {
      // Bus events first: retrying the activity after a failure produces a duplicate with the same id, which the consumer deduplicates.
      if (outbox && input.agentEvents?.length) {
        const pipe = outbox.redis.pipeline();
        for (const e of input.agentEvents) pipe.xadd(outbox.key ?? AGENT_EVENTS_OUTBOX, "*", "e", JSON.stringify(AgentEvent.parse(e)));
        await pipe.exec();
      }
      for (const e of input.events) {
        if (e.type === "approval.request" || e.type === "approval.resolved") {
          const addressed = await recordApproval(port, e, input.agentEvents ?? []);
          // Never fall back to broadcasting a private request, including old workflow histories.
          if (input.streamKey.startsWith("thread/") || e.spaceId) {
            if (!addressed) throw new Error("Space approval missing its workflow recipient");
            continue;
          }
        }
        await port.publish(input.streamKey, e);
      }

      if (!threadSync) return;

      // Best-effort cleanup when a space thread is archived/cancelled.
      if (input.archiveThread) {
        const arch = input.archiveThread;
        await threadSync.workspaceSearch
          ?.deleteThread(arch.tenant, arch.spaceId, arch.threadId)
          .catch((err) => {
            console.warn(`[workspace-search] deleteThread failed: ${err instanceof Error ? err.message : String(err)}`);
          });
        await threadSync.threadState
          ?.archiveThread({ tenant: arch.tenant, spaceId: arch.spaceId, threadId: arch.threadId })
          .catch(() => undefined);
      }

      // Best-effort indexing of personal harness conversations & messages.
      if (input.personalMeta && threadSync.workspaceSearch) {
        const pm = input.personalMeta;
        const scope = `personal:${pm.userId}`;
        for (const id of pm.removed ?? [])
          await threadSync.workspaceSearch.deleteDocument(pm.tenant, scope, "personal_message", pm.conversationId + ":" + id);
        const docs: SearchDocumentInput[] = [
          {
            tenant: pm.tenant,
            scope,
            entityType: "conversation",
            entityId: pm.conversationId,
            conversationId: pm.conversationId,
            title: pm.title,
            body: "",
            updatedAt: pm.updatedAt,
          },
        ];
        for (const m of pm.messages ?? []) {
          const cleanBody = formatMessageBodyForSearch(stripAttachmentsForSearch(m.text), m.attachments);
          docs.push({
            tenant: pm.tenant,
            scope,
            entityType: "personal_message",
            entityId: `${pm.conversationId}:${m.messageId}`,
            conversationId: pm.conversationId,
            messageId: m.messageId,
            messageSeq: m.seq,
            title: pm.title,
            body: cleanBody,
            authorKind: m.role === "assistant" ? "agent" : "user",
            authorId: m.role === "assistant" ? "harness" : pm.userId,
            updatedAt: m.ts ?? pm.updatedAt,
          });
        }
        await threadSync.workspaceSearch.upsertMany(docs).catch((err) => {
          console.warn(`[workspace-search] personal index failed: ${err instanceof Error ? err.message : String(err)}`);
        });
      }

      const tenant = parseThreadTenant(input.streamKey, input.threadMeta?.tenant);
      if (!tenant) return;
      if (input.events.some((event) => event.type === "thread.message" ||
          event.type === "assistant.message" || event.type === "message.reactions")) {
        threadSync.historyChanged?.(input.streamKey);
      }

      for (const e of input.events) {
        if ((e.type !== "thread.message" && e.type !== "assistant.message") || !e.spaceId || !e.threadId || !e.seq) {
          continue;
        }
        const messageId = e.type === "thread.message" ? e.messageId : e.responseId;
        // For assistant replies in Space threads, ShownMessage.id is `runId` (fallback `responseId`).
        const searchMessageId = e.type === "thread.message" ? e.messageId : (e.runId ?? e.responseId);
        const ts = (e.type === "thread.message" ? e.editedAt : undefined) ?? e.ts ?? new Date().toISOString();
        const author: AuthorAttribution = e.author ?? { kind: "agent", id: "harness", name: "Оркестратор" };
        const preview = compactThreadPreview(e.text || "[вложения]");
        const mentionedUserIds = e.type === "thread.message" ? (input.threadMeta?.mentionedUserIds ?? []) : [];
        const autoReadUserId = e.type === "thread.message" ? input.threadMeta?.autoReadUserId : undefined;
        const title = input.threadMeta?.title ?? e.threadId;

        if (threadSync.workspaceSearch) {
          const scope = `shared:${e.spaceId}`;
          const cleanBody =
            e.type === "thread.message"
              ? formatMessageBodyForSearch(stripAttachmentsForSearch(e.text), e.attachments)
              : stripAttachmentsForSearch(e.text);
          await threadSync.workspaceSearch
            .upsertMany([
              {
                tenant,
                scope,
                entityType: "thread",
                entityId: e.threadId,
                spaceId: e.spaceId,
                threadId: e.threadId,
                title,
                body: "",
                updatedAt: ts,
              },
              {
                tenant,
                scope,
                entityType: "thread_message",
                entityId: `${e.threadId}:${e.seq}`,
                spaceId: e.spaceId,
                threadId: e.threadId,
                messageId: searchMessageId,
                messageSeq: e.seq,
                title,
                body: cleanBody,
                authorKind: author.kind,
                authorId: author.id,
                authorName: author.name,
                updatedAt: ts,
              },
            ])
            .catch((err) => {
              console.warn(`[workspace-search] thread index failed: ${err instanceof Error ? err.message : String(err)}`);
            });
        }

        if(e.type==="thread.message"&&e.editedAt)continue;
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

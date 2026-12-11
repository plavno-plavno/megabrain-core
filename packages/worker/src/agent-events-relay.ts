import { hostname } from "node:os";
import { Producer, stringSerializers } from "@platformatic/kafka";
import { AGENT_EVENTS_TOPIC } from "@megabrain/contracts";
import { AGENT_EVENTS_OUTBOX } from "@megabrain/activities";
import type { Redis } from "ioredis";

/** Sends a batch of events to the bus; on error the bus is unavailable and the batch stays in the queue. */
export type SendEvents = (events: readonly { key: string; value: string }[]) => Promise<void>;

export function kafkaSender(brokers: string[]): { send: SendEvents; close(): Promise<void> } {
  const producer = new Producer({ clientId: "megabrain-core-events", bootstrapBrokers: brokers, serializers: stringSerializers, retries: 0 });
  return {
    async send(events) {
      await producer.send({ messages: events.map((e) => ({ topic: AGENT_EVENTS_TOPIC, key: e.key, value: e.value })) });
    },
    close: () => producer.close(),
  };
}

export interface RelayOptions {
  readonly redis: Redis;
  readonly send: SendEvents;
  readonly key?: string;
  readonly group?: string;
  readonly consumer?: string;
  readonly batch?: number;
  readonly retryMs?: number;
}

/**
 * `mb.agent.events` relay (spec `agent-events`): reads the Redis outbox via a consumer group and
 * sends to Redpanda. An entry is deleted only after bus acknowledgement — at-least-once delivery,
 * same event ID on retry. When the bus is unavailable, events wait in the outbox without blocking the agent turn.
 */
export function startAgentEventsRelay(o: RelayOptions): { close(): Promise<void> } {
  const key = o.key ?? AGENT_EVENTS_OUTBOX;
  const group = o.group ?? "relay";
  // Name is stable across process restarts on the same host: it resends its own undelivered entries immediately.
  const consumer = o.consumer ?? `relay-${hostname()}`;
  const reader = o.redis.duplicate();
  let stopped = false;

  const loop = async () => {
    await reader.xgroup("CREATE", key, group, "0", "MKSTREAM").catch((e: Error) => {
      if (!e.message.includes("BUSYGROUP")) throw e;
    });
    // Own undelivered entries first (after restart), then new ones.
    let cursor = "0";
    while (!stopped) {
      try {
        const res = (await reader.xreadgroup("GROUP", group, consumer, "COUNT", o.batch ?? 100, "BLOCK", cursor === ">" ? 1000 : 1, "STREAMS", key, cursor)) as
          | [string, [string, string[]][]][]
          | null;
        const entries = res?.[0]?.[1] ?? [];
        if (entries.length === 0) {
          if (cursor === "0") cursor = ">";
          // Stale entries from other consumers (crashed relay) — claim after one minute of idle time.
          if (cursor === ">") {
            const claimed = (await reader.xautoclaim(key, group, consumer, 60_000, "0-0", "COUNT", 100)) as [string, [string, string[]][]];
            if (claimed[1].length > 0) cursor = "0";
          }
          continue;
        }
        const events = entries.map(([, fields]) => {
          const value = fields[fields.indexOf("e") + 1] as string;
          return { key: (JSON.parse(value) as { tenant: string }).tenant, value };
        });
        await o.send(events);
        const ids = entries.map(([id]) => id);
        await reader.multi().xack(key, group, ...ids).xdel(key, ...ids).exec();
      } catch (e) {
        if (stopped) break;
        // Bus or Redis unavailable: the same entries will be sent again.
        cursor = "0";
        await new Promise((r) => setTimeout(r, o.retryMs ?? 1_000));
        void e;
      }
    }
  };
  const running = loop();
  return {
    async close() {
      stopped = true;
      reader.disconnect();
      await running.catch(() => undefined);
    },
  };
}

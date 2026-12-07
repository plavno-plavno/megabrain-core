import { hostname } from "node:os";
import { Producer, stringSerializers } from "@platformatic/kafka";
import { AGENT_EVENTS_TOPIC } from "@megabrain/contracts";
import { AGENT_EVENTS_OUTBOX } from "@megabrain/activities";
import type { Redis } from "ioredis";

/** Отправка пачки событий в шину; ошибка — шина недоступна, пачка остаётся в очереди. */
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
 * Ретранслятор `mb.agent.events` (спека `agent-events`): читает исходящую очередь Redis группой потребителей и
 * отправляет в Redpanda. Запись удаляется только после подтверждения шины — доставка «хотя бы один раз»,
 * идентификатор события при повторе тот же. Шина недоступна — события ждут в очереди, ход агента не задерживается.
 */
export function startAgentEventsRelay(o: RelayOptions): { close(): Promise<void> } {
  const key = o.key ?? AGENT_EVENTS_OUTBOX;
  const group = o.group ?? "relay";
  // Имя стабильно между перезапусками процесса на том же хосте: свои недоставленные записи он досылает сразу.
  const consumer = o.consumer ?? `relay-${hostname()}`;
  const reader = o.redis.duplicate();
  let stopped = false;

  const loop = async () => {
    await reader.xgroup("CREATE", key, group, "0", "MKSTREAM").catch((e: Error) => {
      if (!e.message.includes("BUSYGROUP")) throw e;
    });
    // Сначала свои недоставленные (после перезапуска), затем новые.
    let cursor = "0";
    while (!stopped) {
      try {
        const res = (await reader.xreadgroup("GROUP", group, consumer, "COUNT", o.batch ?? 100, "BLOCK", cursor === ">" ? 1000 : 1, "STREAMS", key, cursor)) as
          | [string, [string, string[]][]][]
          | null;
        const entries = res?.[0]?.[1] ?? [];
        if (entries.length === 0) {
          if (cursor === "0") cursor = ">";
          // Чужие зависшие записи (упавший ретранслятор) — забрать через минуту простоя.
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
        // Шина или Redis недоступны: те же записи будут отправлены снова.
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

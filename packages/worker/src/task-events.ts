import { Consumer, stringDeserializers } from "@platformatic/kafka";
import { setTimeout as sleep } from "node:timers/promises";
import { TaskEvent } from "@megabrain/contracts";

export async function startTaskEvents(
  brokers: string[],
  tenant: string,
  send: (event: TaskEvent) => Promise<unknown>,
  groupId = "mb-recurring-" + tenant,
) {
  const consumer = new Consumer({
    groupId,
    clientId: "task-events",
    bootstrapBrokers: brokers,
    deserializers: stringDeserializers,
  });
  const stream = await consumer.consume({
    topics: ["mb.in." + tenant + ".tasks"],
    autocommit: false,
    mode: "committed",
    fallbackMode: "earliest",
    sessionTimeout: 10000,
    heartbeatInterval: 500,
  });
  let stopped = false;
  const run = async () => {
    for await (const message of stream as AsyncIterable<{ value: string; commit(): Promise<void> }>) {
      let input: unknown;
      try {
        input = JSON.parse(message.value);
      } catch {
        input = null;
      }
      const parsed = TaskEvent.safeParse(input);
      if (!parsed.success) console.warn("Invalid task event ignored");
      let delay = 250;
      while (!stopped) {
        try {
          if (parsed.success) await send(parsed.data);
          await message.commit();
          break;
        } catch {
          console.warn("Task event delivery delayed");
          await sleep(delay);
          delay = Math.min(5000, delay * 2);
        }
      }
      if (stopped) break;
    }
  };
  const running = run().catch(() => {
    if (!stopped) console.error("Task event stream stopped. Polling fallback remains active.");
  });
  return {
    async close() {
      stopped = true;
      await stream.close();
      await consumer.close(true);
      await running;
    },
  };
}

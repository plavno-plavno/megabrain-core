import { Producer, stringSerializers } from "@platformatic/kafka";
import { ChatIndexEvent, SPACE_EVENTS_TOPIC } from "@megabrain/contracts";
import { externalChatCall, externalChatEnabled } from "@megabrain/space";

export function startChatRelay(tenant: string, brokers: string[]) {
  if (!externalChatEnabled()) return;
  const producer = new Producer({
    clientId: "meridian-chat-index",
    bootstrapBrokers: brokers,
    serializers: stringSerializers,
    retries: 0,
  });
  let busy: Promise<void> | undefined;
  async function drain() {
    const batch = ChatIndexEvent.array().parse(await externalChatCall({ op: "pending", tenant }));
    if (batch.length)
      await producer.send({
        messages: batch.map((e) => ({ topic: SPACE_EVENTS_TOPIC, key: e.bindingId, value: JSON.stringify(e) })),
      });
  }
  const timer = setInterval(() => {
    if (!busy)
      busy = drain()
        .catch(() => console.error("Chat index relay unavailable"))
        .finally(() => {
          busy = undefined;
        });
  }, 2000);
  return {
    async close() {
      clearInterval(timer);
      await busy;
      await producer.close();
    },
  };
}
export function chatIndexActivity(tenant: string, embed: (body: string) => Promise<number[] | undefined>) {
  return async (raw: unknown) => {
    const event = ChatIndexEvent.parse(raw);
    if (event.tenant !== tenant) throw new Error("foreign_tenant");
    const result = (await externalChatCall({ op: "prepare", tenant, event })) as { text?: string; skip?: boolean };
    if (result.skip) return;
    const vector = result.text ? await embed(result.text).catch(() => undefined) : undefined;
    await externalChatCall({ op: "commit", tenant, event, vector });
  };
}

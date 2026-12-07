import { Producer, stringSerializers } from "@platformatic/kafka";
import { CORTEX_EVENTS_TOPIC, type CortexEvent } from "@megabrain/contracts/cortex";

/** Публикация событий `mb.cortex.events`. */
export interface EventPublisher {
  publish(event: CortexEvent): Promise<void>;
  close(): Promise<void>;
}

/** Хранит события в памяти — для тестов без шины. */
export class MemoryEventPublisher implements EventPublisher {
  readonly events: CortexEvent[] = [];
  async publish(event: CortexEvent): Promise<void> {
    this.events.push(event);
  }
  async close(): Promise<void> {}
}

/** Публикует в Redpanda; ключ сообщения — клиент, чтобы события одного клиента шли по порядку. */
export class KafkaEventPublisher implements EventPublisher {
  private readonly producer: Producer<string, string, string, string>;
  constructor(brokers: string[]) {
    this.producer = new Producer({ clientId: "megabrain-cortex-stub", bootstrapBrokers: brokers, serializers: stringSerializers });
  }
  async publish(event: CortexEvent): Promise<void> {
    await this.producer.send({ messages: [{ topic: CORTEX_EVENTS_TOPIC, key: event.tenant, value: JSON.stringify(event) }] });
  }
  async close(): Promise<void> {
    await this.producer.close();
  }
}

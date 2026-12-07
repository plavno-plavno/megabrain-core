#!/usr/bin/env node
// Заглушка cortex. Окружение: MB_CORTEX_STUB_CONFIG (путь к данным), PORT, MB_KAFKA_BROKERS (необязательно).
import { fileURLToPath } from "node:url";
import { loadStubConfig } from "./config.js";
import { KafkaEventPublisher, MemoryEventPublisher, type EventPublisher } from "./events.js";
import { createSigningKey } from "./keys.js";
import { buildStubServer } from "./server.js";

const configPath = process.env.MB_CORTEX_STUB_CONFIG ?? fileURLToPath(new URL("../fixtures/stub.json", import.meta.url));
const config = await loadStubConfig(configPath);
const brokers = process.env.MB_KAFKA_BROKERS?.split(",").filter(Boolean);
const events: EventPublisher = brokers?.length ? new KafkaEventPublisher(brokers) : new MemoryEventPublisher();
const { app } = buildStubServer({ config, key: await createSigningKey(), events });
const port = Number(process.env.PORT ?? 8091);
await app.listen({ host: process.env.HOST ?? "127.0.0.1", port });
console.log(`cortex-stub listening on :${port} (tenant ${config.tenant}, events ${brokers?.length ? "kafka" : "memory"})`);

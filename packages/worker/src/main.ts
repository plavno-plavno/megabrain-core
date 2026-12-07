#!/usr/bin/env node
// Процесс исполняющего контура. Роли (MB_ROLES: harness, farm, tools), клиент установки (MB_TENANT) и Build ID
// (MB_BUILD_ID) — из окружения; полный перечень — docs/runbook/deploy.md, «Переменные окружения».
import { DeviceRevocations } from "@megabrain/stream";
import { loadProcessConfig } from "./config.js";
import { startCortexEventsConsumer } from "./cortex-events.js";
import { createRuntime } from "./runtime.js";

const config = loadProcessConfig();
const rt = await createRuntime(config);
// Потребитель событий cortex — в процессах с очередями инструментов: он сигналит workflow и пишет отзывы устройств.
const events =
  config.kafkaBrokers && config.roles.includes("tools")
    ? await startCortexEventsConsumer([...config.kafkaBrokers], { client: rt.client, redis: rt.redis, revocations: new DeviceRevocations(rt.redis), notifications: rt.notifications })
    : undefined;
let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  await events?.close();
  await rt.shutdown();
};
process.once("SIGTERM", () => void stop());
process.once("SIGINT", () => void stop());
await rt.run();
await stop();

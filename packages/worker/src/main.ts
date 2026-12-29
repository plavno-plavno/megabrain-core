#!/usr/bin/env node
// Execution plane process. Roles (MB_ROLES: harness, farm, tools), tenant (MB_TENANT), and Build ID
// (MB_BUILD_ID) from env; full list in docs/runbook/deploy.md, "Environment Variables".
import { DeviceRevocations, SpaceRevocations } from "@megabrain/stream";
import { loadProcessConfig } from "./config.js";
import { startChatRelay } from "./chat-index.js";
import { startSpaceEventsConsumer } from "./context-ingest.js";
import { startCortexEventsConsumer } from "./cortex-events.js";
import { createRuntime } from "./runtime.js";

const config = loadProcessConfig();
const rt = await createRuntime(config);
// Cortex event consumer runs in processes with tool queues: it signals workflows and writes device/space revocations.
const events =
  config.kafkaBrokers && config.roles.includes("tools")
    ? await startCortexEventsConsumer([...config.kafkaBrokers], {
        client: rt.client,
        redis: rt.redis,
        revocations: new DeviceRevocations(rt.redis),
        spaceRevocations: new SpaceRevocations(rt.redis),
        notifications: rt.notifications,
        onEmbeddingModelChanged: () => {
          rt.embeddingClient.invalidateCache();
        },
        onRerankerModelChanged: () => {
          rt.rerankerClient.invalidateCache();
        },
        onUserDepartmentChanged: () => {
          rt.invalidateDepartmentsCache();
        },
        onConnectionCatalogChanged: (ev) => rt.syncDbCatalog(ev),
        onRuntimeCacheInvalidate: (ev) => rt.invalidateRuntimeCaches(ev),
      })
    : undefined;
const spaceEvents =
  config.kafkaBrokers && config.roles.includes("tools")
    ? await startSpaceEventsConsumer([...config.kafkaBrokers], { client: rt.client })
    : undefined;
const chatRelay = spaceEvents ? startChatRelay(config.namespace, [...config.kafkaBrokers!]) : undefined;
let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  await chatRelay?.close();
  await spaceEvents?.close();
  await events?.close();
  await rt.shutdown();
};
process.once("SIGTERM", () => void stop());
process.once("SIGINT", () => void stop());
await rt.run();
await stop();

#!/usr/bin/env node
// Процесс воркера: роль, namespace и Build ID берутся из окружения (MB_WORKER_ROLE, MB_TENANT, MB_BUILD_ID).
import { NativeConnection } from "@temporalio/worker";
import { loadWorkerConfig } from "./config.js";
import { createWorkflowWorker } from "./create-worker.js";

const config = loadWorkerConfig();
const connection = await NativeConnection.connect({ address: config.temporalAddress });
try {
  const worker = await createWorkflowWorker({ connection, ...config });
  await worker.run();
} finally {
  await connection.close();
}

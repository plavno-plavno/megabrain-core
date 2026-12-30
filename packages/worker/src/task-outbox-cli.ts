#!/usr/bin/env node
import { setTimeout as sleep } from "node:timers/promises";
import { Producer, stringSerializers } from "@platformatic/kafka";
import { Pool } from "pg";
import { publishTaskBatch, taskTopic } from "./task-outbox.js";

const tenant = process.env.MB_TENANT ?? "";
const topic = taskTopic(tenant);
const brokers = process.env.MB_KAFKA_BROKERS?.split(",")
  .map((s) => s.trim())
  .filter(Boolean);
if (!brokers?.length || !process.env.PGDATABASE || !process.env.PGUSER || !process.env.PGHOST) {
  throw new Error("Configure MB_KAFKA_BROKERS and PGHOST, PGDATABASE, PGUSER for the task outbox");
}
const pool = new Pool({
  max: 1,
  application_name: "mb-task-outbox",
  connectionTimeoutMillis: 5000,
  statement_timeout: 10000,
  idle_in_transaction_session_timeout: 60000,
});
pool.on("error", () => console.error("Task outbox database connection interrupted"));
const producer = new Producer({
  bootstrapBrokers: brokers,
  clientId: "mb-task-outbox",
  serializers: stringSerializers,
  acks: -1,
  autocreateTopics: false,
});
const stop = new AbortController();
for (const sig of ["SIGINT", "SIGTERM"]) process.once(sig, () => stop.abort());
let failures = 0;
console.log("Task outbox started", topic);
try {
  while (!stop.signal.aborted) {
    let delay = 1000;
    try {
      const count = await publishTaskBatch(pool, tenant, async (messages) => {
        const { offsets } = await producer.send({ messages });
        // A batch may return one offset per partition.
        if (!offsets?.length || offsets.some((o) => o.offset < 0n)) throw new Error("No broker acknowledgement");
      });
      if (failures) console.log("Task outbox recovered");
      failures = 0;
      if (count) {
        console.log("Task events published", count);
        continue;
      }
    } catch {
      failures++;
      delay = Math.min(30000, 500 * 2 ** Math.min(6, failures));
      console.error("Task event delivery delayed", { failures, retryMs: delay });
    }
    await sleep(delay, undefined, { signal: stop.signal }).catch(() => undefined);
  }
} finally {
  await Promise.all([producer.close(), pool.end()]);
}

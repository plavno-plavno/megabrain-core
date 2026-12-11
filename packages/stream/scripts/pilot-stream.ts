// Pilot 2.3: StreamPort (Redis Streams) load test. 300 conversations × 3 devices; each conversation receives
// chunked model responses. Devices are distributed across three gateway instances (StreamHub).
// Usage: node --experimental-strip-types scripts/pilot-stream.ts [conversations] [chunks] [chunks/s]
import { randomUUID } from "node:crypto";
import { RedisStreamPort, StreamHub } from "../dist/index.js";

const dialogs = Number(process.argv[2] ?? 300);
const deltasPerResponse = Number(process.argv[3] ?? 300);
const rate = Number(process.argv[4] ?? 100); // chunks per second per conversation
const devices = 3;
const url = process.env.MB_REDIS_URL ?? "redis://127.0.0.1:16379";
const prefix = `pilot:${randomUUID().slice(0, 8)}:`;

const publisher = new RedisStreamPort({ redis: url, keyPrefix: prefix, maxLength: 5_000, retentionSec: 600 });
const hubPorts = Array.from({ length: devices }, () => new RedisStreamPort({ redis: url, keyPrefix: prefix }));
const hubs = hubPorts.map((p) => new StreamHub(p, 1_000));
const memBefore = Number(/used_memory:(\d+)/.exec(await publisher.redis.info("memory"))?.[1]);

const latencies: number[] = [];
let received = 0;
const expected = dialogs * devices * (deltasPerResponse + 1);
for (let d = 0; d < dialogs; d += 1) {
  for (const hub of hubs) {
    await hub.subscribe(`harness/acme/user:${d}`, undefined, (e) => {
      received += 1;
      if (e.type === "assistant.delta") latencies.push(Date.now() - Number(e.text));
    });
  }
}

const t0 = Date.now();
await Promise.all(
  Array.from({ length: dialogs }, async (_, d) => {
    const key = `harness/acme/user:${d}`;
    await new Promise((r) => setTimeout(r, Math.random() * 1000));
    for (let i = 0; i < deltasPerResponse; i += 1) {
      await publisher.publish(key, { type: "assistant.delta", responseId: "r1", text: String(Date.now()) });
      await new Promise((r) => setTimeout(r, 1000 / rate));
    }
    await publisher.publish(key, { type: "assistant.message", responseId: "r1", text: "done" });
  }),
);
const deadline = Date.now() + 30_000;
while (received < expected && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
const elapsed = (Date.now() - t0) / 1000;
const memAfter = Number(/used_memory:(\d+)/.exec(await publisher.redis.info("memory"))?.[1]);
latencies.sort((a, b) => a - b);
const pct = (p: number) => latencies[Math.min(latencies.length - 1, Math.floor((p / 100) * latencies.length))];
const published = dialogs * (deltasPerResponse + 1);
console.log(
  JSON.stringify(
    {
      dialogs,
      devices,
      deltasPerResponse,
      ratePerDialog: rate,
      published,
      publishedPerSec: Math.round(published / elapsed),
      delivered: received,
      expected,
      lost: expected - received,
      latencyMs: { p50: pct(50), p95: pct(95), p99: pct(99), max: latencies[latencies.length - 1] },
      redisMemoryMB: +((memAfter - memBefore) / 1024 / 1024).toFixed(1),
      bytesPerEvent: Math.round((memAfter - memBefore) / published),
      elapsedSec: +elapsed.toFixed(1),
    },
    null,
    2,
  ),
);
for (const k of await publisher.redis.keys(`${prefix}*`)) await publisher.redis.del(k);
await Promise.all(hubs.map((h) => h.close()));
await Promise.all([publisher, ...hubPorts].map((p) => p.close()));

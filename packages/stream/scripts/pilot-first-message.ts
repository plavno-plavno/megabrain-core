// Run after pnpm build. Use a disposable Redis instance, not the application database.
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { RedisStreamPort, StreamHub } from "../dist/index.js";

const redis = process.env.PILOT_REDIS_SOCKET ? { path: process.env.PILOT_REDIS_SOCKET } : process.env.PILOT_REDIS_URL;
if (!redis) throw new Error("Set PILOT_REDIS_SOCKET or PILOT_REDIS_URL for a test Redis instance");
const rounds = 20;
const port = new RedisStreamPort({ redis, keyPrefix: "pilot:" + randomUUID() + ":", retentionSec: 60 });
const hub = new StreamHub(port, 200);
const timings: Record<string, number[]> = { baseline: [], wake: [] };

try {
  await hub.subscribe("personal", undefined, () => {});
  // Simulate an explicit signal to the blocked reader, without modifying the production hub.
  await hub.subscribe("wake", undefined, () => {});
  await sleep(100);
  for (let i = 0; i < rounds * 2; i++) {
    const signal = i % 2 === 1;
    const key = "new-" + i;
    // Allow the existing XREAD to block before joining another stream.
    await sleep(30);
    const received = Promise.withResolvers<void>();
    const sub = await hub.subscribe(key, undefined, (event) => {
      if (event.type === "thread.message" && event.messageId === key) received.resolve();
    });
    if (sub.stale === true) throw new Error("Unexpected stale cursor");
    const deadline = setTimeout(() => received.reject(new Error("First message timed out")), 5000);
    try {
      const start = performance.now();
      if (signal) {
        await port.publish("wake", { type: "assistant.delta", responseId: "pilot", text: "wake" });
      }
      await port.publish(key, {
        type: "thread.message",
        messageId: key,
        text: "test",
        spaceId: "spc_test",
        threadId: "thr_test",
        author: { kind: "user", id: "user:1", name: "Test" },
      });
      await received.promise;
      timings[signal ? "wake" : "baseline"]!.push(performance.now() - start);
    } finally {
      clearTimeout(deadline);
      sub.unsubscribe();
    }
  }
  for (const [name, times] of Object.entries(timings)) {
    times.sort((a, b) => a - b);
    const p = (q: number) => times[Math.ceil(q * times.length) - 1]!.toFixed(2);
    console.log(name, "n", times.length, "p50", p(0.5), "p95", p(0.95), "ms");
  }
} finally {
  await hub.close();
  await port.close();
}

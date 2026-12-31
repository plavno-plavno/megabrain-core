// After pnpm build. Uses a synthetic provider and a disposable Redis instance.
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { MockActivityEnvironment } from "@temporalio/testing";
import { RedisStreamPort } from "@megabrain/stream";
import { streamDeltaSink } from "../dist/run/stream-sink.js";
import { createModelActivities } from "../dist/model/activity.js";
import assert from "node:assert/strict";

const redis = process.env.PILOT_REDIS_URL;
if (!redis) throw Error("Set PILOT_REDIS_URL for an isolated test instance");
const port = new RedisStreamPort({ redis, keyPrefix: "pilot:" + randomUUID() + ":", retentionSec: 60 });
const times = [];
let start;
const original = port.publishFast.bind(port);
port.publishFast = async (key, draft) => {
  const result = await original(key, draft);
  if (draft.text === "one") times.push(performance.now() - start);
  return result;
};
const activity = createModelActivities({
  sink: streamDeltaSink(port),
  port: { async call(_, hooks) {
    start = performance.now();
    await hooks.onDelta("one");
    await sleep(65);
    await hooks.onDelta(" two");
    await hooks.onDelta(" three");
    return { text: "one two three", toolCalls: [], finishReason: "stop", usage: { inputTokens: 1, outputTokens: 3, totalTokens: 4 } };
  } },
});
try {
  const env = new MockActivityEnvironment();
  for (let i = 0; i <= 30; i++) {
    const key = "thread/test/space/" + i;
    await env.run(activity.callModel, { request: { model: { provider: "pilot", id: "test" }, messages: [], tools: [] },
      stream: { key, responseId: "r" } });
    const { records } = await port.readAfter(key);
    assert.equal(records.map(r => r.event.text).join(""), "one two three");
  }
  assert.equal(times.length, 31);
  const samples = times.slice(1).sort((a, b) => a - b);
  console.log({ n: samples.length, p50: samples[14].toFixed(2), p95: samples[28].toFixed(2), unit: "ms" });
} finally {
  await port.close();
}

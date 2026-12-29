import { randomUUID } from "node:crypto";
import { MockActivityEnvironment } from "@temporalio/testing";
import { RedisStreamPort } from "@megabrain/stream";
import { afterAll, describe, expect, it } from "vitest";
import { createModelActivities } from "../model/activity.js";
import { AiSdkModelPort } from "../model/ai-sdk.js";
import { FakeLanguageModel } from "../testing/fake-model.js";
import { createStreamActivities, streamDeltaSink } from "./stream-sink.js";

// Task 8.3: model chunks and workflow events go to the stream; reset on call retry.
const port = new RedisStreamPort({ redis: process.env.MB_REDIS_URL ?? "redis://127.0.0.1:16379", keyPrefix: `test:${randomUUID().slice(0, 8)}:` });
afterAll(async () => {
  for (const k of await port.redis.keys(`${port.key("")}*`)) await port.redis.del(k);
  await port.close();
});

describe("client-gateway: Стрим ответа ассистента (activity)", () => {
  it("client-gateway: Потоковый ответ — фрагменты модели публикуются в поток с курсорами", async () => {
    const key = `harness/acme/user:${randomUUID().slice(0, 6)}`;
    const acts = createModelActivities({ port: new AiSdkModelPort(() => new FakeLanguageModel([{ text: ["При", "вет"] }])), sink: streamDeltaSink(port) });
    await new MockActivityEnvironment().run(acts.callModel, { request: { model: { provider: "f", id: "x" }, messages: [{ role: "user", content: "hi" }], tools: [] }, stream: { key, responseId: "r1" } });
    await createStreamActivities(port).publishStream({ streamKey: key, events: [{ type: "assistant.message", responseId: "r1", text: "Привет" }] });
    const read = await port.readAfter(key, undefined);
    expect(read.stale).toBe(false);
    expect(read.records.at(-1)?.event.type).toBe("assistant.message");
    const deltaText = read.records
      .filter((r) => r.event.type === "assistant.delta")
      .map((r) => (r.event.type === "assistant.delta" ? r.event.text : ""))
      .join("");
    expect(deltaText).toBe("Привет");
    expect(read.records.every((r) => r.cursor && r.event.cursor === r.cursor)).toBe(true);
  });

  it("client-gateway: Вызов модели повторён после сбоя — сначала сброс частичного ответа", async () => {
    const key = `harness/acme/user:${randomUUID().slice(0, 6)}`;
    const acts = createModelActivities({ port: new AiSdkModelPort(() => new FakeLanguageModel([{ text: ["ок"] }])), sink: streamDeltaSink(port) });
    await new MockActivityEnvironment({ attempt: 2 }).run(acts.callModel, { request: { model: { provider: "f", id: "x" }, messages: [{ role: "user", content: "hi" }], tools: [] }, stream: { key, responseId: "r2" } });
    const read = await port.readAfter(key, undefined);
    expect(read.records.map((r) => r.event.type)).toEqual(["assistant.reset", "assistant.delta"]);
  });
});

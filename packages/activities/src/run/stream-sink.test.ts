import { MockActivityEnvironment } from "@temporalio/testing";
import { StreamEvent, type StreamEventDraft } from "@megabrain/contracts";
import type { RedisStreamPort } from "@megabrain/stream";
import { describe, expect, it, vi } from "vitest";
import { createModelActivities } from "../model/activity.js";
import { AiSdkModelPort } from "../model/ai-sdk.js";
import { FakeLanguageModel } from "../testing/fake-model.js";
import { streamDeltaSink } from "./stream-sink.js";

function createRecordingPort() {
  const published: Array<{ fast: boolean; streamKey: string; draft: StreamEventDraft }> = [];
  let seq = 1;
  const port = {
    publish: vi.fn(async (streamKey: string, draft: StreamEventDraft) => {
      published.push({ fast: false, streamKey, draft });
      return { ...draft, cursor: `1000-${seq++}` } as StreamEvent;
    }),
    publishFast: vi.fn(async (streamKey: string, draft: StreamEventDraft) => {
      published.push({ fast: true, streamKey, draft });
      return { ...draft, cursor: `1000-${seq++}` } as StreamEvent;
    }),
  } as unknown as RedisStreamPort;
  return { port, published };
}

describe("streamDeltaSink coalescing (perf-commonize-stage-2, Task 1.2)", () => {
  it("сокращает число XADD минимум в 10× на 100 токенах за ~120 мс при 100% побайтовом совпадении текста", async () => {
    const { port, published } = createRecordingPort();
    const sink = streamDeltaSink(port, { coalesceMs: 40, maxBufferBytes: 4096 });
    const parseSpy = vi.spyOn(StreamEvent, "parse");

    try {
      const tokens = Array.from({ length: 100 }, (_, i) => `tok${i} `);
      for (let i = 0; i < tokens.length; i += 1) {
        await sink.delta("harness/acme/u1", "resp-1", tokens[i]!);
        if (i % 10 === 9) {
          await new Promise((r) => setTimeout(r, 12));
        }
      }
      await sink.flush!("harness/acme/u1", "resp-1");

      // 100 tokens over ~120ms with 40ms coalescing => <= 10 XADD writes (>= 10x reduction!)
      expect(published.length).toBeGreaterThanOrEqual(1);
      expect(published.length).toBeLessThanOrEqual(10);
      expect(published.every((p) => p.fast)).toBe(true);
      const assembled = published
        .map((p) => (p.draft.type === "assistant.delta" ? p.draft.text : ""))
        .join("");
      expect(assembled).toBe(tokens.join(""));
      expect(parseSpy).not.toHaveBeenCalled();
    } finally {
      parseSpy.mockRestore();
    }
  });

  it("сбрасывает буфер перед reset(), по достижении maxBufferBytes и при завершении шага AiSdkModelPort", async () => {
    const { port, published } = createRecordingPort();
    const sink = streamDeltaSink(port, { coalesceMs: 50, maxBufferBytes: 10 });

    // 1. Threshold flush: 6 + 6 = 12 bytes >= 10 -> immediate flush
    await sink.delta("s1", "r1", "hello ");
    expect(published).toHaveLength(0);
    await sink.delta("s1", "r1", "world!");
    expect(published).toHaveLength(1);
    expect(published[0]!.draft).toMatchObject({ type: "assistant.delta", text: "hello world!" });

    // 2. Buffered delta flushed BEFORE reset() in strict order
    await sink.delta("s1", "r1", "partial");
    expect(published).toHaveLength(1);
    await sink.reset("s1", "r1");
    expect(published).toHaveLength(3);
    expect(published[1]!.draft).toMatchObject({ type: "assistant.delta", text: "partial" });
    expect(published[2]!.draft).toMatchObject({ type: "assistant.reset", responseId: "r1" });

    // 3. End-of-step flush via AiSdkModelPort + createModelActivities guarantees zero lost trailing text
    const { port: port2, published: pub2 } = createRecordingPort();
    const acts = createModelActivities({
      port: new AiSdkModelPort(() => new FakeLanguageModel([{ text: ["При", "вет", ", ", "мир!"] }])),
      sink: streamDeltaSink(port2, { coalesceMs: 50, maxBufferBytes: 4096 }),
    });
    await new MockActivityEnvironment().run(acts.callModel, {
      request: { model: { provider: "f", id: "x" }, messages: [{ role: "user", content: "hi" }], tools: [] },
      stream: { key: "s2", responseId: "r2" },
    });
    expect(pub2).toHaveLength(2);
    expect(pub2[0]!.fast).toBe(true);
    expect(pub2[0]!.draft).toMatchObject({ type: "assistant.delta", responseId: "r2", text: "При" });
    expect(pub2[1]!.draft).toMatchObject({ type: "assistant.delta", responseId: "r2", text: "вет, мир!" });
  });
});

it("flushes the first visible text once per step and records only durations and scope", async () => {
  const { port, published } = createRecordingPort();
  const onFirstText = vi.fn();
  const acts = createModelActivities({
    sink: streamDeltaSink(port, { coalesceMs: 5000 }), onFirstText,
    port: { async call(_, hooks) {
      await hooks!.onDelta?.(" ");
      expect(published).toHaveLength(0);
      await hooks!.onDelta?.("hello");
      expect(published[0]?.draft).toMatchObject({ text: " hello", runId: "private" });
      await hooks!.onDelta?.(" world");
      expect(published).toHaveLength(1);
      return { text: " hello world", toolCalls: [], finishReason: "stop", usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 } };
    } },
  });
  await new MockActivityEnvironment().run(acts.callModel, {
    request: { model: { provider: "f", id: "x" }, messages: [], tools: [] },
    stream: { key: "s", responseId: "r", meta: { spaceId: "s", threadId: "t", runId: "private" } },
  });
  expect(published[1]?.draft).toMatchObject({ text: " world" });
  expect(onFirstText.mock.calls).toEqual([[{ scope: "space", queueMs: expect.any(Number), setupMs: expect.any(Number),
    modelMs: expect.any(Number), publishMs: expect.any(Number) }]]);
});

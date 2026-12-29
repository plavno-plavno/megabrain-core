import type { LanguageModelV4, LanguageModelV4CallOptions, LanguageModelV4StreamPart } from "@ai-sdk/provider";

export interface FakeUsage {
  readonly inputTokens?: number;
  readonly cachedInputTokens?: number;
  readonly outputTokens?: number;
}

/** Fake model step: chunked text and/or tool calls, or an error. */
export type FakeStep =
  | {
      readonly text?: readonly string[];
      readonly finishReason?: "stop" | "tool-calls" | "content-filter" | "length";
      readonly toolCalls?: readonly { id: string; name: string; input: unknown }[];
      readonly delayMs?: number;
      readonly usage?: FakeUsage;
    }
  | { readonly error: unknown };

const defaultUsage = { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } };

function buildFakeUsage(u?: FakeUsage) {
  if (!u) return defaultUsage;
  const totalIn = u.inputTokens ?? 10;
  const cacheRead = u.cachedInputTokens ?? 0;
  const noCache = Math.max(0, totalIn - cacheRead);
  const totalOut = u.outputTokens ?? 5;
  return {
    inputTokens: { total: totalIn, noCache, cacheRead, cacheWrite: 0 },
    outputTokens: { total: totalOut, text: totalOut, reasoning: 0 },
  };
}

/**
 * Fake AI SDK model for `ModelPort` tests: each call pops the next step from the list.
 * `calls` records call parameters for asserting the passed messages and tools.
 */
/** Scripted model response for a specific request. */
export interface ScriptedReply {
  readonly text?: readonly string[];
  readonly toolCalls?: readonly { id: string; name: string; input: unknown }[];
  /** Delay before each stream chunk, ms. */
  readonly delayMs?: number;
  readonly usage?: FakeUsage;
}

/**
 * Model that responds based on request content — for end-to-end tests where multiple workflows run concurrently.
 * `script` receives the AI SDK call parameters (prompt and provider-named tools).
 */
export class ScriptedLanguageModel implements LanguageModelV4 {
  readonly specificationVersion = "v4" as const;
  readonly provider = "scripted";
  readonly modelId = "scripted";
  readonly supportedUrls = {};
  readonly calls: LanguageModelV4CallOptions[] = [];
  constructor(private readonly script: (options: LanguageModelV4CallOptions) => ScriptedReply) {}
  doGenerate(): never {
    throw new Error("ScriptedLanguageModel supports streaming only");
  }
  async doStream(options: LanguageModelV4CallOptions) {
    this.calls.push(options);
    return new FakeLanguageModel([this.script(options)]).doStream(options);
  }
}

export class FakeLanguageModel implements LanguageModelV4 {
  readonly specificationVersion = "v4" as const;
  readonly provider = "fake";
  readonly modelId = "fake-model";
  readonly supportedUrls = {};
  readonly calls: LanguageModelV4CallOptions[] = [];
  private next = 0;

  constructor(private readonly steps: readonly FakeStep[]) {}

  doGenerate(): never {
    throw new Error("FakeLanguageModel supports streaming only");
  }

  async doStream(options: LanguageModelV4CallOptions) {
    this.calls.push(options);
    const step = this.steps[Math.min(this.next, this.steps.length - 1)];
    this.next += 1;
    if (!step) throw new Error("no fake steps");
    if ("error" in step) throw step.error;
    const parts: LanguageModelV4StreamPart[] = [{ type: "stream-start", warnings: [] }];
    if (step.text?.length) {
      parts.push({ type: "text-start", id: "t1" });
      for (const delta of step.text) parts.push({ type: "text-delta", id: "t1", delta });
      parts.push({ type: "text-end", id: "t1" });
    }
    for (const c of step.toolCalls ?? []) {
      parts.push({ type: "tool-call", toolCallId: c.id, toolName: c.name, input: JSON.stringify(c.input) });
    }
    parts.push({
      type: "finish",
      usage: buildFakeUsage(step.usage),
      finishReason: { unified: step.finishReason ?? (step.toolCalls?.length ? "tool-calls" : "stop"), raw: undefined },
    });
    const delayMs = step.delayMs ?? 0;
    const signal = options.abortSignal;
    const stream = new ReadableStream<LanguageModelV4StreamPart>({
      async start(controller) {
        for (const p of parts) {
          if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
          if (signal?.aborted) {
            controller.error(signal.reason ?? new Error("aborted"));
            return;
          }
          controller.enqueue(p);
        }
        controller.close();
      },
    });
    return { stream };
  }
}

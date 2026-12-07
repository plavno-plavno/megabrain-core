import type { LanguageModelV4, LanguageModelV4CallOptions, LanguageModelV4StreamPart } from "@ai-sdk/provider";

/** Шаг поддельной модели: текст по частям и/или вызовы инструментов, либо ошибка. */
export type FakeStep =
  | { readonly text?: readonly string[]; readonly toolCalls?: readonly { id: string; name: string; input: unknown }[]; readonly delayMs?: number }
  | { readonly error: unknown };

const usage = { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } };

/**
 * Поддельная модель AI SDK для тестов `ModelPort`: каждый вызов берёт следующий шаг из списка.
 * `calls` хранит параметры вызовов — по ним проверяются переданные сообщения и инструменты.
 */
/** Ответ сценарной модели на конкретный запрос. */
export interface ScriptedReply {
  readonly text?: readonly string[];
  readonly toolCalls?: readonly { id: string; name: string; input: unknown }[];
  /** Задержка перед каждой частью потока, мс. */
  readonly delayMs?: number;
}

/**
 * Модель, отвечающая по содержимому запроса — для сквозных тестов, где одновременно идут несколько workflow.
 * `script` получает параметры вызова AI SDK (prompt и инструменты с именами провайдера).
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
      usage,
      finishReason: { unified: step.toolCalls?.length ? "tool-calls" : "stop", raw: undefined },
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

import { APICallError, type LanguageModelV4 } from "@ai-sdk/provider";
import { jsonSchema, Output, streamText, tool, type ModelMessage, type ToolSet } from "ai";
import {
  ModelError,
  type ChatMessage,
  type ModelCallHooks,
  type ModelPort,
  type ModelRequest,
  type ModelResponse,
  type ToolCallRequest,
} from "./port.js";
import { ToolNameMap } from "./tool-names.js";

/** Resolves an AI SDK model by its spec reference; providers are wired by the worker (secrets live only there). */
export type LanguageModelResolver = (ref: ModelRequest["model"]) => LanguageModelV4 | Promise<LanguageModelV4>;

const MAX_RETRY_AFTER_MS = 300_000;

function retryAfterMs(headers: Record<string, string> | undefined): number | undefined {
  const value = headers?.["retry-after"]?.trim();
  if (!value) return undefined;
  let ms = Number(value) * 1000;
  if (!Number.isFinite(ms)) ms = Date.parse(value) - Date.now();
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  return Math.min(ms, MAX_RETRY_AFTER_MS);
}

/**
 * Retry decision for a provider error: 408, 429, and 5xx are retryable (respecting `Retry-After`),
 * other 4xx are not. Network errors without a response are retryable.
 */
export function classifyModelError(e: unknown): ModelError {
  if (e instanceof ModelError) return e;
  if (APICallError.isInstance(e)) {
    const status = e.statusCode;
    const retryable = status === undefined ? e.isRetryable : status === 408 || status === 429 || status >= 500;
    return new ModelError(`model provider: ${e.message}`, retryable, status, retryable ? retryAfterMs(e.responseHeaders) : undefined);
  }
  const message = e instanceof Error ? e.message : String(e);
  return new ModelError(`model call failed: ${message}`, true);
}

function toModelMessages(messages: readonly ChatMessage[], names: ToolNameMap): ModelMessage[] {
  return messages.map((m): ModelMessage => {
    switch (m.role) {
      case "user":
        return { role: "user", content: m.content };
      case "assistant":
        return {
          role: "assistant",
          content: [
            ...(m.content ? [{ type: "text" as const, text: m.content }] : []),
            ...(m.toolCalls ?? []).map((c) => ({
              type: "tool-call" as const,
              toolCallId: c.id,
              toolName: names.providerName(c.tool),
              input: c.input,
            })),
          ],
        };
      case "tool":
        return {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: m.toolCallId,
              toolName: names.providerName(m.tool),
              output: m.isError ? { type: "error-json", value: m.output as never } : { type: "json", value: m.output as never },
            },
          ],
        };
    }
  });
}

/** AI SDK implementation of `ModelPort`: one model step per call, client retries disabled. */
export class AiSdkModelPort implements ModelPort {
  constructor(private readonly resolve: LanguageModelResolver) {}

  async call(req: ModelRequest, hooks: ModelCallHooks = {}): Promise<ModelResponse> {
    const keys = new Set<string>(req.tools.map((t) => t.key));
    for (const m of req.messages) {
      if (m.role === "tool") keys.add(m.tool);
      if (m.role === "assistant") for (const c of m.toolCalls ?? []) keys.add(c.tool);
    }
    const names = new ToolNameMap([...keys]);
    const tools: ToolSet = {};
    for (const t of req.tools) {
      tools[names.providerName(t.key)] = tool({ description: t.description, inputSchema: jsonSchema(t.inputSchema) });
    }
    const reasoning = req.model.reasoning;
    let streamError: unknown;
    try {
      const model = await this.resolve(req.model);
      const result = streamText({
        model,
        ...(req.system ? { system: req.system } : {}),
        messages: toModelMessages(req.messages, names),
        ...(req.tools.length ? { tools } : {}),
        ...(req.responseSchema ? { output: Output.object({ schema: jsonSchema(req.responseSchema) }) } : {}),
        ...(req.maxOutputTokens ? { maxOutputTokens: req.maxOutputTokens } : {}),
        ...(reasoning && reasoning !== "none"
          ? // Options key is per-provider; AI SDK ignores unrelated keys.
            { providerOptions: { deepseek: { reasoningEffort: reasoning === "medium" ? "high" : reasoning }, openai: { reasoningEffort: reasoning } } }
          : {}),
        maxRetries: 0,
        ...(hooks.signal ? { abortSignal: hooks.signal } : {}),
        onError: ({ error }) => {
          streamError = error;
        },
      });
      try {
        for await (const part of result.fullStream) {
          hooks.onProgress?.();
          if (part.type === "text-delta" && part.text) await hooks.onDelta?.(part.text);
          if (part.type === "error") throw part.error;
        }
      } finally {
        await hooks.onFlush?.();
      }
      if (streamError) throw streamError;
      const toolCalls: ToolCallRequest[] = (await result.toolCalls).map((c) => ({
        id: c.toolCallId,
        // A tool name not provided to the model is passed through as-is: the loop will reject it via spec validation.
        tool: names.key(c.toolName) ?? c.toolName,
        input: c.input,
      }));
      const usage = await result.usage;
      const finish = await result.finishReason;
      const inputTokens = usage.inputTokens ?? 0;
      const cachedInputTokens = Math.max(
        0,
        usage.inputTokenDetails?.cacheReadTokens ??
          (usage as { cachedInputTokens?: number }).cachedInputTokens ??
          0,
      );
      const outputTokens = usage.outputTokens ?? 0;
      return {
        text: await result.text,
        toolCalls,
        ...(req.responseSchema && finish === "stop" ? { object: await result.output } : {}),
        finishReason: finish === "stop" || finish === "tool-calls" || finish === "length" || finish === "content-filter" ? finish : "other",
        usage: {
          inputTokens,
          cachedInputTokens,
          outputTokens,
          totalTokens: usage.totalTokens ?? inputTokens + outputTokens,
        },
      };
    } catch (e) {
      if (hooks.signal?.aborted) throw hooks.signal.reason instanceof Error ? hooks.signal.reason : new Error("model call cancelled");
      throw classifyModelError(e);
    }
  }
}

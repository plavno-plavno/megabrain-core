/**
 * Model invocation port (design, decision 2): "history + tools -> response or tool calls,
 * with streaming chunks". The agent loop knows only this interface; AI SDK and provider are implementation details.
 */

export interface ModelRef {
  readonly provider: string;
  readonly id: string;
  readonly reasoning?: "none" | "low" | "medium" | "high" | undefined;
}

export interface ToolCallRequest {
  /** Tool call identifier from the model. */
  readonly id: string;
  /** Platform tool key: `web.fetch@1`, `mcp:erp/po.create`, `fs.read`. */
  readonly tool: string;
  readonly input: unknown;
}

export type ChatMessage =
  | { readonly role: "user"; readonly content: string }
  | { readonly role: "assistant"; readonly content: string; readonly toolCalls?: readonly ToolCallRequest[] }
  | {
      readonly role: "tool";
      readonly toolCallId: string;
      readonly tool: string;
      readonly output: unknown;
      readonly isError?: boolean;
    };

export interface ModelTool {
  /** Platform tool key; the port translates it into a provider-compatible name. */
  readonly key: string;
  readonly description: string;
  /** Arguments JSON Schema. */
  readonly inputSchema: Record<string, unknown>;
}

export interface ModelRequest {
  readonly model: ModelRef;
  readonly system?: string;
  readonly messages: readonly ChatMessage[];
  readonly tools: readonly ModelTool[];
  readonly maxOutputTokens?: number;
  /** Required response shape without tools (`auto` evaluation, watch condition). */
  readonly responseSchema?: Record<string, unknown>;
}

export interface TokenUsage {
  readonly inputTokens: number;
  readonly cachedInputTokens?: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
}

export interface ModelResponse {
  readonly text: string;
  readonly toolCalls: readonly ToolCallRequest[];
  /** Parsed response when `responseSchema` is set. */
  readonly object?: unknown;
  readonly finishReason: "stop" | "tool-calls" | "length" | "content-filter" | "other";
  readonly usage: TokenUsage;
}

export interface ModelCallHooks {
  readonly signal?: AbortSignal;
  /** Response text delta as it is generated. */
  readonly onDelta?: (text: string) => void | Promise<void>;
  /** Flushes any buffered/coalesced text deltas when the stream ends or aborts. */
  readonly onFlush?: () => void | Promise<void>;
  /** Liveness signal: invoked on every stream chunk. */
  readonly onProgress?: () => void;
}

export interface ModelPort {
  call(request: ModelRequest, hooks?: ModelCallHooks): Promise<ModelResponse>;
}

/** Provider error with a retry decision (design, decision 2: Temporal retries, not the client). */
export class ModelError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly status?: number,
    /** Retry delay from `Retry-After`, in ms. */
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "ModelError";
  }
}

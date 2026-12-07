/**
 * Порт вызова модели (design, решение 2): «история + инструменты → ответ или вызовы инструментов,
 * с потоком фрагментов». Цикл агента знает только этот интерфейс; AI SDK и провайдер — деталь реализации.
 */

export interface ModelRef {
  readonly provider: string;
  readonly id: string;
  readonly reasoning?: "none" | "low" | "medium" | "high" | undefined;
}

export interface ToolCallRequest {
  /** Идентификатор вызова от модели. */
  readonly id: string;
  /** Ключ инструмента платформы: `web.fetch@1`, `mcp:erp/po.create`, `fs.read`. */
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
  /** Ключ инструмента платформы; порт сам переводит его в имя, допустимое у провайдера. */
  readonly key: string;
  readonly description: string;
  /** JSON Schema аргументов. */
  readonly inputSchema: Record<string, unknown>;
}

export interface ModelRequest {
  readonly model: ModelRef;
  readonly system?: string;
  readonly messages: readonly ChatMessage[];
  readonly tools: readonly ModelTool[];
  readonly maxOutputTokens?: number;
  /** Требуемая форма ответа без инструментов (оценка `auto`, условие наблюдения). */
  readonly responseSchema?: Record<string, unknown>;
}

export interface TokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
}

export interface ModelResponse {
  readonly text: string;
  readonly toolCalls: readonly ToolCallRequest[];
  /** Разобранный ответ, если задан `responseSchema`. */
  readonly object?: unknown;
  readonly finishReason: "stop" | "tool-calls" | "length" | "content-filter" | "other";
  readonly usage: TokenUsage;
}

export interface ModelCallHooks {
  readonly signal?: AbortSignal;
  /** Фрагмент текста ответа по мере генерации. */
  readonly onDelta?: (text: string) => void | Promise<void>;
  /** Признак жизни: вызывается на каждой порции потока. */
  readonly onProgress?: () => void;
}

export interface ModelPort {
  call(request: ModelRequest, hooks?: ModelCallHooks): Promise<ModelResponse>;
}

/** Ошибка провайдера с решением о повторе (design, решение 2: повторяет Temporal, не клиент). */
export class ModelError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly status?: number,
    /** Пауза до повтора из `Retry-After`, мс. */
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "ModelError";
  }
}

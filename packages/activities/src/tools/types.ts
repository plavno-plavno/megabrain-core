/** Инструменты, исполняемые activity (спека `tool-execution`). */

export interface ToolCallContext {
  readonly runId: string;
  readonly workflowId: string;
  readonly toolCallId: string;
  /** Ключ операции `workflowId/toolCallId`: по нему инструмент с побочным эффектом отсекает повтор. */
  readonly idempotencyKey: string;
  readonly tenant: string;
  readonly userId: string;
  readonly agentId: string;
  /** Устройство текущей реплики — для локальных инструментов (спека `device-tools-bridge`). */
  readonly deviceId?: string;
  readonly signal: AbortSignal;
  /** Признак жизни долгого вызова. */
  heartbeat(details?: unknown): void;
}

/** Ошибка инструмента, которую получает модель как результат вызова (а не сбой activity). */
export class ToolError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ToolError";
  }
}

export interface ToolHandler {
  /** Ключ без версии (`web.fetch`) или префикс подключения (`mcp:erp`). */
  readonly name: string;
  execute(key: string, input: unknown, ctx: ToolCallContext): Promise<unknown>;
}

export interface ExecuteToolInput {
  readonly runId: string;
  readonly workflowId: string;
  readonly toolCallId: string;
  /** Ключ инструмента платформы: `web.fetch@1`, `mcp:erp/stock.get`. */
  readonly tool: string;
  readonly input: unknown;
  readonly tenant: string;
  readonly userId: string;
  readonly agentId: string;
  readonly deviceId?: string;
}

/** Результат вызова для модели. Крупный результат вынесен в хранилище: в истории — ссылка и выжимка. */
export type ToolOutcome =
  | { readonly ok: true; readonly output: unknown }
  | { readonly ok: true; readonly ref: string; readonly summary: string; readonly size: number }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message: string } };

/** Типы цикла агента (спека `agent-workflow`; design, решения 2, 4, 7, 8). Только данные: код workflow детерминирован. */
import type { AgentEvent, ApprovalPolicy, StreamEventDraft } from "@megabrain/contracts";

export type RunKind = "harness" | "farm";
export type RiskClassName = "read" | "write" | "external" | "irreversible";

export interface ModelRefData {
  readonly provider: string;
  readonly id: string;
  readonly reasoning?: "none" | "low" | "medium" | "high";
}

/** Инструмент, доступный запуску: пересечение спеки и токена, с действующей политикой согласования. */
export interface RunTool {
  readonly key: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  /** Сочетание политики спеки и токена (`combineApproval`). */
  readonly approval: ApprovalPolicy;
  readonly risk: RiskClassName;
  readonly source: "registry" | "mcp" | "system" | "local";
}

export interface RunLimitsData {
  readonly maxSteps: number;
  readonly maxTokens: number;
  readonly timeoutMs: number;
}

/** Всё, что нужно циклу для запуска: результат `prepareRun`. Токен полномочий сюда не входит (design, решение 8). */
export interface RunSetup {
  readonly agent: { readonly id: string; readonly version: number };
  readonly model: ModelRefData;
  readonly system: string;
  readonly tools: readonly RunTool[];
  readonly limits: RunLimitsData;
}

export interface ToolCallData {
  readonly id: string;
  readonly tool: string;
  readonly input: unknown;
}

export type ChatMessageData =
  | { readonly role: "user"; readonly content: string }
  | { readonly role: "assistant"; readonly content: string; readonly toolCalls?: readonly ToolCallData[] }
  | { readonly role: "tool"; readonly toolCallId: string; readonly tool: string; readonly output: unknown; readonly isError?: boolean };

export interface UsageData {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
}

export interface ModelResponseData {
  readonly text: string;
  readonly toolCalls: readonly ToolCallData[];
  readonly finishReason: string;
  readonly usage: UsageData;
}

export type ToolOutcomeData =
  | { readonly ok: true; readonly output: unknown }
  | { readonly ok: true; readonly ref: string; readonly summary: string; readonly size: number }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message: string } };

export type ApprovalScope = "call" | "session";

/** Ожидающий запрос согласования; переносится через Continue-As-New. */
export interface PendingApproval {
  readonly requestId: string;
  readonly toolCallId: string;
  readonly tool: string;
  readonly args: Record<string, unknown>;
  readonly scope: ApprovalScope;
  readonly policy: ApprovalPolicy;
}

export type CallStatus = "new" | "waiting" | "approved" | "rejected" | "done";

/** Вызов инструмента внутри хода: состояние переживает Continue-As-New. */
export interface CallState {
  readonly call: ToolCallData;
  status: CallStatus;
  result?: ChatMessageData;
}

/** Незавершённый ход — переносится, если Continue-As-New случился во время ожидания согласования. */
export interface TurnState {
  steps: number;
  tokens: number;
  /** Активное время хода без ожидания согласований, мс. */
  activeMs: number;
  responseSeq: number;
  localRead: boolean;
  calls: CallState[];
  /** Расход запуска на начало хода: расход хода — разница (для события `turn.completed`). */
  usageStart?: UsageData;
}

export interface QueuedMessage {
  readonly clientMessageId: string;
  readonly text: string;
  /** Файлы пространства владельца, приложенные к реплике. */
  readonly attachments?: readonly string[];
  readonly deviceId?: string;
}

/** Состояние, переносимое через Continue-As-New; `format` — версия формата (design, решение 13). */
export interface CarriedState {
  readonly format: 1;
  /** Диалог целиком или ссылкой в хранилище. */
  readonly messages?: readonly ChatMessageData[];
  readonly transcriptRef?: string;
  readonly queue: readonly QueuedMessage[];
  readonly seenMessageIds: readonly string[];
  readonly decidedRequests: readonly string[];
  readonly onceApproved: readonly string[];
  readonly lastUserActivityMs: number;
  readonly usage: UsageData;
  readonly runStartedMs: number;
  readonly turn?: TurnState;
  readonly pending: readonly PendingApproval[];
  readonly agentVersion: number;
  /** Версия, в переходе на которую cortex отказал (не повторять, пока действующая не сменится). */
  readonly versionRefused?: number;
  /** Текущий диалог harness'а и архив прежних (спека `harness`, «Несколько диалогов пользователя»). */
  readonly conversation?: { readonly id: string; readonly updatedMs: number };
  readonly archive?: readonly ArchivedConversation[];
}

/** Диалог в архиве harness'а: текст лежит в хранилище по ссылке. */
export interface ArchivedConversation {
  readonly id: string;
  readonly title: string;
  readonly updatedAt: string;
  readonly messageCount: number;
  readonly ref: string;
}

export interface AgentRunInput {
  readonly runId: string;
  readonly kind: RunKind;
  readonly tenant: string;
  readonly userId: string;
  readonly agentId: string;
  readonly agentVersion: number;
  /** Человекочитаемое имя агента для атрибуции в общем пространстве. */
  readonly agentTitle?: string;
  /** Идентификатор общего пространства (`spc_...`) и треда при запуске из Space. */
  readonly spaceId?: string;
  readonly threadId?: string;
  /** Задача агента фермы — первое сообщение. */
  readonly task?: string;
  /** Поток, куда идут события запуска: для harness'а — его собственный, для фермы — поток harness'а или треда. */
  readonly streamKey?: string;
  /** Запуск-родитель (harness или SpaceThreadWorkflow), которому сообщить итог. */
  readonly parent?: { readonly workflowId: string; readonly taskId: string };
  readonly carried?: CarriedState;
}

export type RunStatus = "completed" | "failed" | "cancelled" | "limit_exceeded" | "timed_out";

export interface AgentRunResult {
  readonly status: RunStatus;
  readonly text: string;
  readonly usage: UsageData;
  readonly reason?: string;
}

export interface StreamPublish {
  readonly streamKey: string;
  readonly events: readonly StreamEventDraft[];
  /** События `mb.agent.events`: уходят в исходящую очередь вместе с публикацией в поток, без отдельного вызова. */
  readonly agentEvents?: readonly AgentEvent[];
}

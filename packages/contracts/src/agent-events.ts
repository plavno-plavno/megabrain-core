/**
 * События `mb.agent.events` (спека `agent-events`; концепт 9.2, 9.4).
 * Только метаданные и ссылки: схемы строгие, полей для текста диалога, документов,
 * аргументов инструментов и секретов в них нет.
 */
import { z } from "zod";
import { ApprovalPolicy } from "./approval.js";
import { SpacePath } from "./space.js";

export const AGENT_EVENTS_TOPIC = "mb.agent.events";
export const AGENT_EVENT_SCHEMA_VERSION = 1;

const id = z.string().min(1).max(300);

export const AgentRunKind = z.enum(["harness", "farm", "space_thread"]);
export type AgentRunKind = z.infer<typeof AgentRunKind>;

export const ModelRef = z
  .object({
    provider: z.string().min(1).max(100),
    id: z.string().min(1).max(200),
  })
  .strict();
export type ModelRef = z.infer<typeof ModelRef>;

export const TokenUsage = z
  .object({
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    totalTokens: z.number().int().nonnegative(),
  })
  .strict();
export type TokenUsage = z.infer<typeof TokenUsage>;

/** Общие поля каждого события. */
const base = {
  schema: z.literal(AGENT_EVENT_SCHEMA_VERSION),
  /** Детерминированный идентификатор: повтор публикации даёт тот же id (спека, «Доставка хотя бы один раз»). */
  id: id,
  time: z.iso.datetime(),
  tenant: z.string().min(1).max(100),
  /** Пользователь, от имени которого идёт работа. */
  user: z.string().min(1).max(200),
  agent: z.object({ id: z.string().min(1).max(100), version: z.number().int().positive() }).strict(),
  /** Контур запуска: личный harness, задача фермы или ветка совместного пространства. */
  kind: AgentRunKind.optional(),
  /** Идентификатор совместного пространства (если запуск в Space). */
  spaceId: id.optional(),
  /** Идентификатор ветки совместного пространства. */
  threadId: id.optional(),
  /** Идентификатор личного диалога в harness'е. */
  conversationId: id.optional(),
};
const run = { ...base, runId: id };
const watch = { ...base, watchId: id };

export const RunStatus = z.enum(["completed", "failed", "cancelled", "limit_exceeded", "timed_out"]);

export const RunStarted = z
  .object({ type: z.literal("run.started"), ...run, parentRunId: id.optional(), model: ModelRef.optional() })
  .strict();
export const TurnCompleted = z
  .object({
    type: z.literal("turn.completed"),
    ...run,
    turn: z.number().int().nonnegative(),
    steps: z.number().int().nonnegative(),
    usage: TokenUsage,
    model: ModelRef.optional(),
  })
  .strict();
export const ToolCalled = z
  .object({
    type: z.literal("tool.called"),
    ...run,
    toolCallId: id,
    /** Имя инструмента: `web.fetch@1`, `mcp:erp/po.create`, `fs.read`. */
    tool: z.string().min(1).max(300),
    outcome: z.enum(["ok", "failed", "denied", "rejected"]),
    durationMs: z.number().int().nonnegative(),
    /** Короткий код ошибки при сбое/отказе (без текстов и аргументов). */
    errorCode: z.string().min(1).max(100).optional(),
    /** Относительный путь артефакта в Space при `space.save_artifact`. */
    artifactPath: SpacePath.optional(),
  })
  .strict();
export const ApprovalRequested = z
  .object({ type: z.literal("approval.requested"), ...run, requestId: id, tool: z.string().min(1).max(300), policy: ApprovalPolicy })
  .strict();
export const ApprovalDecided = z
  .object({
    type: z.literal("approval.decided"),
    ...run,
    requestId: id,
    tool: z.string().min(1).max(300),
    decision: z.enum(["approved", "rejected", "withdrawn", "expired"]),
    /** Кто или что разрешило вызов: человек или автоматическая оценка `auto`. */
    decidedBy: z.enum(["user", "auto"]),
    /** Идентификатор пользователя, принявшего решение (при решении человеком). */
    decidedByUserId: z.string().min(1).max(200).optional(),
  })
  .strict();
export const RunCompleted = z
  .object({
    type: z.literal("run.completed"),
    ...run,
    status: RunStatus,
    usage: TokenUsage,
    durationMs: z.number().int().nonnegative(),
    model: ModelRef.optional(),
    /** Короткий код причины завершения/отмены (без пользовательских текстов). */
    reason: z.string().min(1).max(100).optional(),
  })
  .strict();
export const WatchCreated = z.object({ type: z.literal("watch.created"), ...watch, expiresAt: z.iso.datetime() }).strict();
export const WatchFired = z.object({ type: z.literal("watch.fired"), ...watch, check: z.number().int().positive() }).strict();
export const WatchCompleted = z
  .object({
    type: z.literal("watch.completed"),
    ...watch,
    reason: z.enum(["fired", "expired", "max_checks", "errors", "cancelled", "revoked"]),
    checks: z.number().int().nonnegative(),
  })
  .strict();

export const AgentEvent = z.discriminatedUnion("type", [
  RunStarted,
  TurnCompleted,
  ToolCalled,
  ApprovalRequested,
  ApprovalDecided,
  RunCompleted,
  WatchCreated,
  WatchFired,
  WatchCompleted,
]);
export type AgentEvent = z.infer<typeof AgentEvent>;
export type AgentEventType = AgentEvent["type"];

/** Детерминированный идентификатор события: ID workflow, runId отрезка исполнения и порядковый номер (концепт observability 4.1). */
export function agentEventId(workflowId: string, runId: string, seq: number): string {
  return `${workflowId}@${runId}#${seq}`;
}

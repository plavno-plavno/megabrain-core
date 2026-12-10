import type { ThreadSummary } from "@megabrain/contracts";
import type { CortexSpaceRole } from "@megabrain/contracts/cortex";
import type {
  ApprovalDecisionAck,
  ApprovalDecisionInput,
  ConversationResult,
  RunSnapshot,
  SpaceThreadSnapshot,
  ThreadMessageInput,
} from "@megabrain/workflows";

/** Всё, что шлюз делает с исполняющим контуром (Temporal), за одним интерфейсом — для тестов без сервера. */
export interface RuntimePort {
  /** Реплика в harness пользователя `harness/{tenant}/{user}`; `false` — harness не найден. */
  sendUserMessage(tenant: string, userId: string, msg: { clientMessageId: string; text: string; attachments?: string[]; deviceId?: string }): Promise<boolean>;
  /** Реплика в тред общего пространства `thread/{tenant}/{spaceId}/{threadId}`; `false` — тред не найден. */
  sendSpaceMessage(tenant: string, spaceId: string, threadId: string, msg: ThreadMessageInput): Promise<boolean>;
  /** Решение по согласованию в workflow, указанный в идентификаторе запроса. */
  decideApproval(workflowId: string, input: ApprovalDecisionInput): Promise<ApprovalDecisionAck>;
  /** Команда задаче; в личном пространстве — владельцу, в общем Space — владельцу или `owner`/`editor`. */
  controlTask(
    tenant: string,
    userId: string,
    taskId: string,
    command: "cancel" | "pause",
    spaceRoleOf?: (spaceId: string) => Promise<CortexSpaceRole | undefined>,
  ): Promise<"ok" | "forbidden" | "not_found">;
  /** Снимок диалога harness'а (для `stream.snapshot`). */
  snapshot(workflowId: string): Promise<RunSnapshot | undefined>;
  /** Снимок треда общего пространства (для `stream.snapshot` и `threads.read`). */
  spaceThreadSnapshot(tenant: string, spaceId: string, threadId: string): Promise<SpaceThreadSnapshot | undefined>;
  /** Список активных тредов общего пространства. */
  listSpaceThreads(tenant: string, spaceId: string): Promise<ThreadSummary[]>;
  /** Создать и запустить workflow нового треда общего пространства. */
  createSpaceThread(tenant: string, spaceId: string, userId: string, title: string): Promise<ThreadSummary>;
  /**
   * Диалоги harness'а пользователя: переключение (без `conversationId` — новый) или чтение текста.
   * Отказ — `ConversationError` с кодом протокола.
   */
  conversation(tenant: string, userId: string, action: { kind: "switch"; conversationId?: string } | { kind: "read"; conversationId: string }): Promise<ConversationResult>;
  /** Завершает activity моста результатом устройства; `gone` — activity уже завершена или истекла. */
  completeDeviceCall(workflowId: string, activityId: string, result: unknown): Promise<"ok" | "gone">;
}

/** Отказ в операции с диалогом: код протокола (`conflict`, `not_found`, `forbidden`, `unavailable`, `timeout`). */
export class ConversationError extends Error {
  constructor(
    readonly code: "conflict" | "not_found" | "forbidden" | "unavailable" | "timeout",
    message: string,
  ) {
    super(message);
  }
}

/** Отказ в решении по согласованию: решено раньше, чужое, неизвестное. */
export class ApprovalRejectedError extends Error {}

import type { ApprovalDecisionAck, ApprovalDecisionInput, ConversationResult, RunSnapshot } from "@megabrain/workflows";

/** Всё, что шлюз делает с исполняющим контуром (Temporal), за одним интерфейсом — для тестов без сервера. */
export interface RuntimePort {
  /** Реплика в harness пользователя `harness/{tenant}/{user}`; `false` — harness не найден. */
  sendUserMessage(tenant: string, userId: string, msg: { clientMessageId: string; text: string; attachments?: string[]; deviceId?: string }): Promise<boolean>;
  /** Решение по согласованию в workflow, указанный в идентификаторе запроса. */
  decideApproval(workflowId: string, input: ApprovalDecisionInput): Promise<ApprovalDecisionAck>;
  /** Команда задаче; задача должна принадлежать пользователю. */
  controlTask(tenant: string, userId: string, taskId: string, command: "cancel" | "pause"): Promise<"ok" | "forbidden" | "not_found">;
  /** Снимок диалога harness'а (для `stream.snapshot`). */
  snapshot(workflowId: string): Promise<RunSnapshot | undefined>;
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

import { defineQuery, defineSignal, defineUpdate } from "@temporalio/workflow";
import type { ApprovalScope, ChatMessageData, PendingApproval, RunStatus, UsageData } from "./types.js";

/** Реплика пользователя в harness (спека `client-gateway`, «Маршрутизация только в свой harness»). */
export const userMessageSignal = defineSignal<[{ clientMessageId: string; text: string; attachments?: string[]; deviceId?: string }]>("userMessage");

export interface ApprovalDecisionInput {
  readonly requestId: string;
  readonly decisionId: string;
  readonly decision: "approve" | "reject";
  /** Пользователь, приславший решение; принимается только от согласующего. */
  readonly userId: string;
}
export interface ApprovalDecisionAck {
  readonly requestId: string;
  readonly outcome: "approved" | "rejected";
  readonly scope: ApprovalScope;
}
/** Решение по согласованию: валидатор отсекает второе решение и решение постороннего (design, решение 7). */
export const decideApprovalUpdate = defineUpdate<ApprovalDecisionAck, [ApprovalDecisionInput]>("decideApproval");

/** Отмена запуска (спека `agent-workflow`, «Отмена»). */
export const cancelSignal = defineSignal<[{ reason?: string }]>("cancel");
/** Права изменились (событие cortex): пересчитать набор инструментов и сбросить одобрения `once`. */
export const permissionsChangedSignal = defineSignal<[{ eventId: string }]>("permissionsChanged");
/** «Будильник» при выводе старой версии воркеров (design, решение 13). */
export const wakeSignal = defineSignal("wake");

export interface RunSnapshot {
  /** `false`, пока новый отрезок загружает диалог и готовится: снимок ещё неполный, его нужно запросить позже. */
  readonly ready: boolean;
  readonly status: "running" | "waiting_approval" | "idle" | RunStatus;
  readonly agent: { readonly id: string; readonly version: number };
  readonly messages: readonly ChatMessageData[];
  readonly pendingApprovals: readonly PendingApproval[];
  readonly usage: UsageData;
}
/** Итог запуска агента фермы, отправленный harness'у владельца (спека `harness`, «Результат фермы возвращается в harness»). */
export interface TaskResult {
  readonly taskId: string;
  readonly agentId: string;
  readonly title: string;
  readonly status: RunStatus;
  readonly text: string;
}
export const taskResultSignal = defineSignal<[TaskResult]>("taskResult");

/** Снимок состояния — для `stream.snapshot` и восстановления диалога. */
export const snapshotQuery = defineQuery<RunSnapshot>("snapshot");

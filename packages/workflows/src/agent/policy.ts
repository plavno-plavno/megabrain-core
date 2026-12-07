/**
 * Решение о согласовании вызова (спека `agent-workflow`, «Политики согласования», «Сессия согласования»;
 * спека `device-tools-bridge`, «Согласование внешней отправки после чтения локальных файлов»). Чистая функция.
 */
import type { ApprovalScope, RunTool } from "./types.js";

export type ApprovalDecisionPlan =
  | { readonly kind: "run" }
  | { readonly kind: "ask"; readonly scope: ApprovalScope; readonly reason: "policy" | "local_read" }
  | { readonly kind: "classify" };

export interface ApprovalContext {
  /** Инструменты, одобренные по `once` в текущей сессии согласования. */
  readonly onceApproved: ReadonlySet<string>;
  /** В текущем ходе были чтения локальных файлов. */
  readonly localReadInTurn: boolean;
  /** В ход вошли сообщения других людей (для `steered`); на этапе 1 — всегда нет. */
  readonly othersJoinedTurn: boolean;
}

export function planApproval(tool: RunTool, ctx: ApprovalContext): ApprovalDecisionPlan {
  // Чтение локальных файлов в этом ходе: отправка наружу требует согласия при любой политике.
  if (ctx.localReadInTurn && tool.risk !== "read" && tool.source !== "local") {
    return { kind: "ask", scope: "call", reason: "local_read" };
  }
  switch (tool.approval) {
    case "never":
      return { kind: "run" };
    case "always":
      return { kind: "ask", scope: "call", reason: "policy" };
    case "once":
      return ctx.onceApproved.has(tool.key) ? { kind: "run" } : { kind: "ask", scope: "session", reason: "policy" };
    case "auto":
      return { kind: "classify" };
    case "steered":
      return ctx.othersJoinedTurn ? { kind: "ask", scope: "call", reason: "policy" } : { kind: "run" };
  }
}

/** Сессия согласования харнесса истекает после долгого молчания пользователя (design, решение 7: 12 часов). */
export const ONCE_SESSION_IDLE_MS = 12 * 60 * 60 * 1000;

export function onceSessionExpired(kind: "harness" | "farm", lastUserActivityMs: number, nowMs: number): boolean {
  return kind === "harness" && nowMs - lastUserActivityMs > ONCE_SESSION_IDLE_MS;
}

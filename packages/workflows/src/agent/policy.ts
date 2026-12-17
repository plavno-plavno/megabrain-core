/**
 * Tool call approval decision (spec `agent-workflow`, "Approval policies", "Approval session";
 * spec `device-tools-bridge`, "Approval for external send after reading local files"). Pure function.
 */
import { CONTEXT_SHARE_TOOL_KEY } from "@megabrain/contracts";
import type { ApprovalScope, RunTool } from "./types.js";

export type ApprovalReason = "policy" | "local_read" | "untrusted_context";

export type ApprovalDecisionPlan =
  | { readonly kind: "run" }
  | { readonly kind: "ask"; readonly scope: ApprovalScope; readonly reason: ApprovalReason }
  | { readonly kind: "classify" };

export interface ApprovalContext {
  /** Tools approved via `once` in the current approval session. */
  readonly onceApproved: ReadonlySet<string>;
  /** Local files were read during the current turn. */
  readonly localReadInTurn: boolean;
  /** Messages from other users entered the turn (for `steered`); always false in phase 1. */
  readonly othersJoinedTurn: boolean;
  /** Shared or corporate untrusted context snippets entered the current turn (`space-context-stage-1`). */
  readonly untrustedContextReadInTurn?: boolean;
}

export function planApproval(tool: RunTool, ctx: ApprovalContext): ApprovalDecisionPlan {
  // Sharing a named context expands visibility boundary: ALWAYS require explicit per-call user approval (`space-context-stage-3`).
  if (tool.key === CONTEXT_SHARE_TOOL_KEY || tool.key === `registry:${CONTEXT_SHARE_TOOL_KEY}`) {
    return { kind: "ask", scope: "call", reason: "policy" };
  }
  // Local files were read in this turn: outbound sends require approval under any policy.
  if (ctx.localReadInTurn && tool.risk !== "read" && tool.source !== "local") {
    return { kind: "ask", scope: "call", reason: "local_read" };
  }
  // Prompt-injection protection: after reading shared/corporate context, external or irreversible actions always require explicit user confirmation.
  if (ctx.untrustedContextReadInTurn && (tool.risk === "external" || tool.risk === "irreversible")) {
    return { kind: "ask", scope: "call", reason: "untrusted_context" };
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

/** Harness approval session expires after prolonged user inactivity (design, decision 7: 12 hours). */
export const ONCE_SESSION_IDLE_MS = 12 * 60 * 60 * 1000;

export function onceSessionExpired(kind: "harness" | "farm", lastUserActivityMs: number, nowMs: number): boolean {
  return kind === "harness" && nowMs - lastUserActivityMs > ONCE_SESSION_IDLE_MS;
}

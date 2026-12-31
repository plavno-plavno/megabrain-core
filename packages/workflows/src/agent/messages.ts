import { defineQuery, defineSignal, defineUpdate } from "@temporalio/workflow";
import type { CitationRef, ShownMessage } from "@megabrain/contracts";
import type { ApprovalScope, ChatMessageData, PendingApproval, RunStatus, UsageData } from "./types.js";

/** User utterance to harness (spec `client-gateway`, "Route only to own harness"). */
export const userMessageSignal = defineSignal<[{ interactiveAt?: number; clientMessageId: string; text: string; attachments?: string[]; deviceId?: string }]>("userMessage");

export interface ApprovalDecisionInput {
  readonly requestId: string;
  readonly decisionId: string;
  readonly decision: "approve" | "reject";
  /** User who submitted the decision; accepted only from the designated approver. */
  readonly userId: string;
}
export interface ApprovalDecisionAck {
  readonly requestId: string;
  readonly outcome: "approved" | "rejected";
  readonly scope: ApprovalScope;
}
/** Approval decision: validator rejects duplicate decisions and decisions from unauthorized users (design, decision 7). */
export const decideApprovalUpdate = defineUpdate<ApprovalDecisionAck, [ApprovalDecisionInput]>("decideApproval");

/** Run cancellation (spec `agent-workflow`, "Cancellation"). */
export const cancelSignal = defineSignal<[{ reason?: string }]>("cancel");
/** Permissions changed (cortex event): recompute toolset and clear `once` approvals. */
export const permissionsChangedSignal = defineSignal<[{ eventId: string }]>("permissionsChanged");
/** Wake-up signal when draining an old worker version (design, decision 13). */
export const wakeSignal = defineSignal("wake");

/** Conversation entry in the list (spec `harness`, "Multiple user conversations"). */
export interface ConversationInfo {
  readonly id: string;
  readonly title: string;
  readonly updatedAt: string;
  readonly messageCount: number;
}
export interface ConversationResult {
  readonly conversationId: string;
  readonly messages: readonly ShownMessage[];
}
/**
 * Set the active conversation, or start a new one when `conversationId` is omitted. Only allowed while harness is idle.
 * Validator rejection messages start with an error code: `forbidden:`, `conflict:`, `not_found:`.
 */
export const switchConversationUpdate = defineUpdate<ConversationResult, [{ userId: string; conversationId?: string }]>("switchConversation");
/** Transcript of a conversation (current or archived) without switching to it. */
export const readConversationUpdate = defineUpdate<ConversationResult, [{ userId: string; conversationId: string }]>("readConversation");

export interface RunSnapshot {
  readonly approvalOwner?: { tenant: string; userId: string; spaceId?: string; threadId?: string; runId: string };
  /** `false` while a new execution run is loading the conversation and initializing: the snapshot is incomplete and must be requested again later. */
  readonly ready: boolean;
  readonly status: "running" | "waiting_approval" | "idle" | RunStatus;
  readonly agent: { readonly id: string; readonly version: number };
  readonly messages: readonly ChatMessageData[];
  readonly pendingApprovals: readonly PendingApproval[];
  readonly usage: UsageData;
  /** Harness's current conversation and list of conversations (current and archived, newest first). */
  readonly conversationId?: string;
  readonly conversations?: readonly ConversationInfo[];
}
/** Farm agent run outcome sent to the owner's harness (spec `harness`, "Farm result returns to harness"). */
export interface TaskResult {
  readonly agentTitle?: string;
  readonly taskId: string;
  readonly agentId: string;
  readonly title: string;
  readonly status: RunStatus;
  readonly text: string;
  readonly citations?: readonly CitationRef[];
}
export const taskResultSignal = defineSignal<[TaskResult]>("taskResult");

/** State snapshot for `stream.snapshot` and conversation recovery. */
export const snapshotQuery = defineQuery<RunSnapshot>("snapshot");

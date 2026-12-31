/** Agent loop types (spec `agent-workflow`; design, decisions 2, 4, 7, 8). Data only: workflow code is deterministic. */
import type { HarnessEngine } from "@megabrain/contracts/cortex";
import type { AgentEvent, MessageMeta, Revision, ApprovalPolicy, CitationRef, ContextSearchHit, QuotaExceededDetail, QuotaTokenBudget, StreamEventDraft } from "@megabrain/contracts";

export type RunKind = "harness" | "farm";
export type RiskClassName = "read" | "write" | "external" | "irreversible";

export interface ModelRefData {
  readonly provider: string;
  readonly id: string;
  readonly reasoning?: "none" | "low" | "medium" | "high";
}

/** Tool available to the run: intersection of spec and token, with effective approval policy. */
export interface RunTool {
  readonly key: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  /** Combined policy from spec and token (`combineApproval`). */
  readonly approval: ApprovalPolicy;
  readonly risk: RiskClassName;
  readonly source: "registry" | "mcp" | "system" | "local";
}

export interface RunLimitsData {
  readonly maxSteps: number;
  readonly maxTokens: number;
  readonly timeoutMs: number;
}

/** Everything the loop needs to run: output of `prepareRun`. Capability token is excluded (design, decision 8). */
export interface RunSetup {
  readonly agent: { readonly id: string; readonly version: number };
  readonly model: ModelRefData;
  readonly system: string;
  readonly tools: readonly RunTool[];
  readonly limits: RunLimitsData;
  readonly quota?: QuotaTokenBudget;
}

export interface ToolCallData {
  readonly id: string;
  readonly tool: string;
  readonly input: unknown;
}

export type ChatMessageData = {
  readonly messageId?: string;
  readonly meta?: MessageMeta;
  readonly versions?: Revision[];
  readonly siblings?: string[];
} & (
  | { readonly role: "user"; readonly content: string }
  | {
      readonly role: "assistant";
      readonly content: string;
      readonly toolCalls?: readonly ToolCallData[];
      readonly citations?: readonly CitationRef[];
    }
  | { readonly role: "tool"; readonly toolCallId: string; readonly tool: string; readonly output: unknown; readonly isError?: boolean }
);

export interface UsageData {
  readonly inputTokens: number;
  readonly cachedInputTokens?: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
}

export interface ModelResponseData {
  readonly engine?: HarnessEngine;
  readonly text: string;
  readonly toolCalls: readonly ToolCallData[];
  readonly finishReason: string;
  readonly usage: UsageData;
}

export type ToolOutcomeData =
  | { readonly ok: true; readonly output: unknown }
  | { readonly ok: true; readonly ref: string; readonly summary: string; readonly size: number }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message: string; readonly quota?: QuotaExceededDetail } };

export type ApprovalScope = "call" | "session";

/** Pending approval request; carried across Continue-As-New. */
export interface PendingApproval {
  readonly expiresAt?: string;
  readonly requestId: string;
  readonly toolCallId: string;
  readonly tool: string;
  readonly args: Record<string, unknown>;
  readonly scope: ApprovalScope;
  readonly policy: ApprovalPolicy;
  readonly reason?: "policy" | "local_read" | "untrusted_context";
}

export type CallStatus = "new" | "waiting" | "approved" | "rejected" | "done";

/** Tool call within a turn: state survives Continue-As-New. */
export interface CallState {
  approvalRequestId?: string;
  workspacePlan?: Record<string,unknown>;
  readonly call: ToolCallData;
  status: CallStatus;
  result?: ChatMessageData;
}

/** Unfinished turn — carried over if Continue-As-New occurred while awaiting approval. */
export interface TurnState {
  preferenceTurn?: PreferenceTurn;
  isolated?: boolean;
  /** Recovery hints never become user utterances in the durable transcript. */
  continuations?: number;
  retriedEmpty?: boolean;
  partialText?: string;
  recoveringResponseId?: string;
  recoveryHint?: string;
  savedPaths?: string[];
  pageStopped?: boolean;
  pageReadFailures?: number;
  pageReadCount?: number;
  pageCheckConflicts?: number;
  repeatWarning?: boolean;
  prematureFinish?: boolean;
  unverified?: string;
  engine?: HarnessEngine;
  pageDraft?: { runId: string; brief: string; retried: boolean };
  steps: number;
  tokens: number;
  /** Active turn duration excluding approval wait time, ms. */
  activeMs: number;
  responseSeq: number;
  localRead: boolean;
  untrustedContextRead?: boolean;
  /** Transient ambient snippets for the current user turn (never stored in persisted `messages`). */
  ambientSnippets?: string;
  /** Transient retrieved context hits for citation resolution within the current turn. */
  contextHits?: ContextSearchHit[];
  calls: CallState[];
  /** Run usage at turn start: turn usage is the delta (for the `turn.completed` event). */
  usageStart?: UsageData;
}

/** Only the gateway marks direct user input. Never infer commands from model history or tool output. */
export interface PreferenceTurn {
  readonly at: number;
  readonly id: string;
  readonly text: string;
}
export interface QueuedMessage {
  readonly interactiveAt?: number;
  readonly meta?: MessageMeta;
  readonly siblings?: string[];
  readonly clientMessageId: string;
  readonly text: string;
  /** Owner's Space files attached to the utterance. */
  readonly attachments?: readonly string[];
  readonly deviceId?: string;
}

/** State carried across Continue-As-New; `format` is the format version (design, decision 13). */
export interface CarriedState {
  readonly format: 1;
  /** Full conversation inline or as a storage reference. */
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
  /** Version to which cortex refused migration (do not retry until the active version changes). */
  readonly versionRefused?: number;
  /** Harness's current conversation and archive of previous ones (spec `harness`, "Multiple user conversations"). */
  readonly conversation?: { readonly id: string; readonly updatedMs: number };
  readonly archive?: readonly ArchivedConversation[];
  /** True when the last harness turn stopped due to quota exhaustion (forces refresh on next turn). */
  readonly quotaBlocked?: boolean;
}

/** Archived harness conversation: transcript is stored externally by reference. */
export interface ArchivedConversation {
  readonly id: string;
  readonly title: string;
  readonly updatedAt: string;
  readonly messageCount: number;
  readonly ref: string;
}

export interface AgentRunInput {
  readonly preferenceTurn?: PreferenceTurn;
  readonly runId: string;
  readonly kind: RunKind;
  readonly tenant: string;
  readonly userId: string;
  readonly agentId: string;
  readonly agentVersion: number;
  /** Human-readable agent name for attribution in a shared Space. */
  readonly agentTitle?: string;
  /** Shared Space ID (`spc_...`) and thread ID when launched from Space. */
  readonly spaceId?: string;
  readonly threadId?: string;
  /** Farm agent task — the initial message. */
  readonly task?: string;
  /** Short task title for the thread card (defaults to `task` if omitted). */
  readonly taskTitle?: string;
  /** Stream where run events go: its own for the harness, or the harness or thread stream for the farm. */
  readonly streamKey?: string;
  /** Parent run (harness or SpaceThreadWorkflow) to report the outcome to. */
  readonly parent?: { readonly workflowId: string; readonly taskId: string };
  /** Explicit Space team requests only. Normal @harness turns keep their existing tools. */
  readonly spaceTeam?: {
    readonly candidates: readonly { id: string; title: string; description: string }[];
    readonly attachments?: readonly string[];
  };
  /** Also report this specialist's outcome to the coordinator. */
  readonly teamParentRunId?: string;
  /** A second round may only collect evidence. */
  readonly verificationOnly?: boolean;
  readonly teamBatch?: string;
  /** Platform-delegated silent child run (e.g., `page-builder` started by `page.create@1`). */
  readonly delegated?: { readonly parentRunId: string; readonly silent?: boolean };
  readonly carried?: CarriedState;
}

export type RunStatus = "completed" | "failed" | "cancelled" | "limit_exceeded" | "timed_out" | "quota_exceeded";

export interface AgentRunResult {
  readonly status: RunStatus;
  readonly text: string;
  readonly usage: UsageData;
  readonly reason?: string;
  readonly quota?: QuotaExceededDetail;
}

export interface ThreadPublishMeta {
  readonly tenant: string;
  readonly title: string;
  readonly mentionedUserIds?: readonly string[];
  readonly autoReadUserId?: string;
}

export interface PersonalSearchMessageMeta {
  readonly role: "user" | "assistant";
  /** Matches `ShownMessage.id` (`String(index)` in `toShownMessages(messages)`). */
  readonly messageId: string;
  /** 1-based display sequence in the conversation. */
  readonly seq: number;
  readonly text: string;
  readonly attachments?: readonly string[];
  readonly ts?: string;
}

export interface PersonalPublishMeta {
  readonly removed?: readonly string[];
  readonly tenant: string;
  readonly userId: string;
  readonly conversationId: string;
  readonly title: string;
  readonly updatedAt: string;
  readonly messages?: readonly PersonalSearchMessageMeta[];
}

export interface ThreadArchiveMeta {
  readonly tenant: string;
  readonly spaceId: string;
  readonly threadId: string;
}

export interface StreamPublish {
  readonly streamKey: string;
  readonly events: readonly StreamEventDraft[];
  /** `mb.agent.events` events: sent to the outbox along with stream publication, without a separate call. */
  readonly agentEvents?: readonly AgentEvent[];
  /** Thread message metadata for background index projection, counters, and Space Pub/Sub without a separate activity. */
  readonly threadMeta?: ThreadPublishMeta;
  /** Personal harness conversation/message metadata for background workspace search indexing. */
  readonly personalMeta?: PersonalPublishMeta;
  /** Thread archival metadata for clearing search index rows when a thread is archived. */
  readonly archiveThread?: ThreadArchiveMeta;
}

import { type ThreadWindow } from "@megabrain/workflows";
import type { ActionResult, Interaction, ThreadSummary } from "@megabrain/contracts";
import type { CortexSpaceRole } from "@megabrain/contracts/cortex";
import type {
  ApprovalDecisionAck,
  ApprovalDecisionInput,
  ConversationResult,
  RunSnapshot,
  SpaceThreadSnapshot,
  ThreadMessageInput,
} from "@megabrain/workflows";

/** Everything the gateway does with the execution runtime (Temporal) behind a single interface — for serverless tests. */
export interface RuntimePort {
  interact?(tenant: string, request: Interaction): Promise<ActionResult>;
  /** Sends a turn to the user's harness `harness/{tenant}/{user}`; `false` if harness is not found. */
  sendUserMessage(
    tenant: string,
    userId: string,
    msg: { clientMessageId: string; text: string; attachments?: string[]; deviceId?: string },
  ): Promise<boolean>;
  /** Sends a turn to a shared space thread `thread/{tenant}/{spaceId}/{threadId}`; `false` if thread is not found. */
  sendSpaceMessage(tenant: string, spaceId: string, threadId: string, msg: ThreadMessageInput): Promise<boolean>;
  /** Sends an approval decision to the workflow identified in the request ID. */
  decideApproval(workflowId: string, input: ApprovalDecisionInput): Promise<ApprovalDecisionAck>;
  /** Sends a command to a task; in a personal space — to the owner, in a shared Space — to the owner or `owner`/`editor`. */
  controlTask(
    tenant: string,
    userId: string,
    taskId: string,
    command: "cancel" | "pause",
    spaceRoleOf?: (spaceId: string) => Promise<CortexSpaceRole | undefined>,
  ): Promise<"ok" | "forbidden" | "not_found">;
  /** Snapshot of the harness conversation (for `stream.snapshot`). */
  snapshot(workflowId: string): Promise<RunSnapshot | undefined>;
  /** Snapshot of a shared space thread (for `stream.snapshot` and `threads.read`). */
  spaceThreadSnapshot(tenant: string, spaceId: string, threadId: string, window?: ThreadWindow): Promise<SpaceThreadSnapshot | undefined>;
  /** List of active threads in a shared space. */
  listSpaceThreads(tenant: string, spaceId: string): Promise<ThreadSummary[]>;
  /** Create and start the workflow for a new shared space thread. */
  createSpaceThread(tenant: string, spaceId: string, userId: string, title: string): Promise<ThreadSummary>;
  /** Delete (archive) a shared space thread; `false` if thread is not found. */
  deleteSpaceThread(tenant: string, spaceId: string, threadId: string, userId: string): Promise<boolean>;
  /**
   * User harness conversations: switch (or create new if `conversationId` is omitted) or read transcript.
   * Throws `ConversationError` with a protocol error code on failure.
   */
  conversation(
    tenant: string,
    userId: string,
    action: { kind: "switch"; conversationId?: string } | { kind: "read"; conversationId: string },
  ): Promise<ConversationResult>;
  /** Completes the bridge activity with the device result; `gone` if the activity has already completed or expired. */
  completeDeviceCall(workflowId: string, activityId: string, result: unknown): Promise<"ok" | "gone">;
}

/** Conversation operation failure: protocol code (`conflict`, `not_found`, `forbidden`, `unavailable`, `timeout`). */
export class ConversationError extends Error {
  constructor(
    readonly code: "conflict" | "not_found" | "forbidden" | "unavailable" | "timeout",
    message: string,
  ) {
    super(message);
  }
}

/** Approval decision failure: already decided, not yours, or unknown. */
export class ApprovalRejectedError extends Error {}

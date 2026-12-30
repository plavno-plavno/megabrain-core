import type { QuotaExceededDetail } from "@megabrain/contracts";

/** Tools executed by the activity (spec `tool-execution`). */

export interface ToolCallContext {
  readonly runId: string;
  readonly workflowId: string;
  readonly toolCallId: string;
  /** Operation key `workflowId/toolCallId`: used by side-effecting tools to deduplicate retries. */
  readonly idempotencyKey: string;
  readonly tenant: string;
  readonly userId: string;
  readonly agentId: string;
  /** Current replica's device — for local tools (spec `device-tools-bridge`). */
  readonly deviceId?: string;
  /** Shared Space and thread context when invoked inside a collaborative Space. */
  readonly spaceId?: string;
  readonly threadId?: string;
  readonly conversationId?: string;
  /** Parent conversation/thread stream key for publishing durable progress events (e.g. `page.progress`). */
  readonly streamKey?: string;
  /** Verified `mcp:<id>` connection IDs granted to this run (derived from capability token tools). */
  readonly allowedConnections?: readonly string[];
  readonly signal: AbortSignal;
  /** Liveness heartbeat for a long-running call. */
  heartbeat(details?: unknown): void;
}

/** Tool error returned to the model as the call result (rather than an activity failure). */
export class ToolError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly quota?: QuotaExceededDetail,
  ) {
    super(message);
    this.name = "ToolError";
  }
}

export interface ToolHandler {
  /** Unversioned key (`web.fetch`) or connection prefix (`mcp:erp`). */
  readonly name: string;
  execute(key: string, input: unknown, ctx: ToolCallContext): Promise<unknown>;
}

export interface ExecuteToolInput {
  readonly verificationOnly?: boolean;
  readonly teamBatch?: string;
    checkApprover?: boolean;
  readonly runId: string;
  readonly workflowId: string;
  readonly toolCallId: string;
  /** Platform tool key: `web.fetch@1`, `mcp:erp/stock.get`. */
  readonly tool: string;
  readonly input: unknown;
  readonly tenant: string;
  readonly userId: string;
  readonly agentId: string;
  readonly deviceId?: string;
  readonly spaceId?: string;
  readonly threadId?: string;
  readonly conversationId?: string;
  readonly streamKey?: string;
}

/** Call result for the model. Large results are offloaded to storage: history stores a reference and summary. */
export type ToolOutcome =
  | { readonly ok: true; readonly output: unknown }
  | { readonly ok: true; readonly ref: string; readonly summary: string; readonly size: number }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message: string; readonly quota?: QuotaExceededDetail } };

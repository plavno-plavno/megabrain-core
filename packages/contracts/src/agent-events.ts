/**
 * Events for `mb.agent.events` (`agent-events` spec; concept 9.2, 9.4).
 * Metadata and references only: schemas are strict, with no fields for dialog text, documents,
 * tool arguments, or secrets.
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

/** Common fields of every event. */
const base = {
  schema: z.literal(AGENT_EVENT_SCHEMA_VERSION),
  /** Deterministic identifier: republishing yields the same id (spec, "At-least-once delivery"). */
  id: id,
  time: z.iso.datetime(),
  tenant: z.string().min(1).max(100),
  /** User on whose behalf the work is performed. */
  user: z.string().min(1).max(200),
  agent: z.object({ id: z.string().min(1).max(100), version: z.number().int().positive() }).strict(),
  /** Run contour: personal harness, farm task, or shared space branch. */
  kind: AgentRunKind.optional(),
  /** Shared space identifier (if running in Space). */
  spaceId: id.optional(),
  /** Shared space branch identifier. */
  threadId: id.optional(),
  /** Personal dialog identifier in the harness. */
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
    /** Tool name: `web.fetch@1`, `mcp:erp/po.create`, `fs.read`. */
    tool: z.string().min(1).max(300),
    outcome: z.enum(["ok", "failed", "denied", "rejected"]),
    durationMs: z.number().int().nonnegative(),
    /** Short error code on failure/denial (without messages or arguments). */
    errorCode: z.string().min(1).max(100).optional(),
    /** Relative artifact path in Space for `space.save_artifact`. */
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
    /** Who or what approved the call: a human or automatic `auto` evaluation. */
    decidedBy: z.enum(["user", "auto"]),
    /** Identifier of the user who made the decision (when decided by a human). */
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
    /** Short completion/cancellation reason code (without user text). */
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

/** Deterministic event ID: workflow ID, execution segment runId, and sequence number (observability concept 4.1). */
export function agentEventId(workflowId: string, runId: string, seq: number): string {
  return `${workflowId}@${runId}#${seq}`;
}

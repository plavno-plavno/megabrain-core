/** Deterministic megabrain-core workflow code. Worker code imports `workflowsPath`. */
export const PACKAGE_NAME = "@megabrain/workflows";

/** Path to the workflow bundle entry point for `Worker.create({ workflowsPath })`. */
export const workflowsPath = new URL("./workflows/index.js", import.meta.url).pathname;

export type { PingResult } from "./workflows/ping.js";
export {
  addPendingSignal,
  probeStateQuery,
  resolvePendingSignal,
  stopSignal,
  wakeSignal,
  VERSION_PROBE_STATE_FORMAT,
  type VersionProbeState,
} from "./workflows/version-probe.js";
export { QUEUE_ACTIVITY_OPTIONS, toolTaskQueue, type ToolActivities, type ToolOutcomeLike } from "./agent/dispatch.js";
export * from "./agent/types.js";
export * from "./agent/messages.js";
export {
  planApproval,
  onceSessionExpired,
  ONCE_SESSION_IDLE_MS,
  type ApprovalContext,
  type ApprovalDecisionPlan,
  type ApprovalReason,
} from "./agent/policy.js";
export {
  buildCitationsFromAnswer,
  formatAmbientSnippetsBlock,
  mergeContextHits,
  withTransientContext,
} from "./agent/context-citations.js";
export {
  harnessWorkflowId,
  summarizeToolCall,
  type ContextRetrievalActivities,
  type RunActivities,
  type ModelActivities,
} from "./agent/agent-workflow.js";
export type { ProvisionResult, ProvisioningActivities } from "./workflows/provision.js";
export { pauseWatchSignal, resumeWatchSignal, watchStateQuery, type NotifyActivities, type WatchActivities, type WatchCarried, type WatchInput } from "./watch/watch-workflow.js";
export {
  spaceThreadSearchAttributes,
  spaceThreadWorkflowId,
  threadMessageSignal,
  threadSnapshotQuery,
  type ActiveSpaceRun,
  type SpaceThreadActivities,
  type SpaceThreadCarried,
  type SpaceThreadInput,
  type SpaceThreadResult,
  type SpaceThreadSnapshot,
  type ThreadMessageInput,
} from "./space/space-thread-workflow.js";
export {
  ingestSourceWorkflowId,
  reindexContextWorkflowId,
  type ContextEmbedActivities,
  type ContextIngestActivities,
  type ContextVisionActivities,
  type ExtractedChunkPayload,
  type IngestSourceInput,
  type IngestSourceResult,
  type NeedsVisionExtraction,
  type ReindexContextInput,
  type ReindexContextResult,
  type ReindexSourceCursor,
} from "./context/ingest-workflow.js";
export {
  summarizeThreadWorkflowId,
  type SummarizeThreadInput,
  type SummarizeThreadResult,
  type ThreadSummaryLlmActivities,
  type ThreadSummaryMessagePayload,
  type ThreadSummarySpaceActivities,
} from "./context/summarize-thread-workflow.js";

export { threadWindow, type ThreadWindow } from "./space/thread-window.js";

/** Детерминированный код workflow megabrain-core. Код воркера подключает `workflowsPath`. */
export const PACKAGE_NAME = "@megabrain/workflows";

/** Путь к точке входа бандла workflow для `Worker.create({ workflowsPath })`. */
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
export { planApproval, onceSessionExpired, ONCE_SESSION_IDLE_MS, type ApprovalContext, type ApprovalDecisionPlan } from "./agent/policy.js";
export { harnessWorkflowId, type RunActivities, type ModelActivities } from "./agent/agent-workflow.js";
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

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

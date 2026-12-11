import {
  allHandlersFinished,
  condition,
  defineQuery,
  defineSignal,
  makeContinueAsNewFunc,
  setHandler,
  workflowInfo,
} from "@temporalio/workflow";

/**
 * Long-lived canary workflow for the rollout procedure (task 1.5) and pilot 2.4.
 * Mirrors the harness pattern from design, decision 13: pinned to a version, sleeps,
 * checks the new-version flag on a "wake-up" signal and migrates to it via Continue-As-New,
 * carrying over state (here, pending "approvals").
 */

/** "Wake-up" signal: sent in batches to sleeping workflows when retiring an old version. */
export const wakeSignal = defineSignal("wake");
/** Adds a pending item — equivalent to an unresolved approval request. */
export const addPendingSignal = defineSignal<[string]>("addPending");
/** Resolves a pending item. */
export const resolvePendingSignal = defineSignal<[string]>("resolvePending");
export const stopSignal = defineSignal("stop");
export const probeStateQuery = defineQuery<VersionProbeState>("state");

/** Version of the carried-over state format (design, decision 13). */
export const VERSION_PROBE_STATE_FORMAT = 1;

export interface VersionProbeState {
  readonly format: typeof VERSION_PROBE_STATE_FORMAT;
  readonly pending: readonly string[];
  /** Build IDs of all completed execution runs, in order. */
  readonly runs: readonly string[];
}

export async function versionProbeWorkflow(input?: VersionProbeState): Promise<VersionProbeState> {
  const pending = new Set(input?.pending ?? []);
  const runs = [...(input?.runs ?? []), workflowInfo().currentDeploymentVersion?.buildId ?? "unversioned"];
  let woken = false;
  let stopped = false;

  const state = (): VersionProbeState => ({ format: VERSION_PROBE_STATE_FORMAT, pending: [...pending], runs });
  setHandler(probeStateQuery, state);
  setHandler(wakeSignal, () => {
    woken = true;
  });
  setHandler(addPendingSignal, (id) => {
    pending.add(id);
  });
  setHandler(resolvePendingSignal, (id) => {
    pending.delete(id);
  });
  setHandler(stopSignal, () => {
    stopped = true;
  });

  for (;;) {
    await condition(() => woken || stopped);
    if (stopped) return state();
    woken = false;
    if (workflowInfo().targetWorkerDeploymentVersionChanged || workflowInfo().continueAsNewSuggested) {
      await condition(allHandlersFinished);
      const next = makeContinueAsNewFunc<typeof versionProbeWorkflow>({ initialVersioningBehavior: "AUTO_UPGRADE" });
      return next(state());
    }
  }
}

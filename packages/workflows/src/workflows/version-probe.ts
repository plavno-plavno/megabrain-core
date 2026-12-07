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
 * Проверочный долгоживущий workflow для процедуры выката (задача 1.5) и пилота 2.4.
 * Повторяет схему harness'а из design, решение 13: закреплён за версией, спит,
 * по сигналу-«будильнику» проверяет признак новой версии и переходит на неё через Continue-As-New,
 * перенося состояние (здесь — ожидающие «согласования»).
 */

/** Сигнал-«будильник»: пакетно рассылается спящим workflow при выводе старой версии. */
export const wakeSignal = defineSignal("wake");
/** Добавляет ожидающий элемент — аналог нерешённого запроса согласования. */
export const addPendingSignal = defineSignal<[string]>("addPending");
/** Решает ожидающий элемент. */
export const resolvePendingSignal = defineSignal<[string]>("resolvePending");
export const stopSignal = defineSignal("stop");
export const probeStateQuery = defineQuery<VersionProbeState>("state");

/** Версия формата переносимого состояния (design, решение 13). */
export const VERSION_PROBE_STATE_FORMAT = 1;

export interface VersionProbeState {
  readonly format: typeof VERSION_PROBE_STATE_FORMAT;
  readonly pending: readonly string[];
  /** Build ID всех пройденных отрезков исполнения, по порядку. */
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

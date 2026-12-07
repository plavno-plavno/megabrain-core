import { setTimeout as delay } from "node:timers/promises";
import type { Client } from "@temporalio/client";
import { toCanonicalString, type WorkerDeploymentVersion } from "@temporalio/common";

/** Ждёт, пока версия развёртывания появится на сервере (воркер начал опрос). */
export async function waitForDeploymentVersion(
  client: Client,
  namespace: string,
  version: WorkerDeploymentVersion,
  timeoutMs = 60_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const wanted = toCanonicalString(version);
  for (;;) {
    try {
      const res = await client.workflowService.describeWorkerDeployment({
        namespace,
        deploymentName: version.deploymentName,
      });
      if (res.workerDeploymentInfo?.versionSummaries?.some((s) => s.version === wanted || s.deploymentVersion?.buildId === version.buildId)) return;
    } catch {
      // развёртывание ещё не создано — ждём
    }
    if (Date.now() > deadline) throw new Error(`deployment version ${wanted} did not appear within ${timeoutMs} ms`);
    await delay(500);
  }
}

/** Делает версию текущей: новые workflow развёртывания стартуют на ней. */
export async function setCurrentDeploymentVersion(
  client: Client,
  namespace: string,
  version: WorkerDeploymentVersion,
): Promise<void> {
  await client.workflowService.setWorkerDeploymentCurrentVersion({
    namespace,
    deploymentName: version.deploymentName,
    buildId: version.buildId,
  });
}

/** Запрос видимости: идущие workflow, закреплённые за версией развёртывания. */
export function runningOnVersionQuery(version: WorkerDeploymentVersion): string {
  // Сервер хранит атрибут как «развёртывание:build», а `toCanonicalString` SDK 1.27 даёт «развёртывание.build».
  return `ExecutionStatus = 'Running' AND TemporalWorkerDeploymentVersion = '${version.deploymentName}:${version.buildId}'`;
}

/**
 * Пакетный «будильник» (design, решение 13): спящий workflow узнаёт о новой версии только при исполнении шага,
 * поэтому перед выводом версии всем её идущим workflow отправляется сигнал. Возвращает число разбуженных.
 */
export async function wakeWorkflowsOnVersion(
  client: Client,
  version: WorkerDeploymentVersion,
  signalName = "wake",
): Promise<number> {
  let count = 0;
  for await (const wf of client.workflow.list({ query: runningOnVersionQuery(version) })) {
    try {
      await client.workflow.getHandle(wf.workflowId, wf.runId).signal(signalName);
      count += 1;
    } catch {
      // workflow успел завершиться между списком и сигналом — это нормально
    }
  }
  return count;
}

/** Число идущих workflow на версии; 0 означает, что версию можно выводить. */
export async function countRunningOnVersion(client: Client, version: WorkerDeploymentVersion): Promise<number> {
  const res = await client.workflow.count(runningOnVersionQuery(version));
  return res.count;
}

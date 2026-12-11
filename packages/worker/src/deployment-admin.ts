import { setTimeout as delay } from "node:timers/promises";
import type { Client } from "@temporalio/client";
import { toCanonicalString, type WorkerDeploymentVersion } from "@temporalio/common";

/** Waits until the deployment version appears on the server (worker has started polling). */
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
      // deployment not created yet — waiting
    }
    if (Date.now() > deadline) throw new Error(`deployment version ${wanted} did not appear within ${timeoutMs} ms`);
    await delay(500);
  }
}

/** Sets the version as current: new deployment workflows start on it. */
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

/** Visibility query: running workflows pinned to a deployment version. */
export function runningOnVersionQuery(version: WorkerDeploymentVersion): string {
  // The server stores the attribute as "deployment:build", while SDK 1.27 `toCanonicalString` returns "deployment.build".
  return `ExecutionStatus = 'Running' AND TemporalWorkerDeploymentVersion = '${version.deploymentName}:${version.buildId}'`;
}

/**
 * Batch "wake-up" (design, decision 13): a sleeping workflow learns about a new version only when executing a step,
 * so before draining a version, a signal is sent to all its running workflows. Returns the count of woken workflows.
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
      // workflow finished between listing and signaling — this is normal
    }
  }
  return count;
}

/** Number of running workflows on the version; 0 means the version can be drained. */
export async function countRunningOnVersion(client: Client, version: WorkerDeploymentVersion): Promise<number> {
  const res = await client.workflow.count(runningOnVersionQuery(version));
  return res.count;
}

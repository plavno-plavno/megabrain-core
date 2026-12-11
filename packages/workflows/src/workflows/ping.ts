import { workflowInfo } from "@temporalio/workflow";

/** Smoke test workflow result: which deployment version it executed on. */
export interface PingResult {
  readonly message: string;
  readonly buildId: string | undefined;
}

/**
 * Stand and CI smoke test workflow: verifies that a worker is polling the queue
 * and reports the deployment version (tasks 1.3 and 1.4).
 */
export async function pingWorkflow(message: string): Promise<PingResult> {
  return { message, buildId: workflowInfo().currentDeploymentVersion?.buildId };
}

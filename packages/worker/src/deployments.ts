import type { VersioningBehavior } from "@temporalio/common";

/** Worker process role: each role is a separate Worker Deployment. */
export type WorkerRole = "harness" | "farm";

export interface DeploymentSpec {
  /** Temporal deployment name; versions within it are distinguished by Build ID. */
  readonly deploymentName: string;
  /** Workflow queue for this deployment. */
  readonly taskQueue: string;
  /** Default behavior for deployment workflows (design, decision 13). */
  readonly defaultVersioningBehavior: VersioningBehavior;
}

/**
 * Deployments are separated so a farm agent run started by a pinned harness
 * does not inherit the harness version, and instead picks the current farm version (design, decision 13).
 */
export const DEPLOYMENTS: Readonly<Record<WorkerRole, DeploymentSpec>> = {
  harness: { deploymentName: "megabrain-harness", taskQueue: "harness", defaultVersioningBehavior: "PINNED" },
  farm: { deploymentName: "megabrain-farm", taskQueue: "farm", defaultVersioningBehavior: "PINNED" },
};

export function isWorkerRole(value: string): value is WorkerRole {
  return value === "harness" || value === "farm";
}

import { type NativeConnection, Worker, type WorkerOptions } from "@temporalio/worker";
import { workflowsPath } from "@megabrain/workflows";
import { DEPLOYMENTS, type WorkerRole } from "./deployments.js";

export interface CreateWorkflowWorkerOptions {
  readonly connection: NativeConnection;
  readonly namespace: string;
  readonly role: WorkerRole;
  readonly buildId: string;
  /** Test overrides: alternate deployment name or queue. */
  readonly deploymentName?: string;
  readonly taskQueue?: string;
  readonly workflowsPath?: string;
  readonly extra?: Partial<WorkerOptions>;
}

/**
 * Creates a workflow worker with Worker Versioning enabled. `defaultVersioningBehavior` is required:
 * SDK 1.27 crashes at startup without it (the Temporal docs example omits it).
 */
export async function createWorkflowWorker(opts: CreateWorkflowWorkerOptions): Promise<Worker> {
  const spec = DEPLOYMENTS[opts.role];
  return Worker.create({
    connection: opts.connection,
    namespace: opts.namespace,
    taskQueue: opts.taskQueue ?? spec.taskQueue,
    workflowsPath: opts.workflowsPath ?? workflowsPath,
    workerDeploymentOptions: {
      version: { deploymentName: opts.deploymentName ?? spec.deploymentName, buildId: opts.buildId },
      useWorkerVersioning: true,
      defaultVersioningBehavior: spec.defaultVersioningBehavior,
    },
    ...opts.extra,
  });
}

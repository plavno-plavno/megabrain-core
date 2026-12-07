import { type NativeConnection, Worker, type WorkerOptions } from "@temporalio/worker";
import { workflowsPath } from "@megabrain/workflows";
import { DEPLOYMENTS, type WorkerRole } from "./deployments.js";

export interface CreateWorkflowWorkerOptions {
  readonly connection: NativeConnection;
  readonly namespace: string;
  readonly role: WorkerRole;
  readonly buildId: string;
  /** Переопределения для тестов: другое имя развёртывания или очередь. */
  readonly deploymentName?: string;
  readonly taskQueue?: string;
  readonly workflowsPath?: string;
  readonly extra?: Partial<WorkerOptions>;
}

/**
 * Создаёт воркер workflow с включённым Worker Versioning. `defaultVersioningBehavior` обязателен:
 * SDK 1.27 без него падает при старте (пример в документации Temporal его пропускает).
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

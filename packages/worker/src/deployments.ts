import type { VersioningBehavior } from "@temporalio/common";

/** Роль процесса воркера: каждая роль — отдельное развёртывание (Worker Deployment). */
export type WorkerRole = "harness" | "farm";

export interface DeploymentSpec {
  /** Имя развёртывания Temporal; версии внутри него различаются Build ID. */
  readonly deploymentName: string;
  /** Очередь workflow этого развёртывания. */
  readonly taskQueue: string;
  /** Поведение по умолчанию для workflow развёртывания (design, решение 13). */
  readonly defaultVersioningBehavior: VersioningBehavior;
}

/**
 * Развёртывания разделены, чтобы запуск агента фермы, стартованный закреплённым harness'ом,
 * не унаследовал версию harness'а, а взял актуальную версию фермы (design, решение 13).
 */
export const DEPLOYMENTS: Readonly<Record<WorkerRole, DeploymentSpec>> = {
  harness: { deploymentName: "megabrain-harness", taskQueue: "harness", defaultVersioningBehavior: "PINNED" },
  farm: { deploymentName: "megabrain-farm", taskQueue: "farm", defaultVersioningBehavior: "PINNED" },
};

export function isWorkerRole(value: string): value is WorkerRole {
  return value === "harness" || value === "farm";
}

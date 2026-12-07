import { isWorkerRole, type WorkerRole } from "./deployments.js";

export interface WorkerConfig {
  readonly temporalAddress: string;
  /** Namespace Temporal — клиент установки (design, решение 13: один клиент на установку). */
  readonly namespace: string;
  readonly role: WorkerRole;
  /** Build ID версии кода; в CI — хэш коммита. */
  readonly buildId: string;
}

export class ConfigError extends Error {}

/** Читает настройки воркера из окружения. Без Build ID воркер не стартует: версия обязана быть явной. */
export function loadWorkerConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  const role = env.MB_WORKER_ROLE ?? "";
  if (!isWorkerRole(role)) throw new ConfigError(`MB_WORKER_ROLE must be "harness" or "farm", got "${role}"`);
  const namespace = env.MB_TENANT;
  if (!namespace) throw new ConfigError("MB_TENANT is required");
  const buildId = env.MB_BUILD_ID;
  if (!buildId) throw new ConfigError("MB_BUILD_ID is required");
  return { temporalAddress: env.TEMPORAL_ADDRESS ?? "127.0.0.1:7233", namespace, role, buildId };
}

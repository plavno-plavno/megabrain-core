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

/** Что исполняет процесс: workflow harness'а, workflow фермы, очереди инструментов. По умолчанию — всё. */
export type ProcessRole = "harness" | "farm" | "tools";

export interface ProcessConfig {
  readonly roles: readonly ProcessRole[];
  readonly temporalAddress: string;
  readonly namespace: string;
  readonly buildId: string;
  readonly redisUrl: string;
  readonly cortexUrl: string;
  readonly cortexToken: string;
  readonly s3: { readonly endpoint: string; readonly bucket: string; readonly accessKeyId: string; readonly secretAccessKey: string };
  readonly vault: { readonly address: string; readonly token: string };
  readonly deepseek?: { readonly apiKey: string; readonly baseUrl?: string };
  readonly egressProxy?: string;
  readonly mcpConnections: readonly string[];
  readonly spaceUrl?: string;
  readonly technicalToken?: string;
  readonly visionModel?: { readonly provider: string; readonly id: string };
  readonly kafkaBrokers?: readonly string[];
  readonly smtp?: { readonly host: string; readonly port: number; readonly from: string; readonly secure?: boolean; readonly user?: string; readonly pass?: string };
  readonly whatsapp?: { readonly phoneNumberId: string; readonly tokenSecretPath: string; readonly template: { readonly name: string; readonly language: string }; readonly codeTemplate?: { readonly name: string; readonly language: string } };
}

/** Настройки процесса исполняющего контура из окружения (см. docs/runbook/deploy.md, «Переменные окружения»). */
export function loadProcessConfig(env: NodeJS.ProcessEnv = process.env): ProcessConfig {
  const need = (name: string): string => {
    const v = env[name];
    if (!v) throw new ConfigError(`${name} is required`);
    return v;
  };
  const positiveInt = (name: string, v: string): number => {
    const n = Number(v);
    if (!Number.isInteger(n) || n <= 0) throw new ConfigError(`${name} must be a positive integer`);
    return n;
  };
  const list = (v: string | undefined) => (v ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  const roles = list(env.MB_ROLES ?? "harness,farm,tools");
  for (const r of roles) if (r !== "harness" && r !== "farm" && r !== "tools") throw new ConfigError(`MB_ROLES: unknown role "${r}"`);
  if (roles.length === 0) throw new ConfigError("MB_ROLES must not be empty");
  const brokers = list(env.MB_KAFKA_BROKERS);
  return {
    roles: roles as ProcessRole[],
    temporalAddress: env.TEMPORAL_ADDRESS ?? "127.0.0.1:7233",
    namespace: need("MB_TENANT"),
    buildId: need("MB_BUILD_ID"),
    redisUrl: need("MB_REDIS_URL"),
    cortexUrl: need("MB_CORTEX_URL"),
    cortexToken: need("MB_CORTEX_TOKEN"),
    s3: { endpoint: need("MB_S3_ENDPOINT"), bucket: env.MB_S3_BUCKET ?? "megabrain", accessKeyId: need("MB_S3_ACCESS_KEY"), secretAccessKey: need("MB_S3_SECRET_KEY") },
    vault: { address: need("MB_VAULT_ADDR"), token: need("MB_VAULT_TOKEN") },
    ...(env.DEEPSEEK_API_KEY ? { deepseek: { apiKey: env.DEEPSEEK_API_KEY, ...(env.DEEPSEEK_BASE_URL ? { baseUrl: env.DEEPSEEK_BASE_URL } : {}) } } : {}),
    ...(env.MB_EGRESS_PROXY ? { egressProxy: env.MB_EGRESS_PROXY } : {}),
    mcpConnections: list(env.MB_MCP_CONNECTIONS),
    ...(env.MB_SPACE_URL ? { spaceUrl: env.MB_SPACE_URL } : {}),
    ...(env.MB_TECHNICAL_TOKEN ? { technicalToken: env.MB_TECHNICAL_TOKEN } : {}),
    ...(env.MB_VISION_PROVIDER && env.MB_VISION_MODEL ? { visionModel: { provider: env.MB_VISION_PROVIDER, id: env.MB_VISION_MODEL } } : {}),
    ...(brokers.length ? { kafkaBrokers: brokers } : {}),
    ...(env.MB_MAX_CACHED_WORKFLOWS ? { maxCachedWorkflows: positiveInt("MB_MAX_CACHED_WORKFLOWS", env.MB_MAX_CACHED_WORKFLOWS) } : {}),
    ...(env.MB_SMTP_HOST
      ? {
          smtp: {
            host: env.MB_SMTP_HOST,
            port: Number(env.MB_SMTP_PORT ?? 587),
            from: need("MB_SMTP_FROM"),
            ...(env.MB_SMTP_SECURE ? { secure: env.MB_SMTP_SECURE === "true" } : {}),
            ...(env.MB_SMTP_USER ? { user: env.MB_SMTP_USER, pass: need("MB_SMTP_PASS") } : {}),
          },
        }
      : {}),
    ...(env.MB_WHATSAPP_PHONE_ID
      ? {
          whatsapp: {
            phoneNumberId: env.MB_WHATSAPP_PHONE_ID,
            tokenSecretPath: need("MB_WHATSAPP_TOKEN_REF"),
            template: { name: env.MB_WHATSAPP_TEMPLATE ?? "megabrain_notification", language: env.MB_WHATSAPP_LANG ?? "ru" },
            // Шаблон категории «аутентификация» для кода подтверждения номера.
            codeTemplate: { name: env.MB_WHATSAPP_CODE_TEMPLATE ?? "megabrain_verification_code", language: env.MB_WHATSAPP_LANG ?? "ru" },
          },
        }
      : {}),
  };
}

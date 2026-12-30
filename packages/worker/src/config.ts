import type { ContextIndexProfile } from "@megabrain/space";
import { isWorkerRole, type WorkerRole } from "./deployments.js";

export interface WorkerConfig {
  readonly temporalAddress: string;
  /** Temporal namespace — installation tenant (design, decision 13: single tenant per installation). */
  readonly namespace: string;
  readonly role: WorkerRole;
  /** Code version Build ID; in CI — commit hash. */
  readonly buildId: string;
}

export class ConfigError extends Error {}

/** Reads worker settings from environment. Without a Build ID the worker refuses to start: version must be explicit. */
export function loadWorkerConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  const role = env.MB_WORKER_ROLE ?? "";
  if (!isWorkerRole(role)) throw new ConfigError(`MB_WORKER_ROLE must be "harness" or "farm", got "${role}"`);
  const namespace = env.MB_TENANT;
  if (!namespace) throw new ConfigError("MB_TENANT is required");
  const buildId = env.MB_BUILD_ID;
  if (!buildId) throw new ConfigError("MB_BUILD_ID is required");
  return { temporalAddress: env.TEMPORAL_ADDRESS ?? "127.0.0.1:7233", namespace, role, buildId };
}

/** What the process executes: harness workflows, farm workflows, tool queues, or dedicated sandbox queue. Defaults to harness,farm,tools. */
export type ProcessRole = "harness" | "farm" | "tools" | "sandbox";

export interface SandboxProcessConfig {
  readonly mode: "process" | "container";
  readonly maxConcurrent: number;
  readonly image?: string;
  readonly runtime?: string;
  readonly sandboxDir?: string;
  readonly runScript?: string;
}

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
  readonly taskSources?: string;
  readonly spaceUrl?: string;
  readonly spaceDbUrl?: string;
  readonly contextDbUrl?: string;
  readonly contextDbReadUrl?: string;
  readonly contextDbPoolMax?: number;
  readonly contextSearchTimeoutMs?: number;
  readonly contextIndexProfile?: ContextIndexProfile;
  readonly technicalToken?: string;
  readonly visionModel?: { readonly provider: string; readonly id: string };
  readonly sandbox?: SandboxProcessConfig;
  readonly maxCachedWorkflows?: number;
  readonly kafkaBrokers?: readonly string[];
  readonly smtp?: { readonly host: string; readonly port: number; readonly from: string; readonly secure?: boolean; readonly user?: string; readonly pass?: string };
  readonly whatsapp?: { readonly phoneNumberId: string; readonly tokenSecretPath: string; readonly template: { readonly name: string; readonly language: string }; readonly codeTemplate?: { readonly name: string; readonly language: string } };
}

/** Execution runtime process settings from environment (see docs/runbook/deploy.md, "Environment variables"). */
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
  for (const r of roles) if (r !== "harness" && r !== "farm" && r !== "tools" && r !== "sandbox") throw new ConfigError(`MB_ROLES: unknown role "${r}"`);
  if (roles.length === 0) throw new ConfigError("MB_ROLES must not be empty");
  const brokers = list(env.MB_KAFKA_BROKERS);
  const contextIndexProfileRaw = env.MB_CONTEXT_INDEX_PROFILE?.trim();
  if (contextIndexProfileRaw !== undefined && contextIndexProfileRaw !== "" && contextIndexProfileRaw !== "hnsw" && contextIndexProfileRaw !== "diskann") {
    throw new ConfigError(`MB_CONTEXT_INDEX_PROFILE must be "hnsw" or "diskann", got "${contextIndexProfileRaw}"`);
  }
  const contextIndexProfile: ContextIndexProfile =
    contextIndexProfileRaw === "diskann" ? "diskann" : "hnsw";
  const sandboxModeRaw = env.MB_SANDBOX_MODE;
  if (sandboxModeRaw !== undefined && sandboxModeRaw !== "process" && sandboxModeRaw !== "container") {
    throw new ConfigError(`MB_SANDBOX_MODE must be "process" or "container", got "${sandboxModeRaw}"`);
  }
  const hasSandboxCfg = Boolean(
    sandboxModeRaw ||
      env.MB_SANDBOX_MAX_CONCURRENT ||
      env.MB_SANDBOX_IMAGE ||
      env.MB_SANDBOX_RUNTIME ||
      env.MB_SANDBOX_DIR ||
      env.MB_SANDBOX_RUN_SCRIPT,
  );
  const sandbox: SandboxProcessConfig | undefined = hasSandboxCfg
    ? {
        mode: sandboxModeRaw ?? "process",
        maxConcurrent: env.MB_SANDBOX_MAX_CONCURRENT ? positiveInt("MB_SANDBOX_MAX_CONCURRENT", env.MB_SANDBOX_MAX_CONCURRENT) : 4,
        ...(env.MB_SANDBOX_IMAGE ? { image: env.MB_SANDBOX_IMAGE } : {}),
        ...(env.MB_SANDBOX_RUNTIME ? { runtime: env.MB_SANDBOX_RUNTIME } : {}),
        ...(env.MB_SANDBOX_DIR ? { sandboxDir: env.MB_SANDBOX_DIR } : {}),
        ...(env.MB_SANDBOX_RUN_SCRIPT ? { runScript: env.MB_SANDBOX_RUN_SCRIPT } : {}),
      }
    : undefined;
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
    ...(env.MB_TASK_SOURCES ? { taskSources: env.MB_TASK_SOURCES } : {}),
    ...(env.MB_SPACE_URL ? { spaceUrl: env.MB_SPACE_URL } : {}),
    ...(env.MB_SPACE_DB ? { spaceDbUrl: env.MB_SPACE_DB } : {}),
    ...(env.MB_CONTEXT_DB ? { contextDbUrl: env.MB_CONTEXT_DB } : {}),
    ...(env.MB_CONTEXT_DB_READ_URL ? { contextDbReadUrl: env.MB_CONTEXT_DB_READ_URL } : {}),
    ...(env.MB_CONTEXT_DB_POOL_MAX ? { contextDbPoolMax: positiveInt("MB_CONTEXT_DB_POOL_MAX", env.MB_CONTEXT_DB_POOL_MAX) } : {}),
    ...(env.MB_CONTEXT_SEARCH_TIMEOUT_MS ? { contextSearchTimeoutMs: positiveInt("MB_CONTEXT_SEARCH_TIMEOUT_MS", env.MB_CONTEXT_SEARCH_TIMEOUT_MS) } : {}),
    contextIndexProfile,
    ...(env.MB_TECHNICAL_TOKEN ? { technicalToken: env.MB_TECHNICAL_TOKEN } : {}),
    ...(env.MB_VISION_PROVIDER && env.MB_VISION_MODEL ? { visionModel: { provider: env.MB_VISION_PROVIDER, id: env.MB_VISION_MODEL } } : {}),
    ...(sandbox ? { sandbox } : {}),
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
            // "Authentication" category template for the phone verification code.
            codeTemplate: { name: env.MB_WHATSAPP_CODE_TEMPLATE ?? "megabrain_verification_code", language: env.MB_WHATSAPP_LANG ?? "ru" },
          },
        }
      : {}),
  };
}

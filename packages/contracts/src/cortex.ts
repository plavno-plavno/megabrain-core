/**
 * Контракт megabrain-cortex для runtime (задача 3.4; design, решения 8, 9, 14).
 *
 * Владелец контракта — cortex (`openspec/config.yaml`); здесь он записан со стороны потребителя,
 * чтобы core, заглушка cortex и настоящий cortex проверялись одними и теми же схемами и примерами.
 * Расхождения с change `stage-1-first-launch` — в `docs/contracts/cortex.md`.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { ApprovalPolicy } from "./approval.js";
import { AgentSpec } from "./agent-spec.js";

// ---------------------------------------------------------------------------------------------
// Токены
// ---------------------------------------------------------------------------------------------

/** Алгоритм подписи обоих токенов. Ключи публикуются в JWKS с `kid`. */
export const TOKEN_ALG = "ES256";
/** Разные `aud`, чтобы сессионный токен нельзя было предъявить как токен полномочий (cortex, design, решение 3). */
export const SESSION_TOKEN_AUDIENCE = "megabrain-session";
export const CAPABILITY_TOKEN_AUDIENCE = "megabrain-run";
export const JWKS_PATH = "/.well-known/jwks.json";

/** Класс риска инструмента (cortex, `tool-registry`): чтение, запись, внешняя отправка, необратимое. */
export const RiskClass = z.enum(["read", "write", "external", "irreversible"]);
export type RiskClass = z.infer<typeof RiskClass>;

const jwtTimes = {
  iss: z.string().min(1),
  iat: z.number().int(),
  exp: z.number().int(),
  jti: z.string().min(1),
};

/** Сессионный токен: проверяет шлюз (спека `client-gateway`, «Аутентификация соединения»). */
export const SessionTokenClaims = z.object({
  ...jwtTimes,
  aud: z.literal(SESSION_TOKEN_AUDIENCE),
  /** Пользователь. */
  sub: z.string().min(1),
  tenant: z.string().min(1),
  roles: z.array(z.string().min(1)),
  /** Версия политики клиента на момент выдачи. */
  pv: z.number().int().nonnegative(),
  /** Сессия cortex, к которой привязан токен. */
  sid: z.string().min(1),
  /** Зарегистрированное устройство, с которого выполнен вход (cortex, `device-registry`). */
  device_id: z.string().min(1).optional(),
});
export type SessionTokenClaims = z.infer<typeof SessionTokenClaims>;

/**
 * `POST /internal/v1/tools` — регистрация встроенных инструментов релизом воркеров (cortex, `tool-registry`).
 * Повтор той же пары «имя и версия» с теми же данными безопасен; другой класс очереди — конфликт `409 tool_conflict`.
 */
export const ToolRegistration = z.object({
  /** Релиз воркеров (Build ID), который регистрирует инструменты. */
  release: z.string().min(1).max(200),
  tools: z
    .array(
      z.object({
        name: z.string().regex(/^[a-z0-9][a-z0-9._-]*$/).max(100),
        version: z.number().int().positive(),
        queue: z.enum(["llm", "mcp", "web-fetch", "docs", "space", "system", "device", "notify"]),
        description: z.string().max(1000).optional(),
      }),
    )
    .min(1)
    .max(500),
});
export type ToolRegistration = z.infer<typeof ToolRegistration>;
export const ToolRegistrationResult = z.object({ registered: z.number().int(), unchanged: z.number().int() });
export type ToolRegistrationResult = z.infer<typeof ToolRegistrationResult>;

/**
 * Workflow подготовки пользователя (cortex `user-provisioning`; core design, решение 15). Запускает cortex
 * клиентом Temporal; код и воркер — в core. Идентификатор детерминирован: повторный старт не создаёт второго.
 */
export const PROVISION_WORKFLOW = "provisionUserWorkflow";
export const PROVISION_TASK_QUEUE = "harness";
export const provisionWorkflowId = (tenant: string, userId: string): string => `provision/${tenant}/${userId}`;
export const ProvisionInput = z.object({
  tenant: z.string().min(1),
  /** `user:{id}`. */
  userId: z.string().min(1),
  /** Квоты по ролям пользователя: наибольшее значение среди ролей. */
  quotas: z.object({ spaceBytes: z.number().int().positive() }).optional(),
});
export type ProvisionInput = z.infer<typeof ProvisionInput>;
/** Шаги подготовки — имена activity; статус «ошибка» называет шаг. */
export const PROVISION_STEPS = ["createUserSpace", "startHarness"] as const;

/** Разрешённый запуску инструмент: ключ как в `specTools`, политика согласования токена и класс риска. */
export const GrantedTool = z.object({
  key: z.string().min(1).max(300),
  approval: ApprovalPolicy,
  risk: RiskClass,
});
export type GrantedTool = z.infer<typeof GrantedTool>;

export const RunLimits = z.object({
  maxSteps: z.number().int().positive(),
  maxTokens: z.number().int().positive(),
  timeout: z.string().min(2),
});

export const CortexSpaceRole = z.enum(["owner", "editor", "viewer"]);
export type CortexSpaceRole = z.infer<typeof CortexSpaceRole>;

export const CapabilitySpaceRole = z.enum(["owner", "editor", "viewer", "agent"]);
export type CapabilitySpaceRole = z.infer<typeof CapabilitySpaceRole>;

/**
 * Токен полномочий запуска (спека `run-authorization`). Набор прав — перечнем (`tools`) или,
 * если он больше порога, хэшем (`tools_hash`); полный набор тогда отдаёт `GET /runs/{id}/permissions`.
 */
export const CapabilityTokenClaims = z
  .object({
    ...jwtTimes,
    aud: z.literal(CAPABILITY_TOKEN_AUDIENCE),
    sub: z.string().min(1),
    tenant: z.string().min(1),
    run_id: z.string().min(1),
    agent: z.object({ id: z.string().min(1), version: z.number().int().positive() }),
    tools: z.array(GrantedTool).optional(),
    tools_hash: z.string().regex(/^sha256:[0-9a-f]{64}$/).optional(),
    limits: RunLimits,
    pv: z.number().int().nonnegative(),
    space_id: z.string().min(1).optional(),
    space_role: CapabilitySpaceRole.optional(),
  })
  .refine((c) => (c.tools === undefined) !== (c.tools_hash === undefined), {
    message: "exactly one of tools or tools_hash is required",
    path: ["tools"],
  });
export type CapabilityTokenClaims = z.infer<typeof CapabilityTokenClaims>;

/** Короткоживущий ES256-токен участника Space для HTTP-операций с файлами/артефактами. */
export const SpaceTokenClaims = z.object({
  ...jwtTimes,
  aud: z.literal(CAPABILITY_TOKEN_AUDIENCE),
  sub: z.string().min(1),
  tenant: z.string().min(1),
  space_id: z.string().min(1),
  space_role: CortexSpaceRole,
  pv: z.number().int().nonnegative(),
});
export type SpaceTokenClaims = z.infer<typeof SpaceTokenClaims>;

/**
 * Хэш набора прав по каноническому виду: инструменты по возрастанию ключа, поля в порядке key, approval, risk.
 * Одна функция у издателя (cortex) и потребителя (core) — спека `run-authorization`, «Набор прав перечнем или хэшем».
 */
export function toolsHash(tools: readonly GrantedTool[]): string {
  const canonical = [...tools]
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map((t) => [t.key, t.approval, t.risk]);
  return `sha256:${createHash("sha256").update(JSON.stringify(canonical)).digest("hex")}`;
}

// ---------------------------------------------------------------------------------------------
// Внутренний API cortex для runtime (технические учётки, Bearer)
// ---------------------------------------------------------------------------------------------

export const CORTEX_INTERNAL_PREFIX = "/internal/v1";

/** Ошибка внутреннего API: HTTP-статус плюс машинный код. */
export const CortexErrorCode = z.enum([
  "unauthorized",
  "forbidden",
  "not_found",
  "user_disabled",
  "agent_stopped",
  "version_not_found",
  "version_not_published",
  "permissions_outdated",
  "invalid_request",
  "tool_conflict",
  "connection_closed",
  "conflict",
]);
export type CortexErrorCode = z.infer<typeof CortexErrorCode>;
export const CortexError = z.object({ code: CortexErrorCode, message: z.string() });
export type CortexError = z.infer<typeof CortexError>;

/** `GET /internal/v1/agents/{agentId}` — агент, его статус и текущая версия. */
export const AgentInfo = z.object({
  id: z.string().min(1),
  status: z.enum(["active", "stopped"]),
  currentVersion: z.number().int().positive().nullable(),
});
export type AgentInfo = z.infer<typeof AgentInfo>;

/** `GET /internal/v1/agents/{agentId}/versions/{version}` — неизменяемая версия спеки. */
export const AgentVersionResponse = z.object({
  agentId: z.string().min(1),
  version: z.number().int().positive(),
  spec: AgentSpec,
});
export type AgentVersionResponse = z.infer<typeof AgentVersionResponse>;

/** `GET /internal/v1/users/{userId}/agents` — опубликованные агенты, которые пользователь вправе запускать. */
export const AvailableAgents = z.object({
  agents: z.array(
    z.object({
      id: z.string().min(1),
      title: z.string(),
      description: z.string(),
      version: z.number().int().positive(),
    }),
  ),
});
export type AvailableAgents = z.infer<typeof AvailableAgents>;

/** `POST /internal/v1/runs` — выдать токен полномочий при старте запуска. */
export const AuthorizeRunRequest = z.object({
  runId: z.string().min(1),
  userId: z.string().min(1),
  agentId: z.string().min(1),
  version: z.number().int().positive(),
  /** Запуск-инициатор: права дочернего запуска не шире его прав. */
  parentRunId: z.string().min(1).optional(),
  spaceId: z.string().min(1).max(64).optional(),
  threadId: z.string().min(1).max(200).optional(),
});
export type AuthorizeRunRequest = z.infer<typeof AuthorizeRunRequest>;

export const TokenResponse = z.object({ token: z.string().min(1), expiresAt: z.iso.datetime() });
export type TokenResponse = z.infer<typeof TokenResponse>;

/** `POST /internal/v1/runs/{runId}/renew` — продлить с пересчётом прав на той же версии агента. */
export const RenewRunRequest = z.object({ token: z.string().min(1) });

/** `POST /internal/v1/runs/{runId}/upgrade` — полномочия для новой опубликованной версии идущего запуска. */
export const UpgradeRunRequest = z.object({ token: z.string().min(1), version: z.number().int().positive() });

/** `GET /internal/v1/runs/{runId}/permissions?hash=...` — полный набор прав для токена с `tools_hash`. */
export const PermissionsResponse = z.object({ hash: z.string(), tools: z.array(GrantedTool) });
export type PermissionsResponse = z.infer<typeof PermissionsResponse>;

/**
 * `GET /internal/v1/connections/{connectionId}` — запись реестра MCP-подключения (cortex, `connection-registry`).
 * Секрета в ответе нет: только ссылка на него в хранилище секретов; значение воркер берёт сам в момент вызова.
 */
export const ConnectionInfo = z.object({
  id: z.string().regex(/^mcp:\S+$/),
  url: z.url(),
  transport: z.enum(["streamable-http"]),
  auth: z.discriminatedUnion("mode", [
    z.object({ mode: z.literal("none") }),
    /** Сервисная учётка: ссылка `путь#поле` в KV v2 хранилища секретов. */
    z.object({ mode: z.literal("service_account"), secretRef: z.string().regex(/^[^#\s]+#[^#\s]+$/) }),
    /** Учётка пользователя: данные входа берутся на каждый вызов для пользователя запуска (change `user-connections`). */
    z.object({ mode: z.literal("user_account") }),
  ]),
  status: z.enum(["open", "closed"]),
});
export type ConnectionInfo = z.infer<typeof ConnectionInfo>;

/** Вид LLM-провайдера: определяет клиента в runtime и формат проверки подключения. */
export const LlmProviderKind = z.enum(["deepseek", "openai", "anthropic", "openai-compatible"]);
export type LlmProviderKind = z.infer<typeof LlmProviderKind>;

/**
 * `GET /internal/v1/llm-connections` — подключения к LLM, заданные в настройках системы cortex.
 * `id` — ключ маршрутизации: `AgentSpec.model.provider` указывает на подключение, `model.id` — на модель в нём.
 * Ключа API в ответе нет: только ссылка `путь#поле` в KV v2; значение воркер читает сам.
 */
export const LlmConnectionInfo = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
  kind: LlmProviderKind,
  baseUrl: z.url(),
  auth: z.discriminatedUnion("mode", [
    z.object({ mode: z.literal("none") }),
    z.object({ mode: z.literal("api_key"), secretRef: z.string().regex(/^[^#\s]+#[^#\s]+$/) }),
  ]),
  models: z.array(z.object({ id: z.string().min(1).max(200), label: z.string().max(200).optional() })),
  /** Подключение и модель по умолчанию: для служебных вызовов runtime (условия наблюдений). */
  isDefault: z.boolean(),
  defaultModel: z.string().nullable(),
  status: z.enum(["open", "closed"]),
});
export type LlmConnectionInfo = z.infer<typeof LlmConnectionInfo>;
export const LlmConnections = z.object({ connections: z.array(LlmConnectionInfo) });
export type LlmConnections = z.infer<typeof LlmConnections>;

/** `GET /internal/v1/users/{userId}/contacts` — контакты для уведомлений (cortex, `identity-access`). */
export const UserContacts = z.object({
  /** null — адреса нет (SSO его не передал): уведомления без WhatsApp остаются в клиенте. */
  email: z.email().nullable(),
  phone: z.string().regex(/^\+[1-9]\d{6,14}$/).nullable(),
  preferredChannel: z.enum(["email", "whatsapp"]).nullable(),
  /** Подключённый ящик Gmail или Outlook: письма-уведомления уходят через него самому пользователю. */
  mailbox: z
    .object({ provider: z.enum(["google", "microsoft"]), address: z.email(), state: z.enum(["connected", "reauth_required"]) })
    .nullable()
    .optional(),
});
export type UserContacts = z.infer<typeof UserContacts>;

/** `GET /internal/v1/users/{userId}/mailbox-token` — токен доступа к подключённому ящику (cortex, `notification-channels`). */
export const MailboxToken = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("connected"),
    provider: z.enum(["google", "microsoft"]),
    address: z.email(),
    accessToken: z.string().min(1),
    expiresAt: z.iso.datetime(),
  }),
  /** Провайдер отверг обновление токена: нужен повторный вход, письмо — по резервному каналу. */
  z.object({ state: z.literal("reauth_required"), provider: z.enum(["google", "microsoft"]), address: z.email() }),
  z.object({ state: z.literal("none") }),
]);
export type MailboxToken = z.infer<typeof MailboxToken>;

/** `GET /internal/v1/users/{userId}/phone-verifications/{id}` — номер и код для отправки в WhatsApp. */
export const PhoneVerification = z.object({ phone: z.string().regex(/^\+[1-9]\d{6,14}$/), code: z.string().regex(/^\d{6}$/) });
export type PhoneVerification = z.infer<typeof PhoneVerification>;

export const SpaceConnectionRef = z.object({
  id: z.string().min(1),
  allowedTools: z.array(z.string().min(1)).optional(),
});
export type SpaceConnectionRef = z.infer<typeof SpaceConnectionRef>;

/** `GET /internal/v1/spaces/{spaceId}` — метаданные и ростер общего пространства. */
export const InternalSpaceInfo = z.object({
  id: z.string().min(1),
  tenant: z.string().min(1),
  title: z.string(),
  status: z.enum(["active", "archived"]),
  quotaBytes: z.number().int().positive(),
  agents: z.array(z.string()),
  connections: z.array(SpaceConnectionRef),
});
export type InternalSpaceInfo = z.infer<typeof InternalSpaceInfo>;

/** `GET /internal/v1/spaces/{spaceId}/members/{userId}` — членство, роль и ES256 `spaceToken`. */
export const InternalSpaceMember = z.object({
  spaceId: z.string().min(1),
  userId: z.string().min(1),
  role: CortexSpaceRole,
  spaceToken: z.string().min(1),
});
export type InternalSpaceMember = z.infer<typeof InternalSpaceMember>;

/** `GET /internal/v1/users/{userId}/spaces` — список Space пользователя. */
export const InternalUserSpaces = z.object({
  spaces: z.array(
    z.object({
      id: z.string().min(1),
      title: z.string(),
      role: CortexSpaceRole,
      status: z.enum(["active", "archived"]),
    }),
  ),
});
export type InternalUserSpaces = z.infer<typeof InternalUserSpaces>;

// ---------------------------------------------------------------------------------------------
// События mb.cortex.events
// ---------------------------------------------------------------------------------------------

export const CORTEX_EVENTS_TOPIC = "mb.cortex.events";

const eventBase = {
  id: z.string().min(1),
  time: z.iso.datetime(),
  tenant: z.string().min(1),
  /** Версия политики клиента после изменения. */
  pv: z.number().int().nonnegative(),
};

export const CortexEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("user.disabled"), ...eventBase, userId: z.string().min(1) }),
  z.object({ type: z.literal("user.roles_changed"), ...eventBase, userId: z.string().min(1) }),
  z.object({ type: z.literal("agent.stopped"), ...eventBase, agentId: z.string().min(1) }),
  z.object({
    type: z.literal("device.revoked"),
    ...eventBase,
    userId: z.string().min(1),
    deviceId: z.string().min(1),
    /** Время отзыва: шлюз отклоняет токены устройства с `iat` не позже него. */
    revokedAt: z.iso.datetime(),
  }),
  z.object({ type: z.literal("connection.closed"), ...eventBase, connectionId: z.string().regex(/^mcp:\S+$/) }),
  /** Обратное включение (cortex `emergency-shutdown`, «Отключение обратимо и записано»). */
  z.object({ type: z.literal("user.enabled"), ...eventBase, userId: z.string().min(1) }),
  z.object({ type: z.literal("agent.resumed"), ...eventBase, agentId: z.string().min(1) }),
  z.object({ type: z.literal("connection.opened"), ...eventBase, connectionId: z.string().regex(/^mcp:\S+$/) }),
  /** Пользователь запросил код подтверждения номера; номер и код core берёт по внутреннему API, в событии их нет. */
  z.object({ type: z.literal("user.phone_verification_requested"), ...eventBase, userId: z.string().min(1), verificationId: z.uuid() }),
  /** Пользователь попросил пробное уведомление из мастера настройки. */
  z.object({ type: z.literal("user.test_notification_requested"), ...eventBase, userId: z.string().min(1) }),
  /** События совместных пространств (collaborative-spaces). */
  z.object({ type: z.literal("space.member_removed"), ...eventBase, spaceId: z.string().min(1), userId: z.string().min(1) }),
  z.object({ type: z.literal("space.member_role_changed"), ...eventBase, spaceId: z.string().min(1), userId: z.string().min(1), role: CortexSpaceRole }),
  z.object({ type: z.literal("space.roster_changed"), ...eventBase, spaceId: z.string().min(1) }),
  z.object({ type: z.literal("space.archived"), ...eventBase, spaceId: z.string().min(1) }),
]);
export type CortexEvent = z.infer<typeof CortexEvent>;

// ---------------------------------------------------------------------------------------------
// Общие примеры токена полномочий (задача 3.4a): одни и те же у издателя и потребителя
// ---------------------------------------------------------------------------------------------

export const EXAMPLE_GRANTED_TOOLS: readonly GrantedTool[] = [
  { key: "web.fetch@1", approval: "never", risk: "read" },
  { key: "doc.parse@2", approval: "never", risk: "read" },
  { key: "mcp:erp/stock.get", approval: "never", risk: "read" },
  { key: "mcp:erp/po.create", approval: "always", risk: "irreversible" },
];

const exampleClaims = {
  iss: "megabrain-cortex",
  iat: 1_796_634_000,
  exp: 1_796_634_300,
  jti: "tok-1",
  aud: CAPABILITY_TOKEN_AUDIENCE,
  sub: "user:42",
  tenant: "acme",
  run_id: "run-1",
  agent: { id: "supplier-monitor", version: 8 },
  limits: { maxSteps: 60, maxTokens: 2_000_000, timeout: "2h" },
  pv: 17,
} as const;

/** Токен полномочий с перечнем прав. */
export const EXAMPLE_CAPABILITY_CLAIMS_LIST: CapabilityTokenClaims = { ...exampleClaims, tools: [...EXAMPLE_GRANTED_TOOLS] };
/** Тот же набор прав хэшем: полный набор отдаётся отдельным запросом. */
export const EXAMPLE_CAPABILITY_CLAIMS_HASH: CapabilityTokenClaims = {
  ...exampleClaims,
  tools_hash: toolsHash(EXAMPLE_GRANTED_TOOLS),
};

/**
 * megabrain-cortex contract for runtime (task 3.4; design, decisions 8, 9, 14).
 *
 * Contract owner is cortex (`openspec/config.yaml`); it is recorded here from the consumer side
 * so core, the cortex stub, and real cortex are validated against the same schemas and examples.
 * Divergences from change `stage-1-first-launch` are documented in `docs/contracts/cortex.md`.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { ApprovalPolicy } from "./approval.js";
import { AgentSpec } from "./agent-spec.js";
import { DEFAULT_TENANT_CONTEXT_POLICY, TenantContextPolicy } from "./context.js";
import { QuotaExceededDetail, QuotaTokenBudget } from "./quotas.js";

export * from "./quotas.js";
export { DEFAULT_TENANT_CONTEXT_POLICY, TenantContextPolicy };
import {
  DOC_CREATE_TOOL_KEY,
  DOC_EDIT_TOOL_KEY,
  DOC_READ_TOOL_KEY,
  DOC_TOOL_KEYS,
  PAGE_BUILDER_AGENT_ID,
  PAGE_CREATE_TOOL_KEY,
  SpacePath,
} from "./space.js";
import {
  CONTEXT_LIST_TOOL_KEY,
  CONTEXT_QUERY_TOOL_KEY,
  CONTEXT_READ_TOOL_KEY,
  CONTEXT_SAVE_TOOL_KEY,
  CONTEXT_SEARCH_TOOL_KEY,
  CONTEXT_SHARE_TOOL_KEY,
  PAGE_SYSTEM_TOOL_KEYS,
  PLATFORM_CONTEXT_TOOL_KEYS,
  TOOL_QUEUES,
} from "./tool-classes.js";

export {
  CONTEXT_LIST_TOOL_KEY,
  CONTEXT_QUERY_TOOL_KEY,
  CONTEXT_READ_TOOL_KEY,
  CONTEXT_SAVE_TOOL_KEY,
  CONTEXT_SEARCH_TOOL_KEY,
  CONTEXT_SHARE_TOOL_KEY,
  DOC_CREATE_TOOL_KEY,
  DOC_EDIT_TOOL_KEY,
  DOC_READ_TOOL_KEY,
  DOC_TOOL_KEYS,
  PAGE_BUILDER_AGENT_ID,
  PAGE_CREATE_TOOL_KEY,
  PAGE_SYSTEM_TOOL_KEYS,
  PLATFORM_CONTEXT_TOOL_KEYS,
};

// ---------------------------------------------------------------------------------------------
// Tokens
// ---------------------------------------------------------------------------------------------

/** Signing algorithm for both tokens. Keys are published in JWKS with `kid`. */
export const TOKEN_ALG = "ES256";
/** Distinct `aud` values so a session token cannot be presented as an authorization token (cortex, design, decision 3). */
export const SESSION_TOKEN_AUDIENCE = "megabrain-session";
export const CAPABILITY_TOKEN_AUDIENCE = "megabrain-run";
export const JWKS_PATH = "/.well-known/jwks.json";

/** Tool risk class (cortex, `tool-registry`): read, write, external send, irreversible. */
export const RiskClass = z.enum(["read", "write", "external", "irreversible"]);
export type RiskClass = z.infer<typeof RiskClass>;

const jwtTimes = {
  iss: z.string().min(1),
  iat: z.number().int(),
  exp: z.number().int(),
  jti: z.string().min(1),
};

/** Session token: verified by the gateway (`client-gateway` spec, "Connection authentication"). */
export const SessionTokenClaims = z.object({
  ...jwtTimes,
  aud: z.literal(SESSION_TOKEN_AUDIENCE),
  /** User. */
  sub: z.string().min(1),
  tenant: z.string().min(1),
  roles: z.array(z.string().min(1)),
  /** Client policy version at issuance time. */
  pv: z.number().int().nonnegative(),
  /** Cortex session to which the token is bound. */
  sid: z.string().min(1),
  /** Registered device from which the login occurred (cortex, `device-registry`). */
  device_id: z.string().min(1).optional(),
  /** User department ancestor IDs from root to current department (`space-context-stage-5`). */
  dept_ancestors: z.array(z.number().int().positive()).max(64).optional(),
});
export type SessionTokenClaims = z.infer<typeof SessionTokenClaims>;

/**
 * `POST /internal/v1/tools` — built-in tool registration by a worker release (cortex, `tool-registry`).
 * Repeating the same "name and version" pair with identical data is safe; a different queue class returns `409 tool_conflict`.
 */
export const ToolRegistration = z.object({
  /** Worker release (Build ID) registering the tools. */
  release: z.string().min(1).max(200),
  tools: z
    .array(
      z.object({
        name: z.string().regex(/^[a-z0-9][a-z0-9._-]*$/).max(100),
        version: z.number().int().positive(),
        queue: z.enum(TOOL_QUEUES),
        description: z.string().max(1000).optional(),
        systemOnly: z.boolean().optional(),
      }),
    )
    .min(1)
    .max(500),
});
export type ToolRegistration = z.infer<typeof ToolRegistration>;
export const ToolRegistrationResult = z.object({ registered: z.number().int(), unchanged: z.number().int() });
export type ToolRegistrationResult = z.infer<typeof ToolRegistrationResult>;

/**
 * User provisioning workflow (cortex `user-provisioning`; core design, decision 15). Started by cortex
 * via Temporal client; code and worker live in core. Deterministic ID: re-starting does not create a duplicate.
 */
export const PROVISION_WORKFLOW = "provisionUserWorkflow";
export const PROVISION_TASK_QUEUE = "harness";
export const provisionWorkflowId = (tenant: string, userId: string): string => `provision/${tenant}/${userId}`;
export const ProvisionInput = z.object({
  tenant: z.string().min(1),
  /** `user:{id}`. */
  userId: z.string().min(1),
  /** Quotas across user roles: maximum value among roles. */
  quotas: z.object({ spaceBytes: z.number().int().positive() }).optional(),
});
export type ProvisionInput = z.infer<typeof ProvisionInput>;
/** Provisioning steps — activity names; "error" status identifies the step. */
export const PROVISION_STEPS = ["createUserSpace", "startHarness"] as const;

/** Tool allowed for the run: key as in `specTools`, token approval policy, and risk class. */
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
 * Run authorization token (`run-authorization` spec). Permission set is either a list (`tools`) or,
 * if above threshold, a hash (`tools_hash`); `GET /runs/{id}/permissions` then serves the full set.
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
    /** Platform-delegated target agents (e.g. `["page-builder"]` on eligible client-facing runs). */
    can_run_agents: z.array(z.string().min(1)).optional(),
    /** Scoped Space access for delegated `page-builder` runs. */
    space_access: z
      .object({
        read: z.array(z.string().min(1)),
        writePrefix: z.string().min(1),
      })
      .optional(),
    /** Active renewable quota budget for local fail-safe enforcement (`token-quotas`). */
    quota: QuotaTokenBudget.optional(),
    /** User department ancestor IDs from root to current department (`space-context-stage-1`). */
    dept_ancestors: z.array(z.number().int().positive()).max(64).optional(),
    /** Tenant context governance policy (`space-context-stage-5`). */
    context_policy: TenantContextPolicy.optional(),
    /** True if the run's granted tool set contains any `risk = "external"` tool (needed when `tools_hash` is used). */
    has_external_tools: z.boolean().optional(),
  })
  .refine((c) => (c.tools === undefined) !== (c.tools_hash === undefined), {
    message: "exactly one of tools or tools_hash is required",
    path: ["tools"],
  });
export type CapabilityTokenClaims = z.infer<typeof CapabilityTokenClaims>;

/** Short-lived ES256 token of a Space participant for HTTP file/artifact operations. */
export const SpaceTokenClaims = z.object({
  ...jwtTimes,
  aud: z.literal(CAPABILITY_TOKEN_AUDIENCE),
  sub: z.string().min(1),
  tenant: z.string().min(1),
  space_id: z.string().min(1),
  space_role: CortexSpaceRole,
  pv: z.number().int().nonnegative(),
  /** User department ancestor IDs from root to current department (`space-context-stage-1`). */
  dept_ancestors: z.array(z.number().int().positive()).max(64).optional(),
  /** Tenant context governance policy (`space-context-stage-5`). */
  context_policy: TenantContextPolicy.optional(),
});
export type SpaceTokenClaims = z.infer<typeof SpaceTokenClaims>;

/**
 * Permission set hash over canonical form: tools sorted ascending by key, fields ordered key, approval, risk.
 * Shared function across issuer (cortex) and consumer (core) — `run-authorization` spec, "Permission set as list or hash".
 */
export function toolsHash(tools: readonly GrantedTool[]): string {
  const canonical = [...tools]
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map((t) => [t.key, t.approval, t.risk]);
  return `sha256:${createHash("sha256").update(JSON.stringify(canonical)).digest("hex")}`;
}

// ---------------------------------------------------------------------------------------------
// Internal cortex API for runtime (service accounts, Bearer)
// ---------------------------------------------------------------------------------------------

export const CORTEX_INTERNAL_PREFIX = "/internal/v1";

/** Internal API error: HTTP status plus machine-readable code. */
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
  "quota_exceeded",
]);
export type CortexErrorCode = z.infer<typeof CortexErrorCode>;
export const CortexError = z.object({
  code: CortexErrorCode,
  message: z.string(),
  quota: QuotaExceededDetail.optional(),
});
export type CortexError = z.infer<typeof CortexError>;

/** `GET /internal/v1/agents/{agentId}` — agent, its status, and current version. */
export const AgentInfo = z.object({
  id: z.string().min(1),
  status: z.enum(["active", "stopped"]),
  currentVersion: z.number().int().positive().nullable(),
});
export type AgentInfo = z.infer<typeof AgentInfo>;

/** `GET /internal/v1/agents/{agentId}/versions/{version}` — immutable spec version. */
export const AgentVersionResponse = z.object({
  agentId: z.string().min(1),
  version: z.number().int().positive(),
  spec: AgentSpec,
});
export type AgentVersionResponse = z.infer<typeof AgentVersionResponse>;

/** `GET /internal/v1/users/{userId}/agents` — published agents the user is allowed to run. */
export const AvailableAgents = z.object({
  agents: z.array(
    z.object({
      id: z.string().min(1),
      title: z.string(),
      description: z.string(),
      version: z.number().int().positive(),
      origin: z.enum(["tenant", "platform"]).optional(),
      kind: z.enum(["custom", "system"]).optional(),
    }),
  ),
});
export type AvailableAgents = z.infer<typeof AvailableAgents>;

const hasControl = (s: string): boolean => {
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
};

/** Validated Space path for delegated `dataSources`: only `inbox/`, `docs/`, or `artifacts/`, never `.derived/`. */
export const DelegatedDataSourcePath = SpacePath.refine((p) => !p.startsWith(".derived/"), "dataSources cannot reference .derived/").refine(
  (p) => !hasControl(p),
  "dataSources path must not contain control characters",
);

/** `POST /internal/v1/runs` — issue a capability token when a run starts. */
export const AuthorizeRunRequest = z.object({
  runId: z.string().min(1),
  userId: z.string().min(1),
  agentId: z.string().min(1),
  version: z.number().int().positive(),
  /** Initiator run: child run permissions cannot exceed its permissions. */
  parentRunId: z.string().min(1).optional(),
  spaceId: z.string().min(1).max(64).optional(),
  threadId: z.string().min(1).max(200).optional(),
  /** Explicit client-facing flag: enables auto-attaching `page.create@1` when `page-builder` is active. */
  clientFacing: z.boolean().optional(),
  /** Read-only Space paths granted to a delegated `page-builder` child run. */
  dataSources: z.array(DelegatedDataSourcePath).max(100).optional(),
});
export type AuthorizeRunRequest = z.infer<typeof AuthorizeRunRequest>;

export const TokenResponse = z.object({ token: z.string().min(1), expiresAt: z.iso.datetime() });
export type TokenResponse = z.infer<typeof TokenResponse>;

/** `POST /internal/v1/runs/{runId}/renew` — renew with permission recalculation on the same agent version. */
export const RenewRunRequest = z.object({ token: z.string().min(1) });

/** `POST /internal/v1/runs/{runId}/upgrade` — permissions for a newly published version of a running run. */
export const UpgradeRunRequest = z.object({ token: z.string().min(1), version: z.number().int().positive() });

/** `GET /internal/v1/runs/{runId}/permissions?hash=...` — full permission set for a token with `tools_hash`. */
export const PermissionsResponse = z.object({ hash: z.string(), tools: z.array(GrantedTool) });
export type PermissionsResponse = z.infer<typeof PermissionsResponse>;

/** `POST /internal/v1/runs/{runId}/usage` — idempotent per-step weighted token accounting (`token-quotas`). */
export const ReportUsageRequest = z.object({
  stepId: z.string().min(1).max(200),
  model: z.object({
    provider: z.string().min(1).max(100),
    id: z.string().min(1).max(200),
  }),
  inputTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative(),
});
export type ReportUsageRequest = z.infer<typeof ReportUsageRequest>;

export const ReportUsageResponse = z.object({
  unitsCharged: z.number().int().nonnegative(),
  exhausted: z.boolean(),
  quota: QuotaTokenBudget.optional(),
  exceeded: QuotaExceededDetail.optional(),
});
export type ReportUsageResponse = z.infer<typeof ReportUsageResponse>;

/**
 * `GET /internal/v1/connections/{connectionId}` — MCP connection registry entry (cortex, `connection-registry`).
 * The response contains no secret, only a reference to it in the secret store; the worker fetches the value at call time.
 */
export const ConnectionInfo = z.object({
  id: z.string().regex(/^mcp:\S+$/),
  url: z.url(),
  transport: z.enum(["streamable-http"]),
  auth: z.discriminatedUnion("mode", [
    z.object({ mode: z.literal("none") }),
    /** Service account: `path#field` reference in KV v2 secret store. */
    z.object({ mode: z.literal("service_account"), secretRef: z.string().regex(/^[^#\s]+#[^#\s]+$/) }),
    /** User account: credentials are fetched per call for the run's user (change `user-connections`). */
    z.object({ mode: z.literal("user_account") }),
  ]),
  status: z.enum(["open", "closed"]),
});
export type ConnectionInfo = z.infer<typeof ConnectionInfo>;

/** GET /internal/v1/llm-connections/engines. The loop is independent of the model provider. */
export const HarnessEngine = z.enum(["megabrain", "deepseek"]);
export type HarnessEngine = z.infer<typeof HarnessEngine>;
export const HarnessEngines = z.strictObject({
  defaultEngine: HarnessEngine,
  overrides: z.strictObject({ harness: HarnessEngine.optional(), "page-builder": HarnessEngine.optional() }),
});
export type HarnessEngines = z.infer<typeof HarnessEngines>;

/** LLM provider type: determines the runtime client and connection check format. */
export const LlmProviderKind = z.enum(["deepseek", "openai", "anthropic", "openai-compatible"]);
export type LlmProviderKind = z.infer<typeof LlmProviderKind>;

/**
 * `GET /internal/v1/llm-connections` — LLM connections configured in cortex system settings.
 * `id` is the routing key: `AgentSpec.model.provider` points to the connection, `model.id` to a model within it.
 * The response contains no API key, only a `path#field` reference in KV v2; the worker reads the value itself.
 */
export const LlmConnectionInfo = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
  kind: LlmProviderKind,
  baseUrl: z.url(),
  auth: z.discriminatedUnion("mode", [
    z.object({ mode: z.literal("none") }),
    z.object({ mode: z.literal("api_key"), secretRef: z.string().regex(/^[^#\s]+#[^#\s]+$/) }),
  ]),
  models: z.array(
    z.object({
      id: z.string().min(1).max(200),
      label: z.string().max(200).optional(),
      costMultiplier: z.number().min(0.1).max(100).optional(),
    }),
  ),
  /** Default connection and model: used for internal runtime calls (observation conditions). */
  isDefault: z.boolean(),
  defaultModel: z.string().nullable(),
  status: z.enum(["open", "closed"]),
});
export type LlmConnectionInfo = z.infer<typeof LlmConnectionInfo>;
export const LlmConnections = z.object({ connections: z.array(LlmConnectionInfo) });
export type LlmConnections = z.infer<typeof LlmConnections>;

/** Built-in external embedding provider presets configured in cortex `/settings/llm` (`embedding-model-settings`). */
export const EmbeddingPresetId = z.enum(["openai", "voyage", "cohere", "jina", "mistral", "openrouter"]);
export type EmbeddingPresetId = z.infer<typeof EmbeddingPresetId>;

export const EmbeddingModelMode = z.enum(["preset", "local", "connection"]);
export type EmbeddingModelMode = z.infer<typeof EmbeddingModelMode>;

/**
 * `GET /internal/v1/llm-connections/embedding` — system embedding model configuration for runtime.
 * Contains only a Vault `secretRef` (or `null` for unauthenticated local servers), never the raw API key.
 */
export const InternalEmbeddingConfig = z.object({
  enabled: z.boolean(),
  baseUrl: z.url().optional(),
  secretRef: z.string().regex(/^[^#\s]+#[^#\s]+$/).nullable().optional(),
  model: z.string().min(1).max(200).optional(),
  dimensions: z.number().int().min(64).max(4000).optional(),
  batchSize: z.number().int().min(1).max(512).default(64),
  generation: z.number().int().nonnegative(),
});
export type InternalEmbeddingConfig = z.infer<typeof InternalEmbeddingConfig>;

/** Built-in external reranker provider presets configured in cortex `/settings/llm` (`reranker-model-settings`). */
export const RerankerPresetId = z.enum(["cohere", "jina", "voyage"]);
export type RerankerPresetId = z.infer<typeof RerankerPresetId>;

export const RerankerModelMode = z.enum(["preset", "local", "connection"]);
export type RerankerModelMode = z.infer<typeof RerankerModelMode>;

/**
 * `GET /internal/v1/llm-connections/reranker` — optional system reranker model configuration for runtime.
 * Contains only a Vault `secretRef` (or `null` for unauthenticated local servers), never the raw API key.
 */
export const InternalRerankerConfig = z.object({
  enabled: z.boolean(),
  baseUrl: z.url().optional(),
  secretRef: z.string().regex(/^[^#\s]+#[^#\s]+$/).nullable().optional(),
  model: z.string().min(1).max(200).optional(),
  topN: z.number().int().min(1).max(50).default(25),
});
export type InternalRerankerConfig = z.infer<typeof InternalRerankerConfig>;

/** `GET /internal/v1/departments` — active department hierarchy metadata for context chip labels (`space-context-stage-5`). */
export const InternalDepartmentSummary = z.object({
  id: z.number().int().positive(),
  name: z.string().min(1).max(200),
  parentId: z.number().int().positive().nullable(),
  ancestors: z.array(z.number().int().positive()).max(64),
});
export type InternalDepartmentSummary = z.infer<typeof InternalDepartmentSummary>;

export const InternalDepartmentsResponse = z.object({
  departments: z.array(InternalDepartmentSummary),
});
export type InternalDepartmentsResponse = z.infer<typeof InternalDepartmentsResponse>;

/** `GET /internal/v1/users/{userId}/contacts` — contacts for notifications (cortex, `identity-access`). */
export const UserContacts = z.object({
  /** null — no address (not provided by SSO): without WhatsApp, notifications remain in the client. */
  email: z.email().nullable(),
  phone: z.string().regex(/^\+[1-9]\d{6,14}$/).nullable(),
  preferredChannel: z.enum(["email", "whatsapp"]).nullable(),
  /** Connected Gmail or Outlook mailbox: notification emails are sent through it to the user. */
  mailbox: z
    .object({ provider: z.enum(["google", "microsoft"]), address: z.email(), state: z.enum(["connected", "reauth_required"]) })
    .nullable()
    .optional(),
});
export type UserContacts = z.infer<typeof UserContacts>;

/** `GET /internal/v1/users/{userId}/mailbox-token` — access token for the connected mailbox (cortex, `notification-channels`). */
export const MailboxToken = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("connected"),
    provider: z.enum(["google", "microsoft"]),
    address: z.email(),
    accessToken: z.string().min(1),
    expiresAt: z.iso.datetime(),
  }),
  /** Provider rejected token refresh: re-authentication required; email falls back to backup channel. */
  z.object({ state: z.literal("reauth_required"), provider: z.enum(["google", "microsoft"]), address: z.email() }),
  z.object({ state: z.literal("none") }),
]);
export type MailboxToken = z.infer<typeof MailboxToken>;

/** `GET /internal/v1/users/{userId}/phone-verifications/{id}` — phone number and code to send via WhatsApp. */
export const PhoneVerification = z.object({ phone: z.string().regex(/^\+[1-9]\d{6,14}$/), code: z.string().regex(/^\d{6}$/) });
export type PhoneVerification = z.infer<typeof PhoneVerification>;

export const SpaceConnectionRef = z.object({
  id: z.string().min(1),
  allowedTools: z.array(z.string().min(1)).optional(),
});
export type SpaceConnectionRef = z.infer<typeof SpaceConnectionRef>;

/** `GET /internal/v1/spaces/{spaceId}` — shared space metadata and roster. */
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

/** `GET /internal/v1/spaces/{spaceId}/members/{userId}` — membership, role, and ES256 `spaceToken`. */
export const InternalSpaceMember = z.object({
  spaceId: z.string().min(1),
  userId: z.string().min(1),
  userName: z.string().min(1).optional(),
  role: CortexSpaceRole,
  spaceToken: z.string().min(1),
});
export type InternalSpaceMember = z.infer<typeof InternalSpaceMember>;

/** Summary of a Space the user belongs to (`GET /internal/v1/users/{userId}/spaces`). */
export const UserSpaceSummary = z.object({
  id: z.string().min(1),
  title: z.string(),
  role: CortexSpaceRole,
  status: z.enum(["active", "archived"]),
  slug: z.string().min(1).optional(),
  description: z.string().optional(),
});
export type UserSpaceSummary = z.infer<typeof UserSpaceSummary>;

/** `GET /internal/v1/users/{userId}/spaces` — list of the user's Spaces. */
export const InternalUserSpaces = z.object({
  spaces: z.array(UserSpaceSummary),
});
export type InternalUserSpaces = z.infer<typeof InternalUserSpaces>;

/** Open database connection metadata for semantic catalog introspection (`GET /internal/v1/connections/databases`). */
export const InternalDatabaseSummary = z.object({
  id: z.string().min(1),
  connectionId: z.string().regex(/^mcp:\S+$/),
  title: z.string(),
  engine: z.string().min(1),
  status: z.enum(["open", "closed"]),
  tablesTool: z.string().min(1).optional(),
  sqlTool: z.string().min(1).optional(),
  spaceIds: z.array(z.string().min(1)).default([]),
});
export type InternalDatabaseSummary = z.infer<typeof InternalDatabaseSummary>;

export const InternalDatabasesResponse = z.object({
  databases: z.array(InternalDatabaseSummary),
});
export type InternalDatabasesResponse = z.infer<typeof InternalDatabasesResponse>;

// ---------------------------------------------------------------------------------------------
// mb.cortex.events events
// ---------------------------------------------------------------------------------------------

export const CORTEX_EVENTS_TOPIC = "mb.cortex.events";

const eventBase = {
  id: z.string().min(1),
  time: z.iso.datetime(),
  tenant: z.string().min(1),
  /** Client policy version after update. */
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
    /** Revocation timestamp: the gateway rejects device tokens with `iat` at or before this time. */
    revokedAt: z.iso.datetime(),
  }),
  z.object({ type: z.literal("connection.closed"), ...eventBase, connectionId: z.string().regex(/^mcp:\S+$/) }),
  /** Re-enabling (cortex `emergency-shutdown`, "Shutdown is reversible and logged"). */
  z.object({ type: z.literal("user.enabled"), ...eventBase, userId: z.string().min(1) }),
  z.object({ type: z.literal("agent.resumed"), ...eventBase, agentId: z.string().min(1) }),
  z.object({ type: z.literal("connection.opened"), ...eventBase, connectionId: z.string().regex(/^mcp:\S+$/) }),
  /** User requested a phone verification code; core fetches the number and code via the internal API, omitted from the event. */
  z.object({ type: z.literal("user.phone_verification_requested"), ...eventBase, userId: z.string().min(1), verificationId: z.uuid() }),
  /** User requested a test notification from the setup wizard. */
  z.object({ type: z.literal("user.test_notification_requested"), ...eventBase, userId: z.string().min(1) }),
  /** Collaborative space events (collaborative-spaces). */
  z.object({ type: z.literal("space.member_removed"), ...eventBase, spaceId: z.string().min(1), userId: z.string().min(1) }),
  z.object({ type: z.literal("space.member_role_changed"), ...eventBase, spaceId: z.string().min(1), userId: z.string().min(1), role: CortexSpaceRole }),
  z.object({ type: z.literal("space.roster_changed"), ...eventBase, spaceId: z.string().min(1) }),
  z.object({ type: z.literal("space.archived"), ...eventBase, spaceId: z.string().min(1) }),
  /** System embedding model changed in cortex `/settings/llm` (`embedding-model-settings`). */
  z.object({
    type: z.literal("llm.embedding_model_changed"),
    ...eventBase,
    enabled: z.boolean(),
    model: z.string().min(1).max(200).optional(),
    dimensions: z.number().int().min(64).max(4000).optional(),
    generation: z.number().int().nonnegative(),
  }),
  /** Database connection metadata or Space bindings changed (`space-context-stage-4`). */
  z.object({
    type: z.literal("connection.catalog_changed"),
    ...eventBase,
    connectionId: z.string().regex(/^mcp:\S+$/),
    kind: z.literal("database"),
    action: z.enum(["upserted", "deleted"]),
  }),
  /** Optional reranker model settings updated in cortex `/settings/llm` (`space-context-stage-5`). */
  z.object({
    type: z.literal("llm.reranker_model_changed"),
    ...eventBase,
    enabled: z.boolean(),
    model: z.string().min(1).max(200).optional(),
  }),
  /** Tenant context governance policy updated in cortex (`space-context-stage-5`). */
  z.object({
    type: z.literal("policy.context_updated"),
    ...eventBase,
  }),
  /** User or subtree department membership changed (even if effective roles stayed identical; `space-context-stage-5`). */
  z.object({
    type: z.literal("user.department_changed"),
    ...eventBase,
    userIds: z.array(z.string().min(1)).max(5000),
    departmentId: z.number().int().positive().nullable().optional(),
  }),
]);
export type CortexEvent = z.infer<typeof CortexEvent>;

// ---------------------------------------------------------------------------------------------
// Shared capability token examples (task 3.4a): identical across issuer and consumer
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

/** Capability token with inline permission list. */
export const EXAMPLE_CAPABILITY_CLAIMS_LIST: CapabilityTokenClaims = { ...exampleClaims, tools: [...EXAMPLE_GRANTED_TOOLS] };
/** Same permission set by hash: the full set is fetched via a separate request. */
export const EXAMPLE_CAPABILITY_CLAIMS_HASH: CapabilityTokenClaims = {
  ...exampleClaims,
  tools_hash: toolsHash(EXAMPLE_GRANTED_TOOLS),
};

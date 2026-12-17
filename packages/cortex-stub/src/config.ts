import { readFile } from "node:fs/promises";
import { AgentSpec, ApprovalPolicy } from "@megabrain/contracts";
import {
  ConnectionInfo,
  CortexSpaceRole,
  DEFAULT_TENANT_CONTEXT_POLICY,
  HarnessEngines,
  InternalDepartmentSummary,
  InternalEmbeddingConfig,
  InternalRerankerConfig,
  LlmConnectionInfo,
  PAGE_SYSTEM_TOOL_KEYS,
  RiskClass,
  TenantContextPolicy,
} from "@megabrain/contracts/cortex";
import { z } from "zod";

/** Cortex stub data (design, decision 14): everything the real cortex would store in its database. */
export const StubConfig = z.object({
  issuer: z.string().default("megabrain-cortex-stub"),
  tenant: z.string().min(1),
  /** Capability token lifetime, in seconds (cortex: minutes). */
  capabilityTtlSec: z.number().int().positive().default(300),
  /** Session token lifetime, in seconds (cortex: 1 hour). */
  sessionTtlSec: z.number().int().positive().default(3600),
  /** Permission sets exceeding the threshold are stored in the token as a hash. */
  toolsHashThreshold: z.number().int().positive().default(50),
  /** Service account tokens granted access to the internal API. */
  technicalTokens: z.array(z.string().min(8)).min(1),
  /** Phone verifications: `userId → verificationId → {phone, code}`. */
  phoneVerifications: z.record(z.string(), z.record(z.string(), z.object({ phone: z.string(), code: z.string() }))).default({}),
  users: z.record(
    z.string(),
    z.object({
      status: z.enum(["active", "disabled"]).default("active"),
      roles: z.array(z.string()).default(["employee"]),
      email: z.email().nullable(),
      phone: z.string().nullable().default(null),
      preferredChannel: z.enum(["email", "whatsapp"]).nullable().default(null),
      /** Connected mailbox; the stub issues a dummy access token. */
      mailbox: z
        .object({ provider: z.enum(["google", "microsoft"]), address: z.email(), state: z.enum(["connected", "reauth_required"]).default("connected") })
        .nullable()
        .default(null),
      /** Agents the user is allowed to run (`agent:run`). */
      canRun: z.array(z.string()).default([]),
      /** Tools the user is not authorized to use. */
      deniedTools: z.array(z.string()).default([]),
      /** Optional department ancestor IDs for nested context scopes (`space-context-stage-1`). */
      deptAncestors: z.array(z.number().int().positive()).optional(),
    }),
  ),
  agents: z.record(
    z.string(),
    z.object({
      status: z.enum(["active", "stopped"]).default("active"),
      origin: z.enum(["tenant", "platform"]).default("tenant"),
      kind: z.enum(["custom", "system"]).default("custom"),
      title: z.string(),
      description: z.string().default(""),
      currentVersion: z.number().int().positive().nullable(),
      versions: z.record(z.string(), AgentSpec),
    }),
  ),
  /** Tool risk class; tools without a class are unavailable to agents (cortex, `tool-registry`). */
  toolRisk: z.record(z.string(), RiskClass),
  /** Tools marked `systemOnly`: assignable solely to platform system agents (e.g. `page-builder`). */
  systemOnlyTools: z.array(z.string()).default([...PAGE_SYSTEM_TOOL_KEYS]),
  /** Default approval policy based on risk class (cortex, `connection-registry`). */
  approvalByRisk: z.record(RiskClass, ApprovalPolicy).default({ read: "never", write: "always", external: "always", irreversible: "always" }),
  /** Registry of MCP connections. */
  connections: z.record(z.string(), ConnectionInfo.omit({ id: true, status: true })).default({}),
  /** LLM connections from system settings; when empty, the runtime uses the fallback model from env. */
  harnessEngines: HarnessEngines.default({ defaultEngine: "megabrain", overrides: {} }),
  llmConnections: z.array(LlmConnectionInfo).default([]),
  embeddingConfig: InternalEmbeddingConfig.default({ enabled: false, batchSize: 64, generation: 0 }),
  rerankerConfig: InternalRerankerConfig.default({ enabled: false, topN: 25 }),
  contextPolicy: TenantContextPolicy.default(DEFAULT_TENANT_CONTEXT_POLICY),
  departments: z.array(InternalDepartmentSummary).default([]),
  /** Disabled MCP connections: their tools are excluded from permissions. */
  closedConnections: z.array(z.string()).default([]),
  /** Shared spaces and their membership/roster for the internal API and tests. */
  spaces: z
    .record(
      z.string(),
      z.object({
        title: z.string(),
        slug: z.string().min(1).optional(),
        description: z.string().optional(),
        status: z.enum(["active", "archived"]).default("active"),
        quotaBytes: z.number().int().positive().default(5 * 1024 * 1024 * 1024),
        members: z.record(z.string(), CortexSpaceRole).default({}),
        agents: z.array(z.string()).default([]),
        connections: z
          .array(
            z.object({
              id: z.string().min(1),
              allowedTools: z.array(z.string().min(1)).optional(),
            }),
          )
          .default([]),
      }),
    )
    .default({}),
  /** Optional renewable quota configuration (`token-quotas`) for unit and integration tests. */
  quotas: z
    .object({
      sessionWindowHours: z.number().int().min(1).max(72).default(5),
      timezone: z.string().min(1).max(64).default("UTC"),
      weights: z
        .object({
          input: z.number().nonnegative().default(0.25),
          cachedInput: z.number().nonnegative().default(0.05),
          output: z.number().nonnegative().default(1.0),
        })
        .default({ input: 0.25, cachedInput: 0.05, output: 1.0 }),
      modelMultipliers: z.record(z.string(), z.number().positive()).default({}),
      defaultSessionLimit: z.number().int().nonnegative().nullable().default(null),
      defaultWeeklyLimit: z.number().int().nonnegative().nullable().default(null),
      tenantSessionLimit: z.number().int().nonnegative().nullable().default(null),
      tenantWeeklyLimit: z.number().int().nonnegative().nullable().default(null),
      departments: z
        .record(
          z.string(),
          z.object({
            id: z.number().int().positive(),
            name: z.string().min(1),
            parentId: z.string().optional(),
            sessionLimit: z.number().int().nonnegative().nullable().default(null),
            weeklyLimit: z.number().int().nonnegative().nullable().default(null),
          }),
        )
        .default({}),
      users: z
        .record(
          z.string(),
          z.object({
            departmentKey: z.string().optional(),
            sessionLimit: z.number().int().nonnegative().nullable().optional(),
            weeklyLimit: z.number().int().nonnegative().nullable().optional(),
          }),
        )
        .default({}),
    })
    .optional(),
});
export type StubConfig = z.infer<typeof StubConfig>;
export type StubConfigInput = z.input<typeof StubConfig>;

export async function loadStubConfig(path: string): Promise<StubConfig> {
  return StubConfig.parse(JSON.parse(await readFile(path, "utf8")));
}

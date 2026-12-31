import type { AgentRunKind } from "./agent-events.js";
import type { AgentSpec } from "./agent-spec.js";
import type { ApprovalPolicy } from "./approval.js";
import type { RiskClass } from "./cortex.js";
import type { QuotaTokenBudget } from "./quotas.js";

/** A space thread orchestrates farm runs. It never executes a model turn itself. */
export type RunKind = Extract<AgentRunKind, "harness" | "farm">;

interface RunScope {
  readonly runId: string;
  readonly kind: RunKind;
  readonly tenant: string;
  readonly userId: string;
  readonly spaceId?: string;
}

export interface PrepareRunInput extends RunScope {
  readonly agentId: string;
  readonly version: number;
  readonly upgrade?: boolean;
  readonly refresh?: boolean;
}

export interface TurnToolsInput extends RunScope {
  readonly deviceId?: string;
}

/** Effective tool after combining the specification and the grant. */
export interface RunTool {
  readonly key: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly approval: ApprovalPolicy;
  readonly risk: RiskClass;
  readonly source: "registry" | "mcp" | "system" | "local";
}

/** Activity result persisted in workflow history. Keep the capability token in the activity. */
export interface RunSetup {
  readonly agent: { readonly id: string; readonly version: number };
  readonly model: Readonly<AgentSpec["model"]>;
  readonly system: string;
  readonly tools: readonly RunTool[];
  readonly limits: { readonly maxSteps: number; readonly maxTokens: number; readonly timeoutMs: number };
  readonly quota?: QuotaTokenBudget;
}

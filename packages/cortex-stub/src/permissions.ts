import { combineApproval, specTools, type AgentSpec } from "@megabrain/contracts";
import { PAGE_BUILDER_AGENT_ID, PAGE_CREATE_TOOL_KEY, type GrantedTool } from "@megabrain/contracts/cortex";
import type { StubConfig } from "./config.js";

/**
 * Run permissions are the intersection of spec tools, user permissions, and the registry (tool has a risk class,
 * connection is open). Approval policy combines the spec policy and the risk-class policy (cortex, design 9a).
 * Non-system agents never receive `systemOnly` tools (`page-generation` spec).
 */
export function grantedTools(config: StubConfig, userId: string, spec: AgentSpec): GrantedTool[] {
  const user = config.users[userId];
  if (!user) return [];
  const agent = config.agents[spec.id];
  const isSystem = agent?.kind === "system";
  const systemOnly = new Set(config.systemOnlyTools);
  const out: GrantedTool[] = [];
  for (const t of specTools(spec)) {
    if (!isSystem && systemOnly.has(t.key)) continue;
    const risk = config.toolRisk[t.key];
    if (!risk) continue;
    if (!isSystem && user.deniedTools.includes(t.key)) continue;
    if (t.source === "mcp" && config.closedConnections.some((c) => t.key.startsWith(`${c}/`))) continue;
    out.push({ key: t.key, risk, approval: combineApproval(t.approval, config.approvalByRisk[risk] ?? "always") });
  }
  return out;
}

/**
 * Child run permissions cannot exceed parent run permissions (spec `run-authorization`),
 * with a controlled delegation exception for system agent `page-builder`: when the parent holds
 * `page.create@1`, `page-builder` receives ONLY its declared `systemOnly` `page.*@1` tools
 * (strictly excluding `page.create@1`, `space.*`, `fs.*`, `mcp:*`, `web.fetch`).
 */
export function narrowToParent(
  tools: GrantedTool[],
  parent: readonly GrantedTool[] | undefined,
  opts?: { agentId?: string; isSystem?: boolean; systemOnlyTools?: readonly string[] },
): GrantedTool[] {
  if (!parent) return tools;
  if (opts?.isSystem && opts.agentId === PAGE_BUILDER_AGENT_ID) {
    if (!parent.some((t) => t.key === PAGE_CREATE_TOOL_KEY)) return [];
    const allowedSystem = new Set(opts.systemOnlyTools ?? []);
    return tools.filter(
      (t) =>
        allowedSystem.has(t.key) &&
        t.key !== PAGE_CREATE_TOOL_KEY &&
        !t.key.startsWith("fs.") &&
        !t.key.startsWith("mcp:") &&
        !t.key.startsWith("space.") &&
        !t.key.startsWith("web.fetch"),
    );
  }
  const allowed = new Set(parent.map((t) => t.key));
  return tools.filter((t) => allowed.has(t.key));
}

/** Auto-attaches `page.create@1` (`approval: never`, `risk: read`) to eligible client-facing runs. */
export function withPlatformAutoAttach(
  tools: GrantedTool[],
  opts: { clientFacing: boolean; isSystem: boolean; pageBuilderActive: boolean },
): { tools: GrantedTool[]; canRunAgents?: string[] } {
  if (!opts.clientFacing || opts.isSystem || !opts.pageBuilderActive) {
    return { tools };
  }
  const hasCreate = tools.some((t) => t.key === PAGE_CREATE_TOOL_KEY);
  const next = hasCreate ? tools : [...tools, { key: PAGE_CREATE_TOOL_KEY, approval: "never" as const, risk: "read" as const }];
  return { tools: next, canRunAgents: [PAGE_BUILDER_AGENT_ID] };
}

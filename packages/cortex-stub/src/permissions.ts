import { combineApproval, specTools, type AgentSpec } from "@megabrain/contracts";
import {
  DOC_TOOL_KEYS,
  PAGE_BUILDER_AGENT_ID,
  PAGE_CREATE_TOOL_KEY,
  PLATFORM_CONTEXT_TOOL_KEYS,
  type GrantedTool,
} from "@megabrain/contracts/cortex";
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
        !t.key.startsWith("context.") &&
        !t.key.startsWith("web.fetch"),
    );
  }
  const allowed = new Set(parent.map((t) => t.key));
  return tools.filter((t) => allowed.has(t.key));
}

/**
 * Auto-attaches platform client-facing tools:
 * - `page.create@1` (+ `canRunAgents: [page-builder]`) when `page-builder` is active;
 * - `DOC_TOOL_KEYS` (`doc.create@1`, `doc.read@1`, `doc.edit@1`) when registered in `toolRisk` and not denied for the user.
 * System agents (e.g. `page-builder`) and background runs (`clientFacing: false`) never receive auto-attached tools.
 */
export function withPlatformAutoAttach(
  tools: GrantedTool[],
  opts: {
    clientFacing: boolean;
    isSystem: boolean;
    pageBuilderActive: boolean;
    deniedTools?: readonly string[];
    toolRisk?: Readonly<Record<string, GrantedTool["risk"]>>;
  },
): { tools: GrantedTool[]; canRunAgents?: string[] } {
  if (!opts.clientFacing || opts.isSystem) {
    return { tools };
  }
  const denied = new Set(opts.deniedTools ?? []);
  const existing = new Set(tools.map((t) => t.key));
  const added: GrantedTool[] = [];
  let canRunAgents: string[] | undefined;

  if (opts.pageBuilderActive && !denied.has(PAGE_CREATE_TOOL_KEY)) {
    if (!existing.has(PAGE_CREATE_TOOL_KEY)) {
      added.push({ key: PAGE_CREATE_TOOL_KEY, approval: "never", risk: "read" });
      existing.add(PAGE_CREATE_TOOL_KEY);
    }
    canRunAgents = [PAGE_BUILDER_AGENT_ID];
  }

  for (const key of [...DOC_TOOL_KEYS, ...PLATFORM_CONTEXT_TOOL_KEYS]) {
    if (denied.has(key)) continue;
    if (opts.toolRisk && !opts.toolRisk[key]) continue;
    if (!existing.has(key)) {
      added.push({ key, approval: "never", risk: "read" });
      existing.add(key);
    }
  }

  const next = added.length ? [...tools, ...added] : tools;
  return canRunAgents ? { tools: next, canRunAgents } : { tools: next };
}

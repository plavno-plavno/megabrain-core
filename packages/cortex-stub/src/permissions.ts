import { combineApproval, specTools, type AgentSpec } from "@megabrain/contracts";
import type { GrantedTool } from "@megabrain/contracts/cortex";
import type { StubConfig } from "./config.js";

/**
 * Права запуска — пересечение инструментов спеки, прав пользователя и реестра (у инструмента есть класс риска,
 * подключение открыто). Политика согласования — сочетание политики спеки и политики по классу риска (cortex, design 9а).
 */
export function grantedTools(config: StubConfig, userId: string, spec: AgentSpec): GrantedTool[] {
  const user = config.users[userId];
  if (!user) return [];
  const out: GrantedTool[] = [];
  for (const t of specTools(spec)) {
    const risk = config.toolRisk[t.key];
    if (!risk) continue;
    if (user.deniedTools.includes(t.key)) continue;
    if (t.source === "mcp" && config.closedConnections.some((c) => t.key.startsWith(`${c}/`))) continue;
    out.push({ key: t.key, risk, approval: combineApproval(t.approval, config.approvalByRisk[risk] ?? "always") });
  }
  return out;
}

/** Права дочернего запуска не шире прав родительского (спека `run-authorization`). */
export function narrowToParent(tools: GrantedTool[], parent: readonly GrantedTool[] | undefined): GrantedTool[] {
  if (!parent) return tools;
  const allowed = new Set(parent.map((t) => t.key));
  return tools.filter((t) => allowed.has(t.key));
}

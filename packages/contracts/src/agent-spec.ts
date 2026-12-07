/**
 * Схема AgentSpec (спека `agent-spec`; концепт 6.2; design, решение 9).
 * Core владеет схемой и структурной проверкой, cortex — хранением, версиями и проверкой по правам.
 * Согласование задаётся полем `approval` по модели eve вместо списка `needsApproval` концепта.
 */
import { z } from "zod";
import { ApprovalPolicy } from "./approval.js";

const name = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,99}$/, "lowercase name: a-z, 0-9, '.', '_', '-'");
/** Ссылка на объект во внешнем хранилище платформы. */
export const BlobRef = z.string().regex(/^blob:\/\/\S+$/, "must be a blob:// reference");
/** Длительность: целое число и единица `ms`, `s`, `m`, `h`, `d`. */
export const Duration = z.string().regex(/^[1-9]\d*(ms|s|m|h|d)$/, "duration like 30s, 15m, 2h, 7d");

const DURATION_MS = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
export function durationToMs(value: string): number {
  const m = /^(\d+)(ms|s|m|h|d)$/.exec(value);
  if (!m) throw new Error(`invalid duration ${value}`);
  return Number(m[1]) * DURATION_MS[m[2] as keyof typeof DURATION_MS];
}

/** Встроенный инструмент реестра: `registry:{имя}@{версия}`. */
export const RegistryToolRef = z.object({
  ref: z.string().regex(/^registry:[a-z0-9][a-z0-9._-]*@[1-9]\d*$/, "must be registry:{name}@{version}"),
  approval: ApprovalPolicy.optional(),
});

/** Разрешённый инструмент MCP-подключения: имя или имя с политикой согласования. */
export const McpAllowedTool = z.union([
  z.string().min(1).max(200),
  z.object({ name: z.string().min(1).max(200), approval: ApprovalPolicy.optional() }),
]);

/** MCP-подключение: `mcp:{подключение}` со списком разрешённых инструментов. */
export const McpToolRef = z.object({
  ref: z.string().regex(/^mcp:[a-z0-9][a-z0-9._-]*$/, "must be mcp:{connection}"),
  allow: z.array(McpAllowedTool).min(1).max(500),
});

export const ToolRef = z.union([RegistryToolRef, McpToolRef]);

export const AgentSpec = z
  .object({
    id: name,
    version: z.number().int().positive(),
    owner: z.object({ tenant: z.string().min(1).max(100), createdBy: z.string().min(1).max(200) }),
    model: z.object({
      provider: z.string().min(1).max(100),
      id: z.string().min(1).max(200),
      reasoning: z.enum(["none", "low", "medium", "high"]).optional(),
    }),
    instructions: BlobRef,
    skills: z
      .array(z.object({ name: name, description: z.string().min(1).max(1000), ref: BlobRef }))
      .max(100)
      .default([]),
    tools: z.array(ToolRef).max(200),
    subagents: z.array(name).max(50).default([]),
    capabilities: z
      .object({
        canCreateWatch: z.boolean().default(false),
        canRunAgents: z.array(name).max(100).default([]),
      })
      .default({ canCreateWatch: false, canRunAgents: [] }),
    limits: z.object({
      maxSteps: z.number().int().min(1).max(10_000),
      maxTokens: z.number().int().min(1).max(100_000_000),
      timeout: Duration,
    }),
  })
  .strict();

export type AgentSpec = z.infer<typeof AgentSpec>;
export type AgentSpecInput = z.input<typeof AgentSpec>;
export type ToolRef = z.infer<typeof ToolRef>;

/** Инструмент спеки в развёрнутом виде: полное имя и действующая по спеке политика (без поля — `never`). */
export interface SpecTool {
  /** `web.fetch@1` для встроенных, `mcp:erp/po.create` для инструментов подключений. */
  readonly key: string;
  readonly source: "registry" | "mcp";
  readonly approval: ApprovalPolicy;
}

/** Разворачивает ссылки спеки в список инструментов с политиками. */
export function specTools(spec: AgentSpec): SpecTool[] {
  const out: SpecTool[] = [];
  for (const t of spec.tools) {
    if ("allow" in t) {
      for (const a of t.allow) {
        const toolName = typeof a === "string" ? a : a.name;
        const approval = typeof a === "string" ? "never" : (a.approval ?? "never");
        out.push({ key: `${t.ref}/${toolName}`, source: "mcp", approval });
      }
    } else {
      out.push({ key: t.ref.slice("registry:".length), source: "registry", approval: t.approval ?? "never" });
    }
  }
  return out;
}

export interface AgentSpecError {
  readonly path: string;
  readonly message: string;
}

export type ParseAgentSpecResult =
  | { readonly ok: true; readonly spec: AgentSpec }
  | { readonly ok: false; readonly errors: readonly AgentSpecError[] };

/** Структурная проверка спеки; ошибки называют поле (спека `agent-spec`, «Спека не проходит схему»). */
export function parseAgentSpec(data: unknown): ParseAgentSpecResult {
  const res = AgentSpec.safeParse(data);
  if (res.success) return { ok: true, spec: res.data };
  return {
    ok: false,
    errors: res.error.issues.map((i) => ({ path: i.path.length ? i.path.join(".") : "(root)", message: i.message })),
  };
}

/** Пример спеки из концепта 6.2, переписанный на `approval` по модели eve. */
export const EXAMPLE_AGENT_SPEC: AgentSpecInput = {
  id: "supplier-monitor",
  version: 7,
  owner: { tenant: "acme", createdBy: "user:42" },
  model: { provider: "deepseek", id: "deepseek-chat", reasoning: "high" },
  instructions: "blob://specs/supplier-monitor/7/instructions.md",
  skills: [{ name: "price-analysis", description: "Как сравнивать прайсы", ref: "blob://specs/supplier-monitor/7/skills/price-analysis.md" }],
  tools: [
    { ref: "registry:doc.parse@2" },
    { ref: "registry:web.fetch@1" },
    { ref: "registry:space.search@1" },
    { ref: "registry:space.save_artifact@1" },
    { ref: "mcp:erp", allow: ["items.search", "stock.get", { name: "po.create", approval: "always" }] },
  ],
  subagents: ["patent-search"],
  capabilities: { canCreateWatch: true, canRunAgents: ["patent-search"] },
  limits: { maxSteps: 60, maxTokens: 2_000_000, timeout: "2h" },
};

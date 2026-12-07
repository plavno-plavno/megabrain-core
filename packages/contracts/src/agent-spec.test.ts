import { describe, expect, it } from "vitest";
import {
  EXAMPLE_AGENT_SPEC,
  durationToMs,
  parseAgentSpec,
  specTools,
} from "./agent-spec.js";
import { APPROVAL_COMBINATION_EXAMPLES, APPROVAL_POLICIES, combineApproval } from "./approval.js";

describe("agent-spec: Корректная спека", () => {
  it("EXAMPLE_AGENT_SPEC: парсится с ok:true", () => {
    const res = parseAgentSpec(EXAMPLE_AGENT_SPEC);
    expect(res.ok).toBe(true);
  });

  it("defaults: skills/subagents/capabilities по умолчанию", () => {
    const base = {
      id: "test-agent",
      version: 1,
      owner: { tenant: "acme", createdBy: "user:1" },
      model: { provider: "deepseek", id: "deepseek-chat" },
      instructions: "blob://specs/test/1/instructions.md",
      tools: [],
      limits: { maxSteps: 10, maxTokens: 1000, timeout: "1h" },
    };
    const res = parseAgentSpec(base);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.spec.skills).toEqual([]);
      expect(res.spec.subagents).toEqual([]);
      expect(res.spec.capabilities).toEqual({ canCreateWatch: false, canRunAgents: [] });
    }
  });
});

describe("agent-spec: Спека не проходит схему", () => {
  const validBase = {
    id: "test-agent",
    version: 1,
    owner: { tenant: "acme", createdBy: "user:1" },
    model: { provider: "deepseek", id: "deepseek-chat" },
    instructions: "blob://specs/test/1/instructions.md",
    tools: [],
    subagents: [],
    capabilities: { canCreateWatch: false, canRunAgents: [] },
    limits: { maxSteps: 10, maxTokens: 1000, timeout: "1h" },
  };

  it("missing 'limits': ok:false и error.path === 'limits'", () => {
    const { limits: _limits, ...rest } = validBase;
    const res = parseAgentSpec(rest);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.errors.some((e) => e.path === "limits")).toBe(true);
    }
  });

  it("limits.maxSteps 0: error path 'limits.maxSteps'", () => {
    const res = parseAgentSpec({ ...validBase, limits: { maxSteps: 0, maxTokens: 1000, timeout: "1h" } });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.errors.some((e) => e.path === "limits.maxSteps")).toBe(true);
    }
  });

  it("limits.timeout '2 hours': error path 'limits.timeout'", () => {
    const res = parseAgentSpec({ ...validBase, limits: { maxSteps: 10, maxTokens: 1000, timeout: "2 hours" } });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.errors.some((e) => e.path === "limits.timeout")).toBe(true);
    }
  });

  it("instructions 'https://x' (не blob://): error path 'instructions'", () => {
    const res = parseAgentSpec({ ...validBase, instructions: "https://x" });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.errors.some((e) => e.path === "instructions")).toBe(true);
    }
  });

  it("unknown top-level field 'needsApproval': strict schema отклоняет", () => {
    const res = parseAgentSpec({ ...validBase, needsApproval: true });
    expect(res.ok).toBe(false);
  });
});

describe("agent-spec: Встроенный инструмент с версией", () => {
  it("registry:web.fetch@1 принимается", () => {
    const base = {
      id: "test-agent",
      version: 1,
      owner: { tenant: "acme", createdBy: "user:1" },
      model: { provider: "deepseek", id: "deepseek-chat" },
      instructions: "blob://specs/test/1/instructions.md",
      tools: [{ ref: "registry:web.fetch@1" }],
      limits: { maxSteps: 10, maxTokens: 1000, timeout: "1h" },
    };
    const res = parseAgentSpec(base);
    expect(res.ok).toBe(true);
  });

  it("registry:web.fetch (без версии) отклоняется с path starting 'tools.'", () => {
    const base = {
      id: "test-agent",
      version: 1,
      owner: { tenant: "acme", createdBy: "user:1" },
      model: { provider: "deepseek", id: "deepseek-chat" },
      instructions: "blob://specs/test/1/instructions.md",
      tools: [{ ref: "registry:web.fetch" }],
      limits: { maxSteps: 10, maxTokens: 1000, timeout: "1h" },
    };
    const res = parseAgentSpec(base);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.errors.some((e) => e.path.startsWith("tools."))).toBe(true);
    }
  });

  it("registry:web.fetch@0 отклоняется с path starting 'tools.'", () => {
    const base = {
      id: "test-agent",
      version: 1,
      owner: { tenant: "acme", createdBy: "user:1" },
      model: { provider: "deepseek", id: "deepseek-chat" },
      instructions: "blob://specs/test/1/instructions.md",
      tools: [{ ref: "registry:web.fetch@0" }],
      limits: { maxSteps: 10, maxTokens: 1000, timeout: "1h" },
    };
    const res = parseAgentSpec(base);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.errors.some((e) => e.path.startsWith("tools."))).toBe(true);
    }
  });

  it("specTools(EXAMPLE parsed) содержит web.fetch@1 с approval never", () => {
    const res = parseAgentSpec(EXAMPLE_AGENT_SPEC);
    expect(res.ok).toBe(true);
    if (res.ok) {
      const tools = specTools(res.spec);
      expect(tools).toContainEqual({ key: "web.fetch@1", source: "registry", approval: "never" });
    }
  });
});

describe("agent-spec: Политика задана", () => {
  it("mcp:erp с allow объектами даёт правильные ключи и approval", () => {
    const base = {
      id: "test-agent",
      version: 1,
      owner: { tenant: "acme", createdBy: "user:1" },
      model: { provider: "deepseek", id: "deepseek-chat" },
      instructions: "blob://specs/test/1/instructions.md",
      tools: [
        {
          ref: "mcp:erp",
          allow: [
            { name: "stock.get", approval: "never" },
            { name: "po.create", approval: "always" },
          ],
        },
      ],
      limits: { maxSteps: 10, maxTokens: 1000, timeout: "1h" },
    };
    const res = parseAgentSpec(base);
    expect(res.ok).toBe(true);
    if (res.ok) {
      const tools = specTools(res.spec);
      expect(tools).toContainEqual({ key: "mcp:erp/stock.get", source: "mcp", approval: "never" });
      expect(tools).toContainEqual({ key: "mcp:erp/po.create", source: "mcp", approval: "always" });
    }
  });
});

describe("agent-spec: Политика не задана", () => {
  it("registry tool без approval и mcp allow строкой дают approval never", () => {
    const base = {
      id: "test-agent",
      version: 1,
      owner: { tenant: "acme", createdBy: "user:1" },
      model: { provider: "deepseek", id: "deepseek-chat" },
      instructions: "blob://specs/test/1/instructions.md",
      tools: [
        { ref: "registry:doc.parse@2" },
        { ref: "mcp:erp", allow: ["items.search"] },
      ],
      limits: { maxSteps: 10, maxTokens: 1000, timeout: "1h" },
    };
    const res = parseAgentSpec(base);
    expect(res.ok).toBe(true);
    if (res.ok) {
      const tools = specTools(res.spec);
      expect(tools).toContainEqual({ key: "doc.parse@2", source: "registry", approval: "never" });
      expect(tools).toContainEqual({ key: "mcp:erp/items.search", source: "mcp", approval: "never" });
    }
  });
});

describe("agent-spec: Недопустимое значение", () => {
  it("approval 'sometimes' на registry tool: ok:false, path starts with 'tools.'", () => {
    const base = {
      id: "test-agent",
      version: 1,
      owner: { tenant: "acme", createdBy: "user:1" },
      model: { provider: "deepseek", id: "deepseek-chat" },
      instructions: "blob://specs/test/1/instructions.md",
      tools: [{ ref: "registry:web.fetch@1", approval: "sometimes" }],
      limits: { maxSteps: 10, maxTokens: 1000, timeout: "1h" },
    };
    const res = parseAgentSpec(base);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.errors.some((e) => e.path.startsWith("tools."))).toBe(true);
    }
  });

  it("approval 'sometimes' на mcp allow object: ok:false, path starts with 'tools.'", () => {
    const base = {
      id: "test-agent",
      version: 1,
      owner: { tenant: "acme", createdBy: "user:1" },
      model: { provider: "deepseek", id: "deepseek-chat" },
      instructions: "blob://specs/test/1/instructions.md",
      tools: [{ ref: "mcp:erp", allow: [{ name: "stock.get", approval: "sometimes" }] }],
      limits: { maxSteps: 10, maxTokens: 1000, timeout: "1h" },
    };
    const res = parseAgentSpec(base);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.errors.some((e) => e.path.startsWith("tools."))).toBe(true);
    }
  });
});

describe("agent-spec: Инструмент подключения вне списка allow", () => {
  it("specTools не содержит mcp:erp/po.create если allow только ['stock.get']", () => {
    const base = {
      id: "test-agent",
      version: 1,
      owner: { tenant: "acme", createdBy: "user:1" },
      model: { provider: "deepseek", id: "deepseek-chat" },
      instructions: "blob://specs/test/1/instructions.md",
      tools: [{ ref: "mcp:erp", allow: ["stock.get"] }],
      limits: { maxSteps: 10, maxTokens: 1000, timeout: "1h" },
    };
    const res = parseAgentSpec(base);
    expect(res.ok).toBe(true);
    if (res.ok) {
      const tools = specTools(res.spec);
      expect(tools.some((t) => t.key === "mcp:erp/po.create")).toBe(false);
    }
  });
});

describe("agent-workflow: Сочетание политик спеки и токена", () => {
  it("APPROVAL_COMBINATION_EXAMPLES имеет ровно 25 записей покрывающих все пары", () => {
    expect(APPROVAL_COMBINATION_EXAMPLES.length).toBe(25);
    const pairs = new Set<string>();
    for (const ex of APPROVAL_COMBINATION_EXAMPLES) {
      pairs.add(`${ex.spec}|${ex.token}`);
    }
    expect(pairs.size).toBe(25);
    for (const s of APPROVAL_POLICIES) {
      for (const t of APPROVAL_POLICIES) {
        expect(pairs.has(`${s}|${t}`)).toBe(true);
      }
    }
  });

  it.each(APPROVAL_COMBINATION_EXAMPLES.map((e) => [e.spec, e.token, e.expected]))(
    "спека %s + токен %s → %s",
    (spec, token, expected) => {
      expect(combineApproval(spec, token)).toBe(expected);
    }
  );

  it("agent-workflow: Токен строже спеки — never+always=always", () => {
    expect(combineApproval("never", "always")).toBe("always");
  });

  it("agent-workflow: once и auto — once+auto=always", () => {
    expect(combineApproval("once", "auto")).toBe("always");
  });

  it("agent-workflow: Спека строже токена — once+never=once", () => {
    expect(combineApproval("once", "never")).toBe("once");
  });

  it("explicit: auto+auto=auto", () => {
    expect(combineApproval("auto", "auto")).toBe("auto");
  });
});

describe("agent-spec: durationToMs", () => {
  it("'30s'=30000", () => {
    expect(durationToMs("30s")).toBe(30000);
  });

  it("'15m'=900000", () => {
    expect(durationToMs("15m")).toBe(900000);
  });

  it("'2h'=7200000", () => {
    expect(durationToMs("2h")).toBe(7200000);
  });

  it("'7d'=604800000", () => {
    expect(durationToMs("7d")).toBe(604800000);
  });

  it("'250ms'=250", () => {
    expect(durationToMs("250ms")).toBe(250);
  });

  it("throws on '2 hours'", () => {
    expect(() => durationToMs("2 hours")).toThrow();
  });
});

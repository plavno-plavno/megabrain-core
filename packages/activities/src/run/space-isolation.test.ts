import { describe, expect, it, vi } from "vitest";
import { createRunActivities } from "./activities.js";

describe("collaborative-spaces: Изоляция локальных устройств в prepareRun и turnTools", () => {
  const specWithLocalAndServer = {
    id: "space-helper",
    version: 1,
    owner: { tenant: "acme", createdBy: "user:1" },
    model: { provider: "deepseek", id: "deepseek-chat" },
    instructions: "blob://specs/space-helper.md",
    tools: [
      { ref: "registry:fs.read@1" },
      { ref: "registry:web.fetch@1" },
      { ref: "mcp:erp", allow: ["orders.read"] },
    ],
    limits: { maxSteps: 10, maxTokens: 10000, timeout: "5m" },
    skills: [],
    capabilities: { canRunAgents: [], canCreateWatch: false },
  };

  function makeActivities(claimsSpaceId?: string, opts: { imageAnalyze?: boolean } = {}) {
    const grantToolSpy = vi.fn((key: string) => ({ key, approval: "never" as const, risk: "read" as const }));
    const grant = {
      claims: {
        agent: { id: "space-helper", version: 1 },
        limits: { maxSteps: 10, maxTokens: 10000, timeout: "5m" },
        ...(claimsSpaceId ? { space_id: claimsSpaceId } : {}),
      },
      tool: grantToolSpy,
    };

    const activities = createRunActivities({
      permissions: { get: async () => grant, refresh: async () => grant, upgrade: async () => grant, forget: async () => undefined } as never,
      specs: { get: async () => specWithLocalAndServer } as never,
      blobs: { getText: async () => "Инструкции", putText: async () => undefined } as never,
      presence: {
        get: async () => ({
          deviceId: "dev-1",
          capabilities: ["fs.read", "fs.search"],
          roots: [{ id: "r1", name: "Docs", path: "/tmp/docs" }],
          gatewayId: "gw-1",
          connectionId: "conn-1",
          updatedAt: Date.now(),
        }),
      } as never,
      cortex: {} as never,
      ...(opts.imageAnalyze !== undefined ? { imageAnalyze: opts.imageAnalyze } : {}),
    });
    return { activities, grantToolSpy };
  }

  it("prepareRun исключает fs.* при наличии spaceId или space_id в клеймах", async () => {
    const personalMock = makeActivities();
    const personal = await personalMock.activities.prepareRun({
      runId: "run-1",
      kind: "harness",
      tenant: "acme",
      userId: "user:1",
      agentId: "space-helper",
      version: 1,
    });
    expect(personalMock.grantToolSpy).toHaveBeenCalledWith("fs.read@1");
    expect(personalMock.grantToolSpy).toHaveBeenCalledWith("web.fetch@1");
    expect(personalMock.grantToolSpy).toHaveBeenCalledWith("mcp:erp/orders.read");
    expect(personal.tools.map((t) => t.key)).toEqual(expect.arrayContaining(["web.fetch@1", "mcp:erp/orders.read"]));

    const argMock = makeActivities();
    const withArg = await argMock.activities.prepareRun({
      runId: "run-2",
      kind: "farm",
      tenant: "acme",
      userId: "user:1",
      agentId: "space-helper",
      version: 1,
      spaceId: "spc_01",
    });
    expect(argMock.grantToolSpy).not.toHaveBeenCalledWith("fs.read@1");
    expect(withArg.tools.map((t) => t.key)).not.toContain("fs.read@1");
    expect(withArg.tools.map((t) => t.key)).toEqual(expect.arrayContaining(["web.fetch@1", "mcp:erp/orders.read"]));

    const claimMock = makeActivities("shared:spc_01");
    const withClaim = await claimMock.activities.prepareRun({
      runId: "run-3",
      kind: "farm",
      tenant: "acme",
      userId: "user:1",
      agentId: "space-helper",
      version: 1,
    });
    expect(claimMock.grantToolSpy).not.toHaveBeenCalledWith("fs.read@1");
    expect(withClaim.tools.map((t) => t.key)).not.toContain("fs.read@1");
    expect(withClaim.tools.map((t) => t.key)).toEqual(expect.arrayContaining(["web.fetch@1", "mcp:erp/orders.read"]));
  });

  it("turnTools возвращает пустой массив при наличии spaceId даже с активным deviceId", async () => {
    const { activities: acts } = makeActivities();
    const personalTools = await acts.turnTools({ runId: "r1", kind: "harness", tenant: "acme", userId: "user:1", deviceId: "dev-1" });
    expect(personalTools.map((t) => t.key)).toEqual(["fs.read", "fs.search"]);

    const spaceTools = await acts.turnTools({ runId: "r2", kind: "harness", tenant: "acme", userId: "user:1", deviceId: "dev-1", spaceId: "spc_01" });
    expect(spaceTools).toEqual([]);
  });

  it("включает системный инструмент image.analyze в prepareRun и личный turnTools, сохраняя изоляцию Space", async () => {
    const { activities: acts } = makeActivities(undefined, { imageAnalyze: true });
    const personal = await acts.prepareRun({ runId: "r1", kind: "harness", tenant: "acme", userId: "user:1", agentId: "space-helper", version: 1 });
    expect(personal.tools.map((t) => t.key)).toContain("image.analyze");

    const spaceRun = await acts.prepareRun({
      runId: "r2",
      kind: "farm",
      tenant: "acme",
      userId: "user:1",
      agentId: "space-helper",
      version: 1,
      spaceId: "spc_01",
    });
    expect(spaceRun.tools.map((t) => t.key)).toContain("image.analyze");
    expect(spaceRun.tools.map((t) => t.key)).not.toContain("fs.read@1");

    const personalTurn = await acts.turnTools({ runId: "r1", kind: "harness", tenant: "acme", userId: "user:1" });
    expect(personalTurn.map((t) => t.key)).toEqual(["image.analyze"]);

    const spaceTurn = await acts.turnTools({ runId: "r2", kind: "harness", tenant: "acme", userId: "user:1", deviceId: "dev-1", spaceId: "spc_01" });
    expect(spaceTurn).toEqual([]);
  });
});

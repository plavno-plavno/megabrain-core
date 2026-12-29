import { describe, expect, it } from "vitest";
import { APPROVAL_POLICIES } from "./approval.js";
import {
  AuthorizeRunRequest,
  AvailableAgents,
  CAPABILITY_TOKEN_AUDIENCE,
  CORTEX_EVENTS_TOPIC,
  CORTEX_INTERNAL_PREFIX,
  CapabilityTokenClaims,
  CortexError,
  CortexEvent,
  EXAMPLE_CAPABILITY_CLAIMS_HASH,
  EXAMPLE_CAPABILITY_CLAIMS_LIST,
  EXAMPLE_GRANTED_TOOLS,
  GrantedTool,
  InternalEmbeddingConfig,
  InternalRerankerConfig,
  InternalSpaceInfo,
  InternalSpaceMember,
  InternalUserSpaces,
  UserSpaceSummary,
  JWKS_PATH,
  PAGE_BUILDER_AGENT_ID,
  PAGE_CREATE_TOOL_KEY,
  PAGE_SYSTEM_TOOL_KEYS,
  QuotaExceededDetail,
  ReportUsageRequest,
  ReportUsageResponse,
  SESSION_TOKEN_AUDIENCE,
  SessionTokenClaims,
  SpaceTokenClaims,
  TOKEN_ALG,
  ToolRegistration,
  UserQuotaSnapshot,
  computeWeightedTokenUnits,
  toolsHash,
  UserContacts,
} from "./cortex.js";

const eventBase = {
  id: "e1",
  time: "2026-12-07T10:00:00.000Z",
  tenant: "acme",
  pv: 5,
};

describe("run-authorization: Набор прав перечнем или хэшем", () => {
  it("EXAMPLE_CAPABILITY_CLAIMS_LIST парсится CapabilityTokenClaims", () => {
    const res = CapabilityTokenClaims.safeParse(EXAMPLE_CAPABILITY_CLAIMS_LIST);
    expect(res.success).toBe(true);
  });

  it("EXAMPLE_CAPABILITY_CLAIMS_HASH парсится CapabilityTokenClaims", () => {
    const res = CapabilityTokenClaims.safeParse(EXAMPLE_CAPABILITY_CLAIMS_HASH);
    expect(res.success).toBe(true);
  });

  it("tools_hash в EXAMPLE_CAPABILITY_CLAIMS_HASH равен toolsHash(EXAMPLE_GRANTED_TOOLS)", () => {
    expect(EXAMPLE_CAPABILITY_CLAIMS_HASH.tools_hash).toBe(toolsHash(EXAMPLE_GRANTED_TOOLS));
  });

  it("toolsHash не зависит от порядка инструментов", () => {
    const reversed = [...EXAMPLE_GRANTED_TOOLS].reverse();
    expect(toolsHash(reversed)).toBe(toolsHash(EXAMPLE_GRANTED_TOOLS));
  });

  it("изменение approval одного инструмента меняет toolsHash", () => {
    const modified = EXAMPLE_GRANTED_TOOLS.map((t) =>
      t.key === "web.fetch@1" ? { ...t, approval: "always" as const } : t,
    );
    expect(toolsHash(modified)).not.toBe(toolsHash(EXAMPLE_GRANTED_TOOLS));
  });

  it("изменение risk одного инструмента меняет toolsHash", () => {
    const modified = EXAMPLE_GRANTED_TOOLS.map((t) =>
      t.key === "web.fetch@1" ? { ...t, risk: "write" as const } : t,
    );
    expect(toolsHash(modified)).not.toBe(toolsHash(EXAMPLE_GRANTED_TOOLS));
  });

  it("toolsHash соответствует /^sha256:[0-9a-f]{64}$/", () => {
    expect(toolsHash(EXAMPLE_GRANTED_TOOLS)).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("claims с обоими tools и tools_hash не парсятся", () => {
    const claims = {
      ...EXAMPLE_CAPABILITY_CLAIMS_LIST,
      tools_hash: toolsHash(EXAMPLE_GRANTED_TOOLS),
    };
    const res = CapabilityTokenClaims.safeParse(claims);
    expect(res.success).toBe(false);
  });

  it("claims без tools и tools_hash не парсятся", () => {
    const { tools, ...rest } = EXAMPLE_CAPABILITY_CLAIMS_LIST;
    const res = CapabilityTokenClaims.safeParse(rest);
    expect(res.success).toBe(false);
  });
});

describe("run-authorization: Содержимое токена полномочий", () => {
  it.each(EXAMPLE_GRANTED_TOOLS)(
    "инструмент '%s' имеет валидный approval и risk",
    (tool) => {
      expect(APPROVAL_POLICIES).toContain(tool.approval);
      expect(["read", "write", "external", "irreversible"]).toContain(tool.risk);
    },
  );

  it("GrantedTool с risk 'unknown' не парсится", () => {
    const res = GrantedTool.safeParse({ key: "x", approval: "never", risk: "unknown" });
    expect(res.success).toBe(false);
  });

  it("CapabilityTokenClaims с aud 'megabrain-session' не парсится", () => {
    const claims = { ...EXAMPLE_CAPABILITY_CLAIMS_LIST, aud: SESSION_TOKEN_AUDIENCE };
    const res = CapabilityTokenClaims.safeParse(claims);
    expect(res.success).toBe(false);
  });
});

describe("client-gateway: Аутентификация соединения", () => {
  const validSession = {
    iss: "megabrain-cortex",
    iat: 1,
    exp: 2,
    jti: "j",
    aud: SESSION_TOKEN_AUDIENCE,
    sub: "user:42",
    tenant: "acme",
    roles: ["employee"],
    pv: 3,
    sid: "s1",
  };

  it("SessionTokenClaims парсит валидный объект без device_id", () => {
    const res = SessionTokenClaims.safeParse(validSession);
    expect(res.success).toBe(true);
  });

  it("SessionTokenClaims парсит валидный объект с device_id", () => {
    const res = SessionTokenClaims.safeParse({ ...validSession, device_id: "dev-1" });
    expect(res.success).toBe(true);
  });

  it("SessionTokenClaims с aud CAPABILITY_TOKEN_AUDIENCE не парсится", () => {
    const res = SessionTokenClaims.safeParse({ ...validSession, aud: CAPABILITY_TOKEN_AUDIENCE });
    expect(res.success).toBe(false);
  });

  it("SessionTokenClaims без tenant не парсится", () => {
    const { tenant, ...rest } = validSession;
    const res = SessionTokenClaims.safeParse(rest);
    expect(res.success).toBe(false);
  });
});

describe("run-authorization: Реакция на события отзыва", () => {
  it("CortexEvent парсит user.disabled", () => {
    const res = CortexEvent.safeParse({ type: "user.disabled", ...eventBase, userId: "user:42" });
    expect(res.success).toBe(true);
  });

  it("CortexEvent парсит user.roles_changed", () => {
    const res = CortexEvent.safeParse({ type: "user.roles_changed", ...eventBase, userId: "user:42" });
    expect(res.success).toBe(true);
  });

  it("CortexEvent парсит agent.stopped", () => {
    const res = CortexEvent.safeParse({ type: "agent.stopped", ...eventBase, agentId: "supplier-monitor" });
    expect(res.success).toBe(true);
  });

  it("CortexEvent парсит device.revoked", () => {
    const res = CortexEvent.safeParse({
      type: "device.revoked",
      ...eventBase,
      userId: "user:42",
      deviceId: "dev-1",
      revokedAt: "2026-12-07T10:00:00.000Z",
    });
    expect(res.success).toBe(true);
  });

  it("CortexEvent парсит connection.closed с connectionId 'mcp:erp'", () => {
    const res = CortexEvent.safeParse({ type: "connection.closed", ...eventBase, connectionId: "mcp:erp" });
    expect(res.success).toBe(true);
  });

  it("CortexEvent не парсит connection.closed с connectionId 'erp'", () => {
    const res = CortexEvent.safeParse({ type: "connection.closed", ...eventBase, connectionId: "erp" });
    expect(res.success).toBe(false);
  });

  it("CortexEvent не парсит device.revoked без revokedAt", () => {
    const res = CortexEvent.safeParse({
      type: "device.revoked",
      ...eventBase,
      userId: "user:42",
      deviceId: "dev-1",
    });
    expect(res.success).toBe(false);
  });

  it("CortexEvent: события обратного включения разбираются", () => {
    expect(CortexEvent.safeParse({ type: "user.enabled", ...eventBase, userId: "user:42" }).success).toBe(true);
    expect(CortexEvent.safeParse({ type: "agent.resumed", ...eventBase, agentId: "supplier-monitor" }).success).toBe(true);
    expect(CortexEvent.safeParse({ type: "connection.opened", ...eventBase, connectionId: "mcp:erp" }).success).toBe(true);
  });

  it("CortexEvent не парсит неизвестный тип 'user.deleted'", () => {
    const res = CortexEvent.safeParse({ type: "user.deleted", ...eventBase, userId: "user:42" });
    expect(res.success).toBe(false);
  });
});

describe("notifications: Выбор внешнего канала", () => {
  it("UserContacts принимает email, phone и preferredChannel 'whatsapp'", () => {
    const res = UserContacts.safeParse({
      email: "user@example.com",
      phone: "+375291234567",
      preferredChannel: "whatsapp",
    });
    expect(res.success).toBe(true);
  });

  it("UserContacts принимает email с null phone и null preferredChannel", () => {
    const res = UserContacts.safeParse({
      email: "user@example.com",
      phone: null,
      preferredChannel: null,
    });
    expect(res.success).toBe(true);
  });

  it("UserContacts отклоняет phone '80291234567' (не E.164)", () => {
    const res = UserContacts.safeParse({
      email: "user@example.com",
      phone: "80291234567",
      preferredChannel: "email",
    });
    expect(res.success).toBe(false);
  });

  it("UserContacts отклоняет preferredChannel 'sms'", () => {
    const res = UserContacts.safeParse({
      email: "user@example.com",
      phone: null,
      preferredChannel: "sms",
    });
    expect(res.success).toBe(false);
  });
});

describe("cortex: Общие константы", () => {
  it("CORTEX_EVENTS_TOPIC === 'mb.cortex.events'", () => {
    expect(CORTEX_EVENTS_TOPIC).toBe("mb.cortex.events");
  });

  it("CORTEX_INTERNAL_PREFIX === '/internal/v1'", () => {
    expect(CORTEX_INTERNAL_PREFIX).toBe("/internal/v1");
  });

  it("TOKEN_ALG === 'ES256'", () => {
    expect(TOKEN_ALG).toBe("ES256");
  });

  it("JWKS_PATH === '/.well-known/jwks.json'", () => {
    expect(JWKS_PATH).toBe("/.well-known/jwks.json");
  });
});

describe("collaborative-spaces: Схемы Space токенов, API и событий", () => {
  it("CapabilityTokenClaims и SpaceTokenClaims принимают space_id и space_role", () => {
    expect(
      CapabilityTokenClaims.safeParse({
        ...EXAMPLE_CAPABILITY_CLAIMS_LIST,
        space_id: "shared:spc_01",
        space_role: "editor",
      }).success,
    ).toBe(true);

    expect(
      SpaceTokenClaims.safeParse({
        iss: "megabrain-cortex",
        iat: 100,
        exp: 400,
        jti: "jti-sp-1",
        aud: CAPABILITY_TOKEN_AUDIENCE,
        sub: "user:42",
        tenant: "acme",
        space_id: "shared:spc_01",
        space_role: "viewer",
        pv: 7,
      }).success,
    ).toBe(true);

    expect(
      AuthorizeRunRequest.safeParse({
        runId: "run-sp-1",
        userId: "user:42",
        agentId: "sales-report",
        version: 1,
        spaceId: "spc_01",
        threadId: "thr_01",
      }).success,
    ).toBe(true);
  });

  it("внутренние схемы /internal/v1/spaces/* и /users/:id/spaces валидируют ответы Cortex", () => {
    expect(
      InternalSpaceInfo.safeParse({
        id: "spc_01",
        tenant: "acme",
        title: "Финансы",
        status: "active",
        quotaBytes: 1024 * 1024,
        agents: ["sales-report"],
        connections: [{ id: "erp", allowedTools: ["orders.read"] }],
      }).success,
    ).toBe(true);

    expect(
      InternalSpaceMember.safeParse({
        spaceId: "spc_01",
        userId: "user:42",
        role: "editor",
        spaceToken: "eyJ.abc.sig",
      }).success,
    ).toBe(true);

    expect(
      InternalUserSpaces.safeParse({
        spaces: [
          { id: "spc_01", title: "Финансы", role: "owner", status: "active" },
          { id: "spc_02", title: "Продажи", role: "editor", status: "active", slug: "sales", description: "План продаж" },
          { id: "spc_03", title: "Архив", role: "viewer", status: "archived", slug: "archive", description: "" },
        ],
      }).success,
    ).toBe(true);

    expect(UserSpaceSummary.safeParse({ id: "spc_bad", title: "X", role: "owner", status: "active", slug: "" }).success).toBe(false);
  });

  it("CortexEvent парсит все 4 события space.*", () => {
    for (const ev of [
      { type: "space.member_removed", ...eventBase, spaceId: "spc_01", userId: "user:7" },
      { type: "space.member_role_changed", ...eventBase, spaceId: "spc_01", userId: "user:7", role: "viewer" },
      { type: "space.roster_changed", ...eventBase, spaceId: "spc_01" },
      { type: "space.archived", ...eventBase, spaceId: "spc_01" },
    ]) {
      expect(CortexEvent.safeParse(ev).success, ev.type).toBe(true);
    }
  });
});

describe("page-generation: контракты cortex для page-builder и sandbox", () => {
  it("ToolRegistration принимает очередь sandbox и флаг systemOnly", () => {
    const res = ToolRegistration.safeParse({
      release: "core-0.2.0",
      tools: [
        { name: "page.create", version: 1, queue: "system", description: "Создать HTML-страницу" },
        { name: "page.build", version: 1, queue: "sandbox", systemOnly: true },
        { name: "page.review", version: 1, queue: "llm", systemOnly: true },
      ],
    });
    expect(res.success).toBe(true);
    expect(PAGE_BUILDER_AGENT_ID).toBe("page-builder");
    expect(PAGE_CREATE_TOOL_KEY).toBe("page.create@1");
    expect(PAGE_SYSTEM_TOOL_KEYS).toHaveLength(7);
  });

  it("AuthorizeRunRequest валидирует clientFacing и dataSources (запрещая .derived/ и ..)", () => {
    expect(
      AuthorizeRunRequest.safeParse({
        runId: "run-p-1",
        userId: "user:42",
        agentId: "page-builder",
        version: 1,
        parentRunId: "harness/acme/user:42",
        clientFacing: true,
        dataSources: ["inbox/q4.csv", "docs/brief.md", "artifacts/sales/r1/out.html"],
      }).success,
    ).toBe(true);

    expect(
      AuthorizeRunRequest.safeParse({
        runId: "run-p-2",
        userId: "user:42",
        agentId: "page-builder",
        version: 1,
        dataSources: [".derived/cache.json"],
      }).success,
    ).toBe(false);

    expect(
      AuthorizeRunRequest.safeParse({
        runId: "run-p-3",
        userId: "user:42",
        agentId: "page-builder",
        version: 1,
        dataSources: ["docs/../secret.txt"],
      }).success,
    ).toBe(false);
  });

  it("CapabilityTokenClaims и AvailableAgents поддерживают can_run_agents, space_access, origin и kind", () => {
    expect(
      CapabilityTokenClaims.safeParse({
        ...EXAMPLE_CAPABILITY_CLAIMS_LIST,
        can_run_agents: ["page-builder"],
        space_access: { read: ["docs/q4.csv"], writePrefix: "artifacts/page-builder/run-1/" },
      }).success,
    ).toBe(true);

    expect(
      AvailableAgents.safeParse({
        agents: [
          {
            id: "page-builder",
            title: "Конструктор страниц",
            description: "Системный агент",
            version: 1,
            origin: "platform",
            kind: "system",
          },
        ],
      }).success,
    ).toBe(true);
  });
});

describe("token-quotas: контракты квот, взвешенных единиц и usage-отчётности", () => {
  it("Совместимость существующего токена без поля quota и валидация токена с claim quota", () => {
    expect(CapabilityTokenClaims.safeParse(EXAMPLE_CAPABILITY_CLAIMS_LIST).success).toBe(true);
    expect(
      CapabilityTokenClaims.safeParse({
        ...EXAMPLE_CAPABILITY_CLAIMS_LIST,
        quota: {
          remainingUnits: 500_000,
          limitingScope: "department",
          limitingWindow: "weekly",
          resetsAt: "2026-12-14T00:00:00.000Z",
          departmentName: "Отдел продаж",
          weights: { input: 0.25, cachedInput: 0.05, output: 1, modelMultiplier: 2 },
        },
      }).success,
    ).toBe(true);
  });

  it("валидирует CortexError quota_exceeded, ReportUsageRequest/Response и UserQuotaSnapshot", () => {
    const detail = {
      scope: "department" as const,
      window: "weekly" as const,
      limit: 40_000_000,
      used: 40_005_120,
      remaining: 0 as const,
      resetsAt: "2026-12-14T00:00:00.000Z",
      departmentName: "Отдел продаж",
    };
    expect(QuotaExceededDetail.safeParse(detail).success).toBe(true);
    expect(QuotaExceededDetail.safeParse({ ...detail, remaining: 1 }).success).toBe(false);
    expect(CortexError.safeParse({ code: "quota_exceeded", message: "Исчерпан бюджет отдела", quota: detail }).success).toBe(true);

    expect(
      ReportUsageRequest.safeParse({
        stepId: "turn-1:0",
        model: { provider: "deepseek", id: "deepseek-flash" },
        inputTokens: 200_000,
        cachedInputTokens: 150_000,
        outputTokens: 1_000,
      }).success,
    ).toBe(true);
    expect(
      ReportUsageResponse.safeParse({
        unitsCharged: 21_000,
        exhausted: true,
        exceeded: detail,
      }).success,
    ).toBe(true);

    const win = {
      window: "session" as const,
      limit: 2_000_000,
      bonus: 0,
      effectiveLimit: 2_000_000,
      used: 500_000,
      remaining: 1_500_000,
      percent: 25,
      windowStart: "2026-12-12T18:00:00.000Z",
      resetsAt: "2026-12-12T23:00:00.000Z",
      exhausted: false,
    };
    expect(
      UserQuotaSnapshot.safeParse({
        sessionWindowHours: 5,
        timezone: "Europe/Moscow",
        session: win,
        weekly: { ...win, window: "weekly" },
        department: {
          departmentId: 7,
          departmentName: "Отдел продаж",
          session: { ...win, limit: null, effectiveLimit: null, remaining: null, percent: null, windowStart: null, resetsAt: null },
          weekly: { ...win, window: "weekly" },
        },
        tenant: null,
        blocked: false,
        blockedBy: null,
      }).success,
    ).toBe(true);
  });

  it("computeWeightedTokenUnits корректно взвешивает input, cachedInput, output и modelMultiplier", () => {
    const weights = { input: 0.25, cachedInput: 0.05, output: 1.0, modelMultiplier: 1.0 };
    expect(computeWeightedTokenUnits({ inputTokens: 200_000, cachedInputTokens: 150_000, outputTokens: 1_000 }, weights)).toBe(21_000);
    expect(computeWeightedTokenUnits({ inputTokens: 40_000, cachedInputTokens: 0, outputTokens: 0 }, { ...weights, modelMultiplier: 3.0 })).toBe(30_000);
    expect(computeWeightedTokenUnits({ inputTokens: 100, cachedInputTokens: 500, outputTokens: 0 }, weights)).toBe(25);
    expect(computeWeightedTokenUnits({ inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }, weights)).toBe(0);
  });

  it("фиксирует канонические границы InternalRerankerConfig.topN, InternalEmbeddingConfig.batchSize и QuotaExceededDetail.remaining", () => {
    // InternalRerankerConfig.topN: min(1), max(50), default(25)
    expect(InternalRerankerConfig.parse({ enabled: true }).topN).toBe(25);
    expect(InternalRerankerConfig.safeParse({ enabled: true, topN: 1 }).success).toBe(true);
    expect(InternalRerankerConfig.safeParse({ enabled: true, topN: 50 }).success).toBe(true);
    expect(InternalRerankerConfig.safeParse({ enabled: true, topN: 0 }).success).toBe(false);
    expect(InternalRerankerConfig.safeParse({ enabled: true, topN: 51 }).success).toBe(false);

    // InternalEmbeddingConfig.batchSize: min(1), max(512), default(64)
    expect(InternalEmbeddingConfig.parse({ enabled: true, generation: 1 }).batchSize).toBe(64);
    expect(InternalEmbeddingConfig.safeParse({ enabled: true, generation: 1, batchSize: 1 }).success).toBe(true);
    expect(InternalEmbeddingConfig.safeParse({ enabled: true, generation: 1, batchSize: 512 }).success).toBe(true);
    expect(InternalEmbeddingConfig.safeParse({ enabled: true, generation: 1, batchSize: 0 }).success).toBe(false);
    expect(InternalEmbeddingConfig.safeParse({ enabled: true, generation: 1, batchSize: 513 }).success).toBe(false);

    // QuotaExceededDetail.remaining: strictly 0
    const baseDetail = {
      scope: "user" as const,
      window: "session" as const,
      limit: 1000,
      used: 1000,
      remaining: 0 as const,
      resetsAt: "2026-12-17T12:00:00.000Z",
    };
    expect(QuotaExceededDetail.safeParse(baseDetail).success).toBe(true);
    expect(QuotaExceededDetail.safeParse({ ...baseDetail, remaining: 1 }).success).toBe(false);
    expect(QuotaExceededDetail.safeParse({ ...baseDetail, remaining: -1 }).success).toBe(false);
  });
});

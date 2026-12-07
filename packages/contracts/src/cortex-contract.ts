/**
 * Контрактные тесты cortex со стороны runtime (задача 3.4; design, решение 14).
 *
 * Набор не зависит от тестового фреймворка: каждый случай — функция, бросающая исключение при нарушении.
 * Заглушка cortex (Vitest в megabrain-core) и настоящий cortex (Jest в megabrain-cortex) прогоняют
 * одни и те же случаи против своего HTTP-адреса и общих фикстур.
 */
import { createRemoteJWKSet, jwtVerify } from "jose";
import { AgentSpec } from "./agent-spec.js";
import {
  AgentInfo,
  AgentVersionResponse,
  AvailableAgents,
  CAPABILITY_TOKEN_AUDIENCE,
  CapabilityTokenClaims,
  CORTEX_INTERNAL_PREFIX,
  ConnectionInfo,
  CortexError,
  JWKS_PATH,
  PermissionsResponse,
  TOKEN_ALG,
  TokenResponse,
  toolsHash,
  UserContacts,
  type CortexErrorCode,
} from "./cortex.js";

/** Общие фикстуры контракта: их должны содержать и заглушка, и тестовая установка cortex. */
export const CORTEX_CONTRACT_FIXTURES = {
  tenant: "acme",
  /** Активный пользователь с правом запуска `supplier-monitor`. */
  activeUser: "user:42",
  /** Отключённый пользователь. */
  disabledUser: "user:13",
  /** Агент с опубликованными версиями 7 и 8; текущая — 8. */
  agent: "supplier-monitor",
  oldVersion: 7,
  currentVersion: 8,
  /** Остановленный агент с опубликованной версией 1. */
  stoppedAgent: "stopped-agent",
  /** Открытое MCP-подключение с авторизацией сервисной учёткой. */
  connection: "mcp:erp",
} as const;

export interface CortexContractContext {
  /** Адрес cortex без завершающего слэша. */
  readonly baseUrl: string;
  /** Токен технической учётки runtime. */
  readonly technicalToken: string;
  readonly fetch?: typeof fetch;
}

export interface CortexContractCase {
  readonly name: string;
  readonly run: (ctx: CortexContractContext) => Promise<void>;
}

class ContractViolation extends Error {}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new ContractViolation(message);
}

async function call(
  ctx: CortexContractContext,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<{ status: number; json: unknown }> {
  const f = ctx.fetch ?? fetch;
  const res = await f(`${ctx.baseUrl}${CORTEX_INTERNAL_PREFIX}${path}`, {
    method,
    headers: { authorization: `Bearer ${ctx.technicalToken}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text ? (JSON.parse(text) as unknown) : null };
}

function expectError(r: { status: number; json: unknown }, status: number, code: CortexErrorCode): void {
  check(r.status === status, `expected HTTP ${status}, got ${r.status}: ${JSON.stringify(r.json)}`);
  const err = CortexError.safeParse(r.json);
  check(err.success, `error body does not match CortexError: ${JSON.stringify(r.json)}`);
  check(err.data.code === code, `expected error code ${code}, got ${err.data.code}`);
}

async function verifyCapability(ctx: CortexContractContext, token: string): Promise<CapabilityTokenClaims> {
  const jwks = createRemoteJWKSet(new URL(`${ctx.baseUrl}${JWKS_PATH}`));
  const { payload, protectedHeader } = await jwtVerify(token, jwks, {
    audience: CAPABILITY_TOKEN_AUDIENCE,
    algorithms: [TOKEN_ALG],
  });
  check(typeof protectedHeader.kid === "string", "token header has no kid");
  const claims = CapabilityTokenClaims.safeParse(payload);
  check(claims.success, `capability token claims do not match the contract: ${claims.success ? "" : claims.error.message}`);
  return claims.data;
}

async function authorize(ctx: CortexContractContext, runId: string, userId: string, version: number): Promise<{ status: number; json: unknown }> {
  return call(ctx, "POST", "/runs", { runId, userId, agentId: CORTEX_CONTRACT_FIXTURES.agent, version });
}

const F = CORTEX_CONTRACT_FIXTURES;
const uniqueRun = (label: string): string => `contract-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

export const CORTEX_CONTRACT_CASES: readonly CortexContractCase[] = [
  {
    name: "ключи подписи опубликованы в JWKS",
    async run(ctx) {
      const res = await (ctx.fetch ?? fetch)(`${ctx.baseUrl}${JWKS_PATH}`);
      check(res.status === 200, `JWKS returned HTTP ${res.status}`);
      const jwks = (await res.json()) as { keys?: { kid?: string; alg?: string; d?: string }[] };
      check(Array.isArray(jwks.keys) && jwks.keys.length > 0, "JWKS has no keys");
      for (const k of jwks.keys) {
        check(typeof k.kid === "string", "JWKS key without kid");
        check(k.alg === undefined || k.alg === TOKEN_ALG, `unexpected alg ${k.alg}`);
        check(k.d === undefined, "JWKS exposes a private key");
      }
    },
  },
  {
    name: "запрос без технической учётки отклоняется",
    async run(ctx) {
      const r = await call({ ...ctx, technicalToken: "invalid" }, "GET", `/agents/${F.agent}`);
      expectError(r, 401, "unauthorized");
    },
  },
  {
    name: "агент: статус и текущая версия",
    async run(ctx) {
      const r = await call(ctx, "GET", `/agents/${F.agent}`);
      check(r.status === 200, `HTTP ${r.status}`);
      const info = AgentInfo.parse(r.json);
      check(info.status === "active" && info.currentVersion === F.currentVersion, `unexpected ${JSON.stringify(info)}`);
    },
  },
  {
    name: "спека по версии проходит схему AgentSpec",
    async run(ctx) {
      const r = await call(ctx, "GET", `/agents/${F.agent}/versions/${F.oldVersion}`);
      check(r.status === 200, `HTTP ${r.status}`);
      const v = AgentVersionResponse.parse(r.json);
      check(AgentSpec.safeParse(v.spec).success, "spec does not pass AgentSpec");
      check(v.spec.version === F.oldVersion && v.spec.id === F.agent, "spec id or version mismatch");
    },
  },
  {
    name: "несуществующая версия — version_not_found",
    async run(ctx) {
      expectError(await call(ctx, "GET", `/agents/${F.agent}/versions/9999`), 404, "version_not_found");
    },
  },
  {
    name: "список доступных агентов пользователя",
    async run(ctx) {
      const r = await call(ctx, "GET", `/users/${encodeURIComponent(F.activeUser)}/agents`);
      check(r.status === 200, `HTTP ${r.status}`);
      const list = AvailableAgents.parse(r.json);
      check(list.agents.some((a) => a.id === F.agent), "available agents do not include the fixture agent");
      check(!list.agents.some((a) => a.id === F.stoppedAgent), "stopped agent is listed as available");
    },
  },
  {
    name: "токен полномочий при старте запуска проверяется по JWKS",
    async run(ctx) {
      const runId = uniqueRun("start");
      const r = await authorize(ctx, runId, F.activeUser, F.oldVersion);
      check(r.status === 200, `HTTP ${r.status}: ${JSON.stringify(r.json)}`);
      const { token } = TokenResponse.parse(r.json);
      const claims = await verifyCapability(ctx, token);
      check(claims.run_id === runId && claims.sub === F.activeUser && claims.tenant === F.tenant, "claims mismatch");
      check(claims.agent.id === F.agent && claims.agent.version === F.oldVersion, "agent mismatch");
    },
  },
  {
    name: "отключённому пользователю токен не выдаётся",
    async run(ctx) {
      expectError(await authorize(ctx, uniqueRun("disabled"), F.disabledUser, F.oldVersion), 403, "user_disabled");
    },
  },
  {
    name: "остановленному агенту токен не выдаётся",
    async run(ctx) {
      const r = await call(ctx, "POST", "/runs", { runId: uniqueRun("stopped"), userId: F.activeUser, agentId: F.stoppedAgent, version: 1 });
      expectError(r, 403, "agent_stopped");
    },
  },
  {
    name: "продление сохраняет версию агента",
    async run(ctx) {
      const runId = uniqueRun("renew");
      const first = TokenResponse.parse((await authorize(ctx, runId, F.activeUser, F.oldVersion)).json);
      const r = await call(ctx, "POST", `/runs/${runId}/renew`, { token: first.token });
      check(r.status === 200, `HTTP ${r.status}`);
      const claims = await verifyCapability(ctx, TokenResponse.parse(r.json).token);
      check(claims.agent.version === F.oldVersion, "renewal changed the agent version");
    },
  },
  {
    name: "полномочия для новой версии идущего запуска",
    async run(ctx) {
      const runId = uniqueRun("upgrade");
      const first = TokenResponse.parse((await authorize(ctx, runId, F.activeUser, F.oldVersion)).json);
      const r = await call(ctx, "POST", `/runs/${runId}/upgrade`, { token: first.token, version: F.currentVersion });
      check(r.status === 200, `HTTP ${r.status}`);
      const claims = await verifyCapability(ctx, TokenResponse.parse(r.json).token);
      check(claims.agent.version === F.currentVersion, "upgrade did not move to the new version");
      const bad = await call(ctx, "POST", `/runs/${runId}/upgrade`, { token: first.token, version: 9999 });
      check(bad.status >= 400, "upgrade to a missing version succeeded");
    },
  },
  {
    name: "набор прав хэшем совпадает с полным набором",
    async run(ctx) {
      const runId = uniqueRun("hash");
      const { token } = TokenResponse.parse((await authorize(ctx, runId, F.activeUser, F.currentVersion)).json);
      const claims = await verifyCapability(ctx, token);
      const tools = claims.tools;
      if (tools !== undefined) {
        // Набор меньше порога: перечень в токене; хэш по нему считается той же функцией.
        check(typeof toolsHash(tools) === "string", "toolsHash failed on token tools");
        return;
      }
      const r = await call(ctx, "GET", `/runs/${runId}/permissions?hash=${encodeURIComponent(claims.tools_hash ?? "")}`);
      check(r.status === 200, `HTTP ${r.status}`);
      const p = PermissionsResponse.parse(r.json);
      check(p.hash === claims.tools_hash && toolsHash(p.tools) === claims.tools_hash, "permissions do not match the token hash");
    },
  },
  {
    name: "контакты пользователя для уведомлений",
    async run(ctx) {
      const r = await call(ctx, "GET", `/users/${encodeURIComponent(F.activeUser)}/contacts`);
      check(r.status === 200, `HTTP ${r.status}`);
      UserContacts.parse(r.json);
    },
  },
  {
    name: "запись MCP-подключения без значения секрета",
    async run(ctx) {
      const r = await call(ctx, "GET", `/connections/${encodeURIComponent(F.connection)}`);
      check(r.status === 200, `HTTP ${r.status}`);
      const c = ConnectionInfo.parse(r.json);
      check(c.id === F.connection, "connection id mismatch");
      check(!JSON.stringify(r.json).toLowerCase().includes("secretvalue"), "connection record must not carry a secret value");
      expectError(await call(ctx, "GET", `/connections/${encodeURIComponent("mcp:missing")}`), 404, "not_found");
    },
  },
];

import { randomUUID } from "node:crypto";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { decodeJwt } from "jose";
import { HARNESS_AGENT_ID, type AgentSpec } from "@megabrain/contracts";
import {
  AuthorizeRunRequest,
  CAPABILITY_TOKEN_AUDIENCE,
  CORTEX_INTERNAL_PREFIX,
  CortexEvent,
  JWKS_PATH,
  PAGE_BUILDER_AGENT_ID,
  PAGE_CREATE_TOOL_KEY,
  RenewRunRequest,
  ReportUsageRequest,
  SESSION_TOKEN_AUDIENCE,
  toolsHash,
  UpgradeRunRequest,
  type CortexErrorCode,
  type GrantedTool,
  type QuotaExceededDetail,
} from "@megabrain/contracts/cortex";
import { z } from "zod";
import type { StubConfig } from "./config.js";
import type { EventPublisher } from "./events.js";
import { signToken, type SigningKey } from "./keys.js";
import { grantedTools, narrowToParent, withPlatformAutoAttach } from "./permissions.js";
import { StubQuotaLedger } from "./quotas.js";

interface RunRecord {
  readonly runId: string;
  readonly userId: string;
  readonly agentId: string;
  version: number;
  readonly parentRunId?: string;
  readonly spaceId?: string;
  readonly clientFacing: boolean;
  readonly dataSources?: readonly string[];
  /** Permission set of the last issued token — returned by `GET /permissions`. */
  tools: GrantedTool[];
}

export interface StubDeps {
  readonly config: StubConfig;
  readonly key: SigningKey;
  readonly events: EventPublisher;
  /** Clock in seconds; overridable in tests. */
  readonly now?: () => number;
}

export interface StubState {
  /** Client policy version: increments on every permission change. */
  pv: number;
  readonly runs: Map<string, RunRecord>;
}

function fail(reply: FastifyReply, status: number, code: CortexErrorCode, message: string, quota?: QuotaExceededDetail): FastifyReply {
  return reply.code(status).send({ code, message, ...(quota ? { quota } : {}) });
}

/** HTTP server for the cortex stub: JWKS, internal API for runtime, and `/stub/*` utility endpoints for tests. */
export function buildStubServer(deps: StubDeps): { app: FastifyInstance; state: StubState } {
  const { config, key, events } = deps;
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const state: StubState = { pv: 1, runs: new Map() };
  const quotas = new StubQuotaLedger(config, now);
  const app = Fastify({ logger: false });

  const technical = async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const header = req.headers.authorization ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    if (!config.technicalTokens.includes(token)) {
      await fail(reply, 401, "unauthorized", "technical account token required");
    }
  };

  const filterSpaceTools = (spaceId: string | undefined, tools: GrantedTool[]): GrantedTool[] => {
    if (!spaceId) return tools;
    const sp = config.spaces[spaceId];
    if (!sp) return [];
    const byConn = new Map(sp.connections.map((c) => [c.id, c.allowedTools]));
    return tools.filter((t) => {
      if (t.key.startsWith("fs.")) return false;
      const mcp = /^mcp:([^/]+)\/(.+)$/.exec(t.key);
      if (!mcp) return true;
      const [, connId, toolName] = mcp;
      if (!connId || !toolName) return false;
      const matched = byConn.has(`mcp:${connId}`) ? `mcp:${connId}` : byConn.has(connId) ? connId : undefined;
      if (!matched) return false;
      const allow = byConn.get(matched);
      return !allow || allow.includes(toolName) || allow.includes(t.key);
    });
  };

  const issueCapability = async (run: RunRecord): Promise<{ token: string; expiresAt: string }> => {
    const agent = config.agents[run.agentId];
    const spec = agent?.versions[String(run.version)] as AgentSpec | undefined;
    if (!spec) throw new Error(`no spec ${run.agentId}@${run.version}`);
    const isSystem = agent?.kind === "system";
    const pageBuilder = config.agents[PAGE_BUILDER_AGENT_ID];
    const pageBuilderActive = pageBuilder?.status === "active" && pageBuilder.currentVersion !== null;
    const parent = run.parentRunId ? state.runs.get(run.parentRunId)?.tools : undefined;
    const base = filterSpaceTools(
      run.spaceId,
      narrowToParent(grantedTools(config, run.userId, spec), parent, {
        agentId: run.agentId,
        isSystem,
        systemOnlyTools: config.systemOnlyTools,
      }),
    );
    const user = config.users[run.userId];
    const { tools, canRunAgents } = withPlatformAutoAttach(base, {
      clientFacing: run.clientFacing,
      isSystem,
      pageBuilderActive,
      deniedTools: user?.deniedTools ?? [],
      toolRisk: config.toolRisk,
    });
    run.tools = tools;
    const memberRole = run.spaceId ? config.spaces[run.spaceId]?.members[run.userId] : undefined;
    const spaceRole = run.spaceId ? (isSystem ? "agent" : memberRole) : undefined;
    const iat = now();
    const exp = iat + config.capabilityTtlSec;
    const inline = tools.length <= config.toolsHashThreshold;
    const hasExternalTools = tools.some((t) => t.risk === "external");
    const quotaCheck = quotas.check(run.userId, spec.model);
    const token = await signToken(key, {
      iss: config.issuer,
      aud: CAPABILITY_TOKEN_AUDIENCE,
      sub: run.userId,
      iat,
      exp,
      jti: randomUUID(),
      tenant: config.tenant,
      run_id: run.runId,
      agent: { id: run.agentId, version: run.version },
      ...(inline ? { tools } : { tools_hash: toolsHash(tools) }),
      has_external_tools: hasExternalTools,
      context_policy: config.contextPolicy,
      limits: spec.limits,
      pv: state.pv,
      ...(run.spaceId && spaceRole ? { space_id: `shared:${run.spaceId}`, space_role: spaceRole } : {}),
      ...(canRunAgents?.length ? { can_run_agents: canRunAgents } : {}),
      ...(isSystem && run.agentId === PAGE_BUILDER_AGENT_ID
        ? { space_access: { read: [...(run.dataSources ?? [])], writePrefix: `artifacts/${PAGE_BUILDER_AGENT_ID}/${run.runId}/` } }
        : {}),
      ...(quotaCheck.budget ? { quota: quotaCheck.budget } : {}),
      ...(user?.deptAncestors?.length ? { dept_ancestors: user.deptAncestors } : {}),
    });
    return { token, expiresAt: new Date(exp * 1000).toISOString() };
  };

  /** Reason why user U is no longer authorized to run agent A, or `undefined`. */
  const refusal = (
    userId: string,
    agentId: string,
    spaceId?: string,
    opts?: { parentRunId?: string; clientFacing?: boolean },
  ): { status: number; code: CortexErrorCode } | undefined => {
    const user = config.users[userId];
    if (!user) return { status: 404, code: "not_found" };
    if (user.status !== "active") return { status: 403, code: "user_disabled" };
    const agent = config.agents[agentId];
    if (!agent) return { status: 404, code: "not_found" };
    if (agent.status !== "active") return { status: 403, code: "agent_stopped" };
    const isSystem = agent.kind === "system";
    if (isSystem && agentId === PAGE_BUILDER_AGENT_ID) {
      if (opts?.parentRunId) {
        const parent = state.runs.get(opts.parentRunId);
        if (!parent || parent.userId !== userId) return { status: 404, code: "not_found" };
        if (parent.agentId === PAGE_BUILDER_AGENT_ID || config.agents[parent.agentId]?.kind === "system") {
          return { status: 403, code: "forbidden" };
        }
        if (!parent.tools.some((t) => t.key === PAGE_CREATE_TOOL_KEY)) return { status: 403, code: "forbidden" };
        if ((spaceId ?? null) !== (parent.spaceId ?? null)) return { status: 403, code: "forbidden" };
      } else if (!opts?.clientFacing) {
        return { status: 403, code: "forbidden" };
      }
    } else if (!user.canRun.includes(agentId)) {
      return { status: 403, code: "forbidden" };
    }
    if (spaceId) {
      const sp = config.spaces[spaceId];
      if (!sp) return { status: 404, code: "not_found" };
      if (sp.status !== "active") return { status: 409, code: "conflict" };
      const role = sp.members[userId];
      if (!role || role === "viewer") return { status: 403, code: "forbidden" };
      if (!isSystem && agentId !== HARNESS_AGENT_ID && !sp.agents.includes(agentId)) return { status: 403, code: "forbidden" };
    }
    return undefined;
  };

  /** The token presented on renewal must belong to this run (no signature check needed: we issued it). */
  const tokenBelongsTo = (token: string, runId: string): boolean => {
    try {
      return decodeJwt(token).run_id === runId;
    } catch {
      return false;
    }
  };

  app.get(JWKS_PATH, async () => ({ keys: [key.publicJwk] }));

  app.register(
    async (api) => {
      api.addHook("onRequest", technical);

      api.get<{ Params: { agentId: string } }>("/agents/:agentId", async (req, reply) => {
        const agent = config.agents[req.params.agentId];
        if (!agent) return fail(reply, 404, "not_found", "agent not found");
        return { id: req.params.agentId, status: agent.status, currentVersion: agent.currentVersion };
      });

      api.get<{ Params: { agentId: string; version: string } }>("/agents/:agentId/versions/:version", async (req, reply) => {
        const spec = config.agents[req.params.agentId]?.versions[req.params.version];
        if (!spec) return fail(reply, 404, "version_not_found", "agent version not found");
        return { agentId: req.params.agentId, version: Number(req.params.version), spec };
      });

      api.get<{ Params: { userId: string } }>("/users/:userId/agents", async (req) => {
        const user = config.users[req.params.userId];
        const agents = Object.entries(config.agents)
          .filter(([id, a]) => user?.status === "active" && (a.kind === "system" || user.canRun.includes(id)) && a.status === "active" && a.currentVersion !== null)
          .map(([id, a]) => ({
            id,
            title: a.title,
            description: a.description,
            version: a.currentVersion as number,
            origin: a.origin,
            kind: a.kind,
          }));
        return { agents };
      });

      api.get<{ Params: { userId: string } }>("/users/:userId/contacts", async (req, reply) => {
        const user = config.users[req.params.userId];
        if (!user) return fail(reply, 404, "not_found", "user not found");
        return { email: user.email, phone: user.phone, preferredChannel: user.preferredChannel, mailbox: user.mailbox };
      });

      api.get<{ Params: { userId: string } }>("/users/:userId/mailbox-token", async (req, reply) => {
        const user = config.users[req.params.userId];
        if (!user) return fail(reply, 404, "not_found", "user not found");
        const m = user.mailbox;
        if (!m) return { state: "none" };
        if (m.state !== "connected") return { state: "reauth_required", provider: m.provider, address: m.address };
        return { state: "connected", provider: m.provider, address: m.address, accessToken: `stub-${m.provider}-token`, expiresAt: new Date(Date.now() + 3_600_000).toISOString() };
      });

      api.get<{ Params: { userId: string; vid: string } }>("/users/:userId/phone-verifications/:vid", async (req, reply) => {
        const v = config.phoneVerifications[req.params.userId]?.[req.params.vid];
        if (!v) return fail(reply, 404, "not_found", "verification not found or expired");
        return v;
      });

      api.get("/llm-connections/engines", async () => config.harnessEngines);
      api.get("/llm-connections/embedding", async () => config.embeddingConfig);
      api.get("/llm-connections/reranker", async () => config.rerankerConfig);
      api.get("/llm-connections", async () => ({ connections: config.llmConnections }));
      api.get("/departments", async () => ({ departments: config.departments }));
      api.get("/policy/context", async () => ({ contextPolicy: config.contextPolicy }));

      api.get<{ Params: { connectionId: string } }>("/connections/:connectionId", async (req, reply) => {
        const c = config.connections[req.params.connectionId];
        if (!c) return fail(reply, 404, "not_found", "connection not found");
        const status = config.closedConnections.includes(req.params.connectionId) ? "closed" : "open";
        return { id: req.params.connectionId, ...c, status };
      });

      api.get<{ Params: { spaceId: string } }>("/spaces/:spaceId", async (req, reply) => {
        const sp = config.spaces[req.params.spaceId];
        if (!sp) return fail(reply, 404, "not_found", "space not found");
        return {
          id: req.params.spaceId,
          tenant: config.tenant,
          title: sp.title,
          status: sp.status,
          quotaBytes: sp.quotaBytes,
          agents: sp.agents,
          connections: sp.connections,
        };
      });

      api.get<{ Params: { spaceId: string; userId: string } }>("/spaces/:spaceId/members/:userId", async (req, reply) => {
        const sp = config.spaces[req.params.spaceId];
        if (!sp) return fail(reply, 404, "not_found", "space not found");
        if (sp.status !== "active") return fail(reply, 403, "forbidden", "space is archived");
        const user = config.users[req.params.userId];
        if (!user || user.status !== "active") return fail(reply, 403, "forbidden", "user is disabled or missing");
        const role = sp.members[req.params.userId];
        if (!role) return fail(reply, 403, "forbidden", "not a space member");
        const iat = now();
        const exp = iat + config.capabilityTtlSec;
        const spaceToken = await signToken(key, {
          iss: config.issuer,
          aud: CAPABILITY_TOKEN_AUDIENCE,
          sub: req.params.userId,
          iat,
          exp,
          jti: randomUUID(),
          tenant: config.tenant,
          space_id: `shared:${req.params.spaceId}`,
          space_role: role,
          pv: state.pv,
          ...(user.deptAncestors?.length ? { dept_ancestors: user.deptAncestors } : {}),
          context_policy: config.contextPolicy,
        });
        return { spaceId: req.params.spaceId, userId: req.params.userId, role, spaceToken };
      });

      api.get<{ Params: { userId: string } }>("/users/:userId/spaces", async (req, reply) => {
        if (!config.users[req.params.userId]) return fail(reply, 404, "not_found", "user not found");
        const spaces = Object.entries(config.spaces)
          .filter(([, sp]) => Boolean(sp.members[req.params.userId]))
          .map(([id, sp]) => ({
            id,
            title: sp.title,
            role: sp.members[req.params.userId] as "owner" | "editor" | "viewer",
            status: sp.status,
            ...(sp.slug !== undefined ? { slug: sp.slug } : {}),
            ...(sp.description !== undefined ? { description: sp.description } : {}),
          }));
        return { spaces };
      });

      api.post("/runs", async (req, reply) => {
        const body = AuthorizeRunRequest.safeParse(req.body);
        if (!body.success) return fail(reply, 400, "invalid_request", body.error.message);
        const { runId, userId, agentId, version, parentRunId, spaceId, clientFacing: rawClientFacing, dataSources } = body.data;
        const clientFacing = rawClientFacing ?? (agentId === HARNESS_AGENT_ID || Boolean(spaceId));
        const refused = refusal(userId, agentId, spaceId, {
          ...(parentRunId ? { parentRunId } : {}),
          clientFacing,
        });
        if (refused) return fail(reply, refused.status, refused.code, `run is not allowed: ${refused.code}`);
        const spec = config.agents[agentId]?.versions[String(version)];
        if (!spec) return fail(reply, 404, "version_not_found", "agent version not found");
        const quotaCheck = quotas.check(userId, spec.model);
        if (quotaCheck.exhausted && quotaCheck.exceeded) {
          return fail(reply, 429, "quota_exceeded", "token quota exhausted", quotaCheck.exceeded);
        }
        const run: RunRecord = {
          runId,
          userId,
          agentId,
          version,
          clientFacing,
          ...(parentRunId ? { parentRunId } : {}),
          ...(spaceId ? { spaceId } : {}),
          ...(dataSources ? { dataSources } : {}),
          tools: [],
        };
        state.runs.set(runId, run);
        return issueCapability(run);
      });

      api.post<{ Params: { runId: string } }>("/runs/:runId/renew", async (req, reply) => {
        const body = RenewRunRequest.safeParse(req.body);
        if (!body.success) return fail(reply, 400, "invalid_request", body.error.message);
        const run = state.runs.get(req.params.runId);
        if (!run || !tokenBelongsTo(body.data.token, run.runId)) return fail(reply, 404, "not_found", "run not found");
        const refused = refusal(run.userId, run.agentId, run.spaceId, {
          ...(run.parentRunId ? { parentRunId: run.parentRunId } : {}),
          clientFacing: run.clientFacing,
        });
        if (refused) return fail(reply, refused.status, refused.code, `renewal refused: ${refused.code}`);
        const spec = config.agents[run.agentId]?.versions[String(run.version)];
        if (spec) {
          const quotaCheck = quotas.check(run.userId, spec.model);
          if (quotaCheck.exhausted && quotaCheck.exceeded) {
            return fail(reply, 429, "quota_exceeded", "token quota exhausted", quotaCheck.exceeded);
          }
        }
        return issueCapability(run);
      });

      api.post<{ Params: { runId: string } }>("/runs/:runId/upgrade", async (req, reply) => {
        const body = UpgradeRunRequest.safeParse(req.body);
        if (!body.success) return fail(reply, 400, "invalid_request", body.error.message);
        const run = state.runs.get(req.params.runId);
        if (!run || !tokenBelongsTo(body.data.token, run.runId)) return fail(reply, 404, "not_found", "run not found");
        const refused = refusal(run.userId, run.agentId, run.spaceId, {
          ...(run.parentRunId ? { parentRunId: run.parentRunId } : {}),
          clientFacing: run.clientFacing,
        });
        if (refused) return fail(reply, refused.status, refused.code, `upgrade refused: ${refused.code}`);
        const agent = config.agents[run.agentId];
        if (!agent?.versions[String(body.data.version)]) return fail(reply, 404, "version_not_found", "agent version not found");
        if (agent.currentVersion === null || body.data.version > agent.currentVersion) {
          return fail(reply, 409, "version_not_published", "version is not published");
        }
        const nextSpec = agent.versions[String(body.data.version)]!;
        const quotaCheck = quotas.check(run.userId, nextSpec.model);
        if (quotaCheck.exhausted && quotaCheck.exceeded) {
          return fail(reply, 429, "quota_exceeded", "token quota exhausted", quotaCheck.exceeded);
        }
        run.version = body.data.version;
        return issueCapability(run);
      });

      api.post<{ Params: { runId: string } }>("/runs/:runId/usage", async (req, reply) => {
        const body = ReportUsageRequest.safeParse(req.body);
        if (!body.success) return fail(reply, 400, "invalid_request", body.error.message);
        const run = state.runs.get(req.params.runId);
        if (!run) return fail(reply, 404, "not_found", "run not found");
        return quotas.recordUsage(run.runId, run.userId, body.data);
      });

      api.get<{ Params: { runId: string }; Querystring: { hash?: string } }>("/runs/:runId/permissions", async (req, reply) => {
        const run = state.runs.get(req.params.runId);
        if (!run) return fail(reply, 404, "not_found", "run not found");
        const hash = toolsHash(run.tools);
        if (req.query.hash && req.query.hash !== hash) return fail(reply, 409, "permissions_outdated", "permissions were recalculated");
        return { hash, tools: run.tools };
      });
    },
    { prefix: CORTEX_INTERNAL_PREFIX },
  );

  // --- User-facing quota snapshot & stub utility operations ---

  app.get("/api/v1/me/quotas", async (req, reply) => {
    const header = req.headers.authorization ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    if (!token) return fail(reply, 401, "unauthorized", "session token required");
    let sub: unknown;
    try {
      sub = decodeJwt(token).sub;
    } catch {
      return fail(reply, 401, "unauthorized", "invalid session token");
    }
    if (typeof sub !== "string" || !config.users[sub]) return fail(reply, 401, "unauthorized", "unknown user");
    return quotas.snapshot(sub);
  });

  app.post("/stub/quotas/reset", async (req) => {
    const body = z
      .object({ scope: z.enum(["user", "department", "tenant"]).optional(), scopeId: z.string().optional() })
      .optional()
      .parse(req.body);
    quotas.reset(body?.scope, body?.scopeId);
    return { ok: true };
  });

  // --- Stub utility operations: what login and the admin UI do in the real cortex ---

  app.post("/stub/session", async (req, reply) => {
    const body = z.object({ userId: z.string(), deviceId: z.string().optional() }).safeParse(req.body);
    if (!body.success) return fail(reply, 400, "invalid_request", body.error.message);
    const user = config.users[body.data.userId];
    if (!user || user.status !== "active") return fail(reply, 403, "user_disabled", "user is not active");
    const iat = now();
    const exp = iat + config.sessionTtlSec;
    const token = await signToken(key, {
      iss: config.issuer,
      aud: SESSION_TOKEN_AUDIENCE,
      sub: body.data.userId,
      iat,
      exp,
      jti: randomUUID(),
      tenant: config.tenant,
      roles: user.roles,
      pv: state.pv,
      sid: randomUUID(),
      ...(user.deptAncestors?.length ? { dept_ancestors: user.deptAncestors } : {}),
      ...(body.data.deviceId ? { device_id: body.data.deviceId } : {}),
    });
    return { token, expiresAt: new Date(exp * 1000).toISOString() };
  });

  /** Applies an event to the stub data (as cortex would) and publishes it to `mb.cortex.events`. */
  app.post("/stub/events", async (req, reply) => {
    state.pv += 1;
    const draft = { id: randomUUID(), time: new Date(now() * 1000).toISOString(), tenant: config.tenant, pv: state.pv, ...(req.body as object) };
    const parsed = CortexEvent.safeParse(draft);
    if (!parsed.success) return fail(reply, 400, "invalid_request", parsed.error.message);
    const event = parsed.data;
    switch (event.type) {
      case "user.disabled": {
        const u = config.users[event.userId];
        if (u) u.status = "disabled";
        break;
      }
      case "agent.stopped": {
        const a = config.agents[event.agentId];
        if (a) a.status = "stopped";
        break;
      }
      case "connection.closed":
        if (!config.closedConnections.includes(event.connectionId)) config.closedConnections.push(event.connectionId);
        break;
      case "user.enabled": {
        const u = config.users[event.userId];
        if (u) u.status = "active";
        break;
      }
      case "agent.resumed": {
        const a = config.agents[event.agentId];
        if (a) a.status = "active";
        break;
      }
      case "connection.opened":
        config.closedConnections = config.closedConnections.filter((c) => c !== event.connectionId);
        break;
      case "user.roles_changed":
      case "device.revoked":
      case "space.roster_changed":
      case "llm.reranker_model_changed":
      case "policy.context_updated":
      case "user.department_changed":
        break;
      case "space.member_removed": {
        const sp = config.spaces[event.spaceId];
        if (sp) delete sp.members[event.userId];
        break;
      }
      case "space.member_role_changed": {
        const sp = config.spaces[event.spaceId];
        if (sp) sp.members[event.userId] = event.role;
        break;
      }
      case "space.archived": {
        const sp = config.spaces[event.spaceId];
        if (sp) sp.status = "archived";
        break;
      }
    }
    await events.publish(event);
    return event;
  });

  /** Updates user permissions without emitting an event — to test the fallback revocation delay limit. */
  app.patch<{ Params: { userId: string } }>("/stub/users/:userId", async (req, reply) => {
    const user = config.users[req.params.userId];
    if (!user) return fail(reply, 404, "not_found", "user not found");
    const body = z.object({ deniedTools: z.array(z.string()).optional(), canRun: z.array(z.string()).optional() }).parse(req.body);
    if (body.deniedTools) user.deniedTools = body.deniedTools;
    if (body.canRun) user.canRun = body.canRun;
    state.pv += 1;
    return { pv: state.pv };
  });

  /** Publishes a new agent version. */
  app.post<{ Params: { agentId: string } }>("/stub/agents/:agentId/publish", async (req, reply) => {
    const agent = config.agents[req.params.agentId];
    const version = z.object({ version: z.number().int().positive() }).parse(req.body).version;
    if (!agent?.versions[String(version)]) return fail(reply, 404, "version_not_found", "agent version not found");
    agent.currentVersion = version;
    state.pv += 1;
    return { currentVersion: version };
  });

  return { app, state };
}

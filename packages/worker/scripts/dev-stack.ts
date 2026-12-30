// Core stack for manual testing with the desktop client on the stand: gateway + worker in a single process.
// Gateway verifies session tokens against keys from the real megabrain-cortex. Model: DeepSeek.
//
// Two modes:
// - with real cortex (MB_CORTEX_RUNTIME_TOKEN set): agents, permissions, capability tokens, MCP connections, and databases come
//   from cortex. On startup, the stack registers built-in tools in the cortex registry and, if the harness agent has no
//   published version (or MB_DEV_REPUBLISH=1 is set), uploads it from CI and publishes it on behalf of the operator.
//   Run: infra/stand/scripts/dev-stack.sh (creates service accounts; secrets via environment only).
// - with stub cortex (default, as before): agents and permissions come from stub fixtures.
//
// Run after `pnpm build` (from packages/worker):
//   node --env-file=../../.env.local --experimental-strip-types scripts/dev-stack.ts
// Environment variables (all optional):
//   MB_CORTEX_URL      real cortex URL, defaults to http://127.0.0.1:3100
//   MB_DEV_SKIP_BOOTSTRAP=1 restarts an initialized stand without seeding grants, models or users.
//   MB_CORTEX_RUNTIME_TOKEN, MB_CORTEX_CI_TOKEN, MB_CORTEX_OPERATOR_EMAIL, MB_CORTEX_OPERATOR_PASSWORD — cortex mode
//   MB_DEV_PRIMARY_MODEL  optional installed model ID for the stand, Cortex assistant and personal harness
//   MB_DEV_USERS       stub mode: users allowed by the stub, defaults to user:1,user:2
//   MB_GATEWAY_PORT    gateway port, defaults to 18443 (client address: ws://127.0.0.1:18443/v1/connect)
//   MB_KAFKA_BROKERS   bus for cortex events (device.revoked, etc.), defaults to 127.0.0.1:19092
import { BUILTIN_DESCRIPTORS, S3BlobStore } from "@megabrain/activities";
import { TokenVerifier } from "@megabrain/auth";
import { routeTool } from "@megabrain/contracts";
import { startStub } from "@megabrain/cortex-stub";
import { CortexSpaceAccess, followDeviceRevocations, SpaceFiles, startGateway, TemporalRuntime } from "@megabrain/gateway";
import { harnessWorkflowId } from "@megabrain/workflows";
import { DeviceRevocations, RedisSpaceActivityBus, SpacePresenceRegistry, SpaceRevocations, StreamHub } from "@megabrain/stream";
import {
  buildSpaceServer,
  ContextDb,
  migrate as migrateSpace,
  migrateContext,
  ObjectStore,
  PostgresContextStore,
  PostgresThreadStateStore,
  PostgresWorkspaceSearchStore,
  SpaceDb,
} from "@megabrain/space";
import { Redis } from "ioredis";
import { startChatRelay } from "../dist/chat-index.js";
import { handleSpaceEvent, startSpaceEventsConsumer } from "../dist/context-ingest.js";
import { startCortexEventsConsumer } from "../dist/cortex-events.js";
import { createRuntime } from "../dist/runtime.js";
import { atlasHelp } from "./atlas-help/index.ts";
import { selectStandModel, updateHarnessModel } from "./stand-model.ts";

const cortexUrl = process.env.MB_CORTEX_URL ?? "http://127.0.0.1:3100";
const users = (process.env.MB_DEV_USERS ?? "user:1,user:2").split(",").map((s) => s.trim()).filter(Boolean);
const port = Number(process.env.MB_GATEWAY_PORT ?? 18443);
const brokers = (process.env.MB_KAFKA_BROKERS ?? "127.0.0.1:19092").split(",").filter(Boolean);

const runtimeToken = process.env.MB_CORTEX_RUNTIME_TOKEN;
const real = Boolean(runtimeToken);
const s3 = { endpoint: "http://127.0.0.1:18333", bucket: "megabrain", accessKeyId: "megabrain", secretAccessKey: "megabrain-dev-secret" };
const blobs = new S3BlobStore({ bucket: s3.bucket, config: { endpoint: s3.endpoint, credentials: { accessKeyId: s3.accessKeyId, secretAccessKey: s3.secretAccessKey } } });
const HARNESS_INSTRUCTIONS =
  "Ты персональный помощник сотрудника компании. Отвечай кратко, на языке собеседника. По умолчанию используй английский. Просьбы следить за страницей оформляй через create_task. " +
  "Для вопросов о заказах, складе, кадрах и продажах используй инструменты баз данных: сначала посмотри схему (список таблиц), потом запрашивай данные. " +
  "Создание заказа — только по явной просьбе пользователя.";
const stubHelp = real ? undefined : await atlasHelp(blobs, HARNESS_INSTRUCTIONS);
const stub = real
  ? undefined
  : await startStub((c) => {
      for (const v of Object.values(c.agents.harness?.versions ?? {})) Object.assign(v, stubHelp);
      const template = c.users["user:42"];
      if (!template) throw new Error("stub fixture has no user:42");
      for (const u of users) c.users[u] = { ...template, email: `${u.replace(":", "-")}@acme.local`, phone: null };
      for (const a of Object.values(c.agents)) for (const v of Object.values(a.versions)) v.model = { provider: "armada", id: "qwen3.8-27b-nfp4" };
    });

// Cortex mode: runtime MCP handlers are created from the list of open cortex connections at startup
// (new connections added in the console require restarting the stack).
const mcpConnections = real ? await cortexConnections() : [];
if (real) console.log(`cortex: mcp connections ${mcpConnections.join(", ") || "none"}`);

// User space (Space service): without it, space.read, space.save_artifact, and attachments are unavailable to agents.
// Database credentials are from the stand (infra/stand), the same as in integration tests.
await migrateSpace(process.env.MB_SPACE_ADMIN_DB ?? "postgres://temporal:temporal@127.0.0.1:15432/megabrain");
const spaceDbUrl = process.env.MB_SPACE_DB ?? "postgres://megabrain_space:megabrain_space@127.0.0.1:15432/megabrain";
const contextAdminUrl = process.env.MB_CONTEXT_ADMIN_DB;
const contextDbUrl = process.env.MB_CONTEXT_DB ?? spaceDbUrl;
const contextIndexProfile = process.env.MB_CONTEXT_INDEX_PROFILE === "diskann" ? "diskann" : "hnsw";
if (contextAdminUrl) {
  await migrateContext(contextAdminUrl).catch((e: Error) => console.warn(`context-db migrate skipped: ${e.message}`));
}
const threadState = new PostgresThreadStateStore(spaceDbUrl);
const workspaceSearch = new PostgresWorkspaceSearchStore(spaceDbUrl);
const contextStore = new PostgresContextStore(
  new ContextDb({
    writeUrl: contextDbUrl,
    ...(process.env.MB_CONTEXT_DB_READ_URL ? { readUrl: process.env.MB_CONTEXT_DB_READ_URL } : {}),
    indexProfile: contextIndexProfile,
    onWarning: (msg) => console.warn(`[context-db] ${msg}`),
  }),
  workspaceSearch,
);
const activityPub = new Redis("redis://127.0.0.1:16379");
const activitySub = new Redis("redis://127.0.0.1:16379");
const spaceActivity = new RedisSpaceActivityBus(activityPub, activitySub);
const spaceRevocations = new SpaceRevocations(activityPub);
const devRuntimeRef: { current?: Awaited<ReturnType<typeof createRuntime>> } = {};
const space = buildSpaceServer({
  db: new SpaceDb(spaceDbUrl),
  objects: new ObjectStore({ bucket: s3.bucket, config: { endpoint: s3.endpoint, credentials: { accessKeyId: s3.accessKeyId, secretAccessKey: s3.secretAccessKey } } }),
  verifier: new TokenVerifier({ cortexUrl: stub ? stub.baseUrl : cortexUrl }),
  technicalTokens: [
    stub ? stub.technicalToken : runtimeToken!,
    ...(process.env.MB_SPACE_CORTEX_TOKEN ? [process.env.MB_SPACE_CORTEX_TOKEN] : []),
  ],
  search: workspaceSearch,
  ...(contextStore ? { context: contextStore } : {}),
  embedQuery: async (q) => (devRuntimeRef.current ? devRuntimeRef.current.embeddingClient.embedQuery(q) : null),
  rerank: async (q, docs, topN) => (devRuntimeRef.current ? devRuntimeRef.current.rerankerClient.rerank(q, docs, topN) : null),
  resolveDepartmentNames: async () =>
    devRuntimeRef.current ? devRuntimeRef.current.resolveDepartmentNames() : new Map<number, string>(),
  onContextIndexing: async (ev) => {
    if (ev.spaceId) {
      await spaceActivity.publish(ev.tenant, ev.spaceId, {
        type: "context.indexing",
        spaceId: ev.spaceId,
        path: ev.path,
        status: ev.status,
        ...(ev.error ? { error: ev.error } : {}),
      });
    }
  },
  onSpaceEvent: async (ev) => {
    if (devRuntimeRef.current) {
      await handleSpaceEvent(ev, { client: devRuntimeRef.current.client, taskQueue: "farm-dev" }).catch(() => undefined);
    }
  },
  isSpaceAccessRevoked: (check) => spaceRevocations.isRevoked(check),
});
await space.listen({ port: Number(process.env.MB_SPACE_PORT ?? 18480), host: "127.0.0.1" });
const spaceUrl = `http://127.0.0.1:${Number(process.env.MB_SPACE_PORT ?? 18480)}`;
console.log(`space: ${spaceUrl}`);

const rt = await createRuntime({
  web: {
    provider: process.env.MB_WEB_PROVIDER as "native" | "deepseek" | "tavily" | undefined,
    indexPath: process.env.MB_WEB_INDEX_PATH,
    tavilyKey: async () => process.env.MB_TAVILY_API_KEY,
  },
  kafkaBrokers: brokers,
  temporalAddress: "127.0.0.1:7233",
  namespace: "acme",
  buildId: "dev",
  redisUrl: "redis://127.0.0.1:16379",
  cortexUrl: stub ? stub.baseUrl : cortexUrl,
  cortexToken: stub ? stub.technicalToken : runtimeToken!,
  technicalToken: stub ? stub.technicalToken : runtimeToken!,
  s3,
  vault: { address: "http://127.0.0.1:18200", token: "dev-root" },
  ...(process.env.DEEPSEEK_API_KEY ? { deepseek: { apiKey: process.env.DEEPSEEK_API_KEY } } : {}),
  watchModel: { provider: "armada", id: "qwen3.8-27b-nfp4" },
  mcpConnections,
  ...(real && process.env.MB_TASK_SOURCES ? { taskSources: process.env.MB_TASK_SOURCES, taskEventBrokers: brokers } : {}),
  harnessTaskQueue: "harness-dev",
  farmTaskQueue: "farm-dev",
  unversioned: true,
  smtp: { host: "127.0.0.1", port: 11025, from: "meridian0@example.com" },
  spaceUrl,
  threadState,
  workspaceSearch,
  ...(contextStore ? { contextStore } : {}),
  spaceActivity,
});
devRuntimeRef.current = rt;
void rt.run();

if (real && process.env.MB_DEV_SKIP_BOOTSTRAP !== "1") await bootstrapCortex();

// Cortex mode: user provisioning on login is triggered by cortex itself (CORTEX_PROVISION_TASK_QUEUE=harness-dev).
for (const u of real ? [] : users) {
  await rt.client.workflow.execute("provisionUserWorkflow", {
    taskQueue: "harness-dev",
    workflowId: `provision/acme/${u}/dev-${Date.now()}`,
    args: [{ tenant: "acme", userId: u }],
  });
}

const revocations = new DeviceRevocations(rt.redis);
const events = await startCortexEventsConsumer(
  brokers,
  {
    client: rt.client,
    redis: rt.redis,
    revocations,
    spaceRevocations,
    farmTaskQueue: "farm-dev",
    notifications: rt.notifications,
    onEmbeddingModelChanged: () => rt.embeddingClient.invalidateCache(),
    onRerankerModelChanged: () => rt.rerankerClient.invalidateCache(),
    onUserDepartmentChanged: () => rt.invalidateDepartmentsCache(),
    onConnectionCatalogChanged: (ev) => rt.syncDbCatalog(ev),
  },
  "megabrain-core-dev-stack",
).catch((e: Error) => {
  console.warn(`events consumer not started: ${e.message}`);
  return undefined;
});
const spaceEvents = await startSpaceEventsConsumer(brokers, { client: rt.client, taskQueue: "farm-dev" }, "megabrain-core-dev-space-events").catch(
  (e: Error) => {
    console.warn(`space events consumer not started: ${e.message}`);
    return undefined;
  },
);

const chatRelay = spaceEvents ? startChatRelay("acme", brokers) : undefined;
const spaceAccess = new CortexSpaceAccess(rt.cortex, rt.redis);
const spacePresence = new SpacePresenceRegistry(rt.redis);

const gw = await startGateway({
  runtime: new TemporalRuntime(rt.client, { spaceTaskQueue: "harness-dev" }),
  hub: new StreamHub(rt.stream, 200),
  presence: rt.presence,
  spacePresence,
  spaceAccess,
  threadState,
  workspaceSearch,
  spaceActivity,
  listUserSpaces: async (_tenant, userId) => {
    const res = await rt.cortex.listUserSpaces(userId);
    return res.spaces.filter((s) => s.status === "active").map((s) => s.id);
  },
  bridge: rt.bridge,
  revocations,
  verifier: new TokenVerifier({ cortexUrl }),
  gatewayId: "gw-dev",
  // Space files in the client: Space calls using the owner's harness token or the member's spaceToken.
  files: new SpaceFiles(spaceUrl, async (tenant, userId) => (await rt.permissions.get(harnessWorkflowId(tenant, userId))).token, {
    spaceToken: async (tenant, spaceId, userId) => {
      const m = await spaceAccess.getMember(tenant, spaceId, userId);
      if (!m) throw new Error("forbidden");
      return m.spaceToken;
    },
  }),
  port,
  path: "/v1/connect",
  async subscribeDeviceCalls(deviceId, onCall) {
    const sub = rt.redis.duplicate();
    await sub.subscribe(rt.bridge.channel(deviceId));
    sub.on("message", (_c: string, m: string) => onCall(JSON.parse(m)));
    return () => sub.disconnect();
  },
});

// Revoking devices and Space access in cortex: the event consumer publishes to Redis, and the gateway reacts.
const revokedSub = rt.redis.duplicate();
await followDeviceRevocations(gw, revokedSub);

console.log(`gateway: ${gw.url}`);
console.log(
  real
    ? `session tokens and runtime: cortex ${cortexUrl}`
    : `session tokens: ${cortexUrl}/.well-known/jwks.json; users: ${users.join(", ")}; runtime cortex: stub ${stub?.baseUrl}`,
);

let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  revokedSub.disconnect();
  await gw.close();
  await spaceActivity.close();
  activityPub.disconnect();
  await threadState.close();
  await workspaceSearch.close();
  await contextStore?.close();
  await chatRelay?.close();
  await spaceEvents?.close();
  await events?.close();
  await rt.shutdown();
  await stub?.close();
  process.exit(0);
};
process.once("SIGTERM", () => void stop());
process.once("SIGINT", () => void stop());

/**
 * Preparing a real cortex instance for the stack: built-in tool registry, their risk classes,
 * role permissions for harness, and a published harness version with database tools.
 */
async function bootstrapCortex(): Promise<void> {
  const env = (k: string) => {
    const v = process.env[k];
    if (!v) throw new Error(`${k} is required in cortex mode`);
    return v;
  };
  const call = async <T>(method: string, path: string, token: string, body?: unknown): Promise<T> => {
    const r = await fetch(`${cortexUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`cortex ${method} ${path}: ${r.status} ${text.slice(0, 300)}`);
    return (text ? JSON.parse(text) : {}) as T;
  };
  // 1. Built-in tool registry (as worker releases register them in production) and risk classes.
  await call("POST", "/internal/v1/tools", runtimeToken!, {
    release: "dev",
    tools: Object.entries(BUILTIN_DESCRIPTORS).map(([name, d]) => ({
      name,
      version: 1,
      queue: routeTool(`${name}@1`)?.queue ?? "space",
      description: d.description,
    })),
  });
  const login = await fetch(`${cortexUrl}/api/v1/auth/email/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: env("MB_CORTEX_OPERATOR_EMAIL"), password: env("MB_CORTEX_OPERATOR_PASSWORD") }),
  });
  if (!login.ok) throw new Error(`cortex operator login: ${login.status}`);
  const { token: admin, user } = (await login.json()) as { token: string; user: { id: number } };
  const risk: Record<string, string> = {
    "web.fetch": "read",
    "web.search": "read",
    "doc.parse": "read",
    "doc.create": "read",
    "doc.read": "read",
    "doc.edit": "read",
    "space.read": "read",
    "space.save_artifact": "write",
    "space.delete": "irreversible",
    "context.search": "read",
    "context.read": "read",
    "context.list": "read",
    "context.query": "read",
    "context.save": "write",
    "context.share": "write",
  };
  const registry = await call<{ data: { name: string; version: number; riskClass: string | null }[] }>("GET", "/api/v1/admin/tools?limit=200", admin);
  for (const t of registry.data)
    if (!t.riskClass && risk[t.name]) await call("PUT", `/api/v1/tools/${t.name}/${t.version}/risk-class`, admin, { riskClass: risk[t.name] });

  // 2. Role permissions: employees and the operator can run harness; the operator can publish harness and has full database access
  //    (the spec author must have permission for every connection tool in it).
  const roles = (await call<{ data: { id: number; name: string }[] }>("GET", "/api/v1/admin/roles?limit=200", admin)).data;
  const roleId = (name: string) => roles.find((r) => r.name === name)?.id;
  const addGrants = async (name: string, add: string[]) => {
    const id = roleId(name);
    if (!id) return;
    const { permissions } = await call<{ permissions: string[] }>("GET", `/api/v1/roles/${id}/grants`, admin);
    const next = [...new Set([...permissions, ...add])];
    if (next.length !== permissions.length) await call("PUT", `/api/v1/roles/${id}/grants`, admin, { permissions: next });
  };
  await addGrants("superuser", ["agent:run:harness", "agent:publish:harness", "tool:use:web.fetch", "tool:use:web.search"]);
  await addGrants("employee", ["agent:run:harness", "tool:use:web.fetch", "tool:use:web.search"]);
  const dbs = await call<{ databases: { id: string; status: string; tools: { name: string; riskClass: string | null }[] }[] }>("GET", "/api/v1/admin/databases", admin);
  const open = dbs.databases.filter((d) => d.status === "open");
  const su = roleId("superuser");
  if (open.length && su) await call("PUT", "/api/v1/admin/databases/access", admin, { connectionIds: open.map((d) => d.id), roleIds: [su], mode: "full" });

  // 3. Harness: uploaded from CI and published by the operator (version owner).
  const primary = process.env.MB_DEV_PRIMARY_MODEL
    ? await selectStandModel(call, admin, process.env.MB_DEV_PRIMARY_MODEL)
    : undefined;
  const h = await fetch(`${cortexUrl}/internal/v1/agents/harness`, { headers: { authorization: `Bearer ${runtimeToken}` } });
  const current = h.ok ? ((await h.json()) as { currentVersion: number | null }).currentVersion : null;
  if (!h.ok && h.status !== 404) throw new Error(`cortex: cannot read harness (${h.status})`);
  if (current && process.env.MB_DEV_REPUBLISH !== "1") {
    const version = primary
      ? await updateHarnessModel(call, { runtime: env("MB_CORTEX_RUNTIME_TOKEN"), ci: env("MB_CORTEX_CI_TOKEN"), admin }, current, primary)
      : current;
    console.log(`cortex: harness v${version}` + (primary ? ` on ${primary.provider}/${primary.id}` : " already published"));
  } else await publishHarness();

  // 4. Cortex triggers provisioning on user creation and first SSO login; personal agents
  //    terminated by a previous stack are restarted here (provisioning is idempotent).
  const active = (await call<{ data: { id: number }[] }>("GET", "/api/v1/admin/users?limit=200&status=active", admin)).data;
  for (const p of active) await call("POST", `/api/v1/users/${p.id}/provisioning`, admin, {});
  console.log(`cortex: provisioning started for ${active.length} user(s)`);

  async function publishHarness(): Promise<void> {
  const dbTools = open.map((d) => ({
    ref: `mcp:${d.id}`,
    allow: d.tools.filter((t) => t.riskClass).map((t) => (t.riskClass === "read" ? t.name : { name: t.name, approval: "always" })),
  }));
  const spec = {
    id: "harness",
    version: 1,
    owner: { tenant: "acme", createdBy: `user:${user.id}` },
    model: primary ?? { provider: "armada", id: "qwen3.8-27b-nfp4" },
    ...(await atlasHelp(blobs, HARNESS_INSTRUCTIONS)),
    tools: [...Object.keys(BUILTIN_DESCRIPTORS).map((n) => ({ ref: `registry:${n}@1` })), ...dbTools.filter((t) => t.allow.length)],
    limits: { maxSteps: 30, maxTokens: 200000, timeout: "10m" },
    capabilities: { canCreateWatch: true, canRunAgents: [] },
  };
  const up = await call<{ agentId: string; version: number }>("POST", "/internal/v1/agents/versions", env("MB_CORTEX_CI_TOKEN"), { spec });
  await call("POST", `/api/v1/agents/harness/versions/${up.version}/publish`, admin, {});
  console.log(`cortex: harness v${up.version} uploaded and published (db: ${dbTools.map((t) => t.ref).join(", ") || "none"})`);
}
}

async function cortexConnections(): Promise<string[]> {
  const login = await fetch(`${cortexUrl}/api/v1/auth/email/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: process.env.MB_CORTEX_OPERATOR_EMAIL, password: process.env.MB_CORTEX_OPERATOR_PASSWORD }),
  });
  if (!login.ok) throw new Error(`cortex operator login: ${login.status}`);
  const { token } = (await login.json()) as { token: string };
  const r = await fetch(`${cortexUrl}/api/v1/admin/connections?limit=200&status=open`, { headers: { authorization: `Bearer ${token}` } });
  if (!r.ok) throw new Error(`cortex connections: ${r.status}`);
  return ((await r.json()) as { data: { id: string }[] }).data.map((c) => `mcp:${c.id}`);
}

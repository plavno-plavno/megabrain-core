// Стек core для ручной проверки с десктоп-клиентом на стенде: шлюз + исполняющий процесс в одном процессе.
// Сессионные токены шлюз проверяет по ключам настоящего megabrain-cortex. Модель — DeepSeek.
//
// Два режима:
// - с настоящим cortex (задан MB_CORTEX_RUNTIME_TOKEN): агенты, права, токены полномочий, подключения MCP и базы —
//   из cortex. При старте стек регистрирует встроенные инструменты в реестре cortex и, если у агента harness нет
//   опубликованной версии (или задан MB_DEV_REPUBLISH=1), загружает её из CI и публикует от имени оператора.
//   Запуск: infra/stand/scripts/dev-stack.sh (создаёт технические аккаунты, секреты только через окружение).
// - с заглушкой cortex (по умолчанию, как раньше): агенты и права — из фикстуры заглушки.
//
// Запуск после `pnpm build` (из packages/worker):
//   node --env-file=../../.env.local --experimental-strip-types scripts/dev-stack.ts
// Окружение (всё необязательно):
//   MB_CORTEX_URL      настоящий cortex, по умолчанию http://127.0.0.1:3100
//   MB_CORTEX_RUNTIME_TOKEN, MB_CORTEX_CI_TOKEN, MB_CORTEX_OPERATOR_EMAIL, MB_CORTEX_OPERATOR_PASSWORD — режим с cortex
//   MB_DEV_USERS       режим заглушки: пользователи, которым заглушка разрешает работу, по умолчанию user:1,user:2
//   MB_GATEWAY_PORT    порт шлюза, по умолчанию 18443 (адрес клиента: ws://127.0.0.1:18443/v1/connect)
//   MB_KAFKA_BROKERS   шина для событий cortex (device.revoked и др.), по умолчанию 127.0.0.1:19092
import { BUILTIN_DESCRIPTORS, S3BlobStore } from "@megabrain/activities";
import { TokenVerifier } from "@megabrain/auth";
import { startStub } from "@megabrain/cortex-stub";
import { CortexSpaceAccess, followDeviceRevocations, SpaceFiles, startGateway, TemporalRuntime } from "@megabrain/gateway";
import { harnessWorkflowId } from "@megabrain/workflows";
import { DeviceRevocations, SpacePresenceRegistry, StreamHub } from "@megabrain/stream";
import { buildSpaceServer, migrate as migrateSpace, ObjectStore, SpaceDb } from "@megabrain/space";
import { startCortexEventsConsumer } from "../dist/cortex-events.js";
import { createRuntime } from "../dist/runtime.js";

const cortexUrl = process.env.MB_CORTEX_URL ?? "http://127.0.0.1:3100";
const users = (process.env.MB_DEV_USERS ?? "user:1,user:2").split(",").map((s) => s.trim()).filter(Boolean);
const port = Number(process.env.MB_GATEWAY_PORT ?? 18443);
const brokers = (process.env.MB_KAFKA_BROKERS ?? "127.0.0.1:19092").split(",").filter(Boolean);
if (!process.env.DEEPSEEK_API_KEY) throw new Error("DEEPSEEK_API_KEY is required (megabrain-core/.env.local)");

const runtimeToken = process.env.MB_CORTEX_RUNTIME_TOKEN;
const real = Boolean(runtimeToken);
const stub = real
  ? undefined
  : await startStub((c) => {
      const template = c.users["user:42"];
      if (!template) throw new Error("stub fixture has no user:42");
      for (const u of users) c.users[u] = { ...template, email: `${u.replace(":", "-")}@acme.local`, phone: null };
      for (const a of Object.values(c.agents)) for (const v of Object.values(a.versions)) v.model = { provider: "deepseek", id: "deepseek-flash", reasoning: "low" };
    });

const s3 = { endpoint: "http://127.0.0.1:18333", bucket: "megabrain", accessKeyId: "megabrain", secretAccessKey: "megabrain-dev-secret" };
const blobs = new S3BlobStore({ bucket: s3.bucket, config: { endpoint: s3.endpoint, credentials: { accessKeyId: s3.accessKeyId, secretAccessKey: s3.secretAccessKey } } });
const HARNESS_INSTRUCTIONS =
  "Ты персональный помощник сотрудника компании. Отвечай по-русски, кратко и по делу. Просьбы следить за страницей оформляй через create_watch. " +
  "Для вопросов о заказах, складе, кадрах и продажах используй инструменты баз данных: сначала посмотри схему (список таблиц), потом запрашивай данные. " +
  "Создание заказа — только по явной просьбе пользователя.";
if (!real) await blobs.putText("blob://specs/harness/1/instructions.md", HARNESS_INSTRUCTIONS);

// Режим cortex: MCP-обработчики runtime создаются по списку открытых подключений cortex на момент старта
// (новое подключение в консоли — перезапуск стека).
const mcpConnections = real ? await cortexConnections() : [];
if (real) console.log(`cortex: mcp connections ${mcpConnections.join(", ") || "none"}`);

// Пространство пользователя (Space-сервис): без него space.read, space.save_artifact и вложения недоступны агентам.
// Учётные записи базы — стендовые (infra/stand), те же, что в интеграционных тестах.
await migrateSpace(process.env.MB_SPACE_ADMIN_DB ?? "postgres://temporal:temporal@127.0.0.1:15432/megabrain");
const space = buildSpaceServer({
  db: new SpaceDb(process.env.MB_SPACE_DB ?? "postgres://megabrain_space:megabrain_space@127.0.0.1:15432/megabrain"),
  objects: new ObjectStore({ bucket: s3.bucket, config: { endpoint: s3.endpoint, credentials: { accessKeyId: s3.accessKeyId, secretAccessKey: s3.secretAccessKey } } }),
  verifier: new TokenVerifier({ cortexUrl: stub ? stub.baseUrl : cortexUrl }),
  technicalTokens: [stub ? stub.technicalToken : runtimeToken!],
});
await space.listen({ port: Number(process.env.MB_SPACE_PORT ?? 18480), host: "127.0.0.1" });
const spaceUrl = `http://127.0.0.1:${Number(process.env.MB_SPACE_PORT ?? 18480)}`;
console.log(`space: ${spaceUrl}`);

const rt = await createRuntime({
  temporalAddress: "127.0.0.1:7233",
  namespace: "acme",
  buildId: "dev",
  redisUrl: "redis://127.0.0.1:16379",
  cortexUrl: stub ? stub.baseUrl : cortexUrl,
  cortexToken: stub ? stub.technicalToken : runtimeToken!,
  technicalToken: stub ? stub.technicalToken : runtimeToken!,
  s3,
  vault: { address: "http://127.0.0.1:18200", token: "dev-root" },
  deepseek: { apiKey: process.env.DEEPSEEK_API_KEY },
  mcpConnections,
  harnessTaskQueue: "harness-dev",
  farmTaskQueue: "farm-dev",
  unversioned: true,
  smtp: { host: "127.0.0.1", port: 11025, from: "megabrain@example.com" },
  spaceUrl,
});
void rt.run();

if (real) await bootstrapCortex();

// Режим cortex: подготовку пользователя при входе запускает сам cortex (CORTEX_PROVISION_TASK_QUEUE=harness-dev).
for (const u of real ? [] : users) {
  await rt.client.workflow.execute("provisionUserWorkflow", {
    taskQueue: "harness-dev",
    workflowId: `provision/acme/${u}/dev-${Date.now()}`,
    args: [{ tenant: "acme", userId: u }],
  });
}

const revocations = new DeviceRevocations(rt.redis);
const events = await startCortexEventsConsumer(brokers, { client: rt.client, redis: rt.redis, revocations, notifications: rt.notifications }, "megabrain-core-dev-stack").catch((e: Error) => {
  console.warn(`events consumer not started: ${e.message}`);
  return undefined;
});

const spaceAccess = new CortexSpaceAccess(rt.cortex, rt.redis);
const spacePresence = new SpacePresenceRegistry(rt.redis);

const gw = await startGateway({
  runtime: new TemporalRuntime(rt.client, { spaceTaskQueue: "harness-dev" }),
  hub: new StreamHub(rt.stream, 200),
  presence: rt.presence,
  spacePresence,
  spaceAccess,
  bridge: rt.bridge,
  revocations,
  verifier: new TokenVerifier({ cortexUrl }),
  gatewayId: "gw-dev",
  // Файлы пространства в клиенте: вызовы Space с токеном harness'а владельца или spaceToken участника.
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

// Отзыв устройств и доступа к Space в cortex: потребитель событий публикует в Redis, шлюз реагирует.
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
  await events?.close();
  await rt.shutdown();
  await stub?.close();
  process.exit(0);
};
process.once("SIGTERM", () => void stop());
process.once("SIGINT", () => void stop());

/**
 * Подготовка настоящего cortex к работе со стеком: реестр встроенных инструментов, их классы риска,
 * права ролей на harness и опубликованная версия harness с инструментами баз данных.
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
  // 1. Реестр встроенных инструментов (так релиз воркеров регистрирует их в жизни) и классы риска.
  const queueOf: Record<string, "web-fetch" | "docs" | "space"> = { "web.fetch": "web-fetch", "doc.parse": "docs" };
  await call("POST", "/internal/v1/tools", runtimeToken!, {
    release: "dev",
    tools: Object.entries(BUILTIN_DESCRIPTORS).map(([name, d]) => ({ name, version: 1, queue: queueOf[name] ?? "space", description: d.description })),
  });
  const login = await fetch(`${cortexUrl}/api/v1/auth/email/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: env("MB_CORTEX_OPERATOR_EMAIL"), password: env("MB_CORTEX_OPERATOR_PASSWORD") }),
  });
  if (!login.ok) throw new Error(`cortex operator login: ${login.status}`);
  const { token: admin, user } = (await login.json()) as { token: string; user: { id: number } };
  const risk: Record<string, string> = { "web.fetch": "read", "doc.parse": "read", "space.read": "read", "space.save_artifact": "write", "space.delete": "irreversible" };
  const registry = await call<{ data: { name: string; version: number; riskClass: string | null }[] }>("GET", "/api/v1/admin/tools?limit=200", admin);
  for (const t of registry.data)
    if (!t.riskClass && risk[t.name]) await call("PUT", `/api/v1/tools/${t.name}/${t.version}/risk-class`, admin, { riskClass: risk[t.name] });

  // 2. Права ролей: запуск harness — сотрудникам и оператору; оператору — публикация harness и полный доступ к базам
  //    (автор спеки должен иметь право на каждый инструмент подключения из неё).
  const roles = (await call<{ data: { id: number; name: string }[] }>("GET", "/api/v1/admin/roles?limit=200", admin)).data;
  const roleId = (name: string) => roles.find((r) => r.name === name)?.id;
  const addGrants = async (name: string, add: string[]) => {
    const id = roleId(name);
    if (!id) return;
    const { permissions } = await call<{ permissions: string[] }>("GET", `/api/v1/roles/${id}/grants`, admin);
    const next = [...new Set([...permissions, ...add])];
    if (next.length !== permissions.length) await call("PUT", `/api/v1/roles/${id}/grants`, admin, { permissions: next });
  };
  await addGrants("superuser", ["agent:run:harness", "agent:publish:harness"]);
  await addGrants("employee", ["agent:run:harness"]);
  const dbs = await call<{ databases: { id: string; status: string; tools: { name: string; riskClass: string | null }[] }[] }>("GET", "/api/v1/admin/databases", admin);
  const open = dbs.databases.filter((d) => d.status === "open");
  const su = roleId("superuser");
  if (open.length && su) await call("PUT", "/api/v1/admin/databases/access", admin, { connectionIds: open.map((d) => d.id), roleIds: [su], mode: "full" });

  // 3. Harness: загрузка из CI и публикация оператором (владельцем версии).
  const h = await fetch(`${cortexUrl}/internal/v1/agents/harness`, { headers: { authorization: `Bearer ${runtimeToken}` } });
  const current = h.ok ? ((await h.json()) as { currentVersion: number | null }).currentVersion : null;
  if (current && process.env.MB_DEV_REPUBLISH !== "1") console.log(`cortex: harness v${current} already published`);
  else await publishHarness();

  // 4. Cortex запускает подготовку при заведении пользователя и первом входе через SSO; персональные агенты,
  //    завершённые прежним стеком, поднимаются заново здесь (подготовка идемпотентна).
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
    model: { provider: "deepseek", id: "deepseek-flash", reasoning: "low" },
    instructions: "blob://specs/harness/1/instructions.md",
    skills: [],
    tools: [...Object.keys(BUILTIN_DESCRIPTORS).map((n) => ({ ref: `registry:${n}@1` })), ...dbTools.filter((t) => t.allow.length)],
    limits: { maxSteps: 30, maxTokens: 200000, timeout: "10m" },
    capabilities: { canCreateWatch: true, canRunAgents: [] },
  };
  const up = await call<{ agentId: string; version: number }>("POST", "/internal/v1/agents/versions", env("MB_CORTEX_CI_TOKEN"), { spec });
  await blobs.putText(`blob://specs/harness/${up.version}/instructions.md`, HARNESS_INSTRUCTIONS);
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

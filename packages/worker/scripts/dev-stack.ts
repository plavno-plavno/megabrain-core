// Стек core для ручной проверки с десктоп-клиентом на стенде: шлюз + исполняющий процесс в одном процессе.
// Сессионные токены шлюз проверяет по ключам настоящего megabrain-cortex; агенты, права и токены полномочий
// пока выдаёт заглушка cortex (внутренний API runtime в cortex — группы 4–8). Модель — DeepSeek.
//
// Запуск после `pnpm build` (из packages/worker):
//   node --env-file=../../.env.local --experimental-strip-types scripts/dev-stack.ts
// Окружение (всё необязательно):
//   MB_CORTEX_URL      настоящий cortex, по умолчанию http://127.0.0.1:3100
//   MB_DEV_USERS       пользователи cortex, которым заглушка разрешает работу, по умолчанию user:1,user:2
//   MB_GATEWAY_PORT    порт шлюза, по умолчанию 18443 (адрес клиента: ws://127.0.0.1:18443/v1/connect)
//   MB_KAFKA_BROKERS   шина для событий cortex (device.revoked и др.), по умолчанию 127.0.0.1:19092
import { S3BlobStore } from "@megabrain/activities";
import { TokenVerifier } from "@megabrain/auth";
import { startStub } from "@megabrain/cortex-stub";
import { startGateway, TemporalRuntime } from "@megabrain/gateway";
import { DEVICE_REVOKED_CHANNEL, DeviceRevocations, StreamHub } from "@megabrain/stream";
import { startCortexEventsConsumer } from "../dist/cortex-events.js";
import { createRuntime } from "../dist/runtime.js";

const cortexUrl = process.env.MB_CORTEX_URL ?? "http://127.0.0.1:3100";
const users = (process.env.MB_DEV_USERS ?? "user:1,user:2").split(",").map((s) => s.trim()).filter(Boolean);
const port = Number(process.env.MB_GATEWAY_PORT ?? 18443);
const brokers = (process.env.MB_KAFKA_BROKERS ?? "127.0.0.1:19092").split(",").filter(Boolean);
if (!process.env.DEEPSEEK_API_KEY) throw new Error("DEEPSEEK_API_KEY is required (megabrain-core/.env.local)");

const stub = await startStub((c) => {
  const template = c.users["user:42"];
  if (!template) throw new Error("stub fixture has no user:42");
  for (const u of users) c.users[u] = { ...template, email: `${u.replace(":", "-")}@acme.local`, phone: null };
  for (const a of Object.values(c.agents)) for (const v of Object.values(a.versions)) v.model = { provider: "deepseek", id: "deepseek-flash", reasoning: "low" };
});

const s3 = { endpoint: "http://127.0.0.1:18333", bucket: "megabrain", accessKeyId: "megabrain", secretAccessKey: "megabrain-dev-secret" };
const blobs = new S3BlobStore({ bucket: s3.bucket, config: { endpoint: s3.endpoint, credentials: { accessKeyId: s3.accessKeyId, secretAccessKey: s3.secretAccessKey } } });
await blobs.putText(
  "blob://specs/harness/1/instructions.md",
  "Ты персональный помощник сотрудника компании. Отвечай по-русски, кратко и по делу. Просьбы следить за страницей оформляй через create_watch.",
);

const rt = await createRuntime({
  temporalAddress: "127.0.0.1:7233",
  namespace: "acme",
  buildId: "dev",
  redisUrl: "redis://127.0.0.1:16379",
  cortexUrl: stub.baseUrl,
  cortexToken: stub.technicalToken,
  technicalToken: stub.technicalToken,
  s3,
  vault: { address: "http://127.0.0.1:18200", token: "dev-root" },
  deepseek: { apiKey: process.env.DEEPSEEK_API_KEY },
  mcpConnections: [],
  harnessTaskQueue: "harness-dev",
  farmTaskQueue: "farm-dev",
  unversioned: true,
  smtp: { host: "127.0.0.1", port: 11025, from: "megabrain@example.com" },
});
void rt.run();

for (const u of users) {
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

const gw = await startGateway({
  runtime: new TemporalRuntime(rt.client),
  hub: new StreamHub(rt.stream, 200),
  presence: rt.presence,
  bridge: rt.bridge,
  revocations,
  verifier: new TokenVerifier({ cortexUrl }),
  gatewayId: "gw-dev",
  port,
  path: "/v1/connect",
  async subscribeDeviceCalls(deviceId, onCall) {
    const sub = rt.redis.duplicate();
    await sub.subscribe(rt.bridge.channel(deviceId));
    sub.on("message", (_c: string, m: string) => onCall(JSON.parse(m)));
    return () => sub.disconnect();
  },
});

// Отзыв устройства в cortex: потребитель событий публикует в Redis, шлюз закрывает соединения устройства.
const revokedSub = rt.redis.duplicate();
await revokedSub.subscribe(DEVICE_REVOKED_CHANNEL);
revokedSub.on("message", (_c: string, m: string) => {
  const { deviceId, revokedAt } = JSON.parse(m) as { deviceId: string; revokedAt: number };
  void gw.revokeDevice(deviceId, revokedAt).then((n) => console.log(`device ${deviceId} revoked: closed ${n} connection(s)`));
});

console.log(`gateway: ${gw.url}`);
console.log(`session tokens: ${cortexUrl}/.well-known/jwks.json; users: ${users.join(", ")}; runtime cortex: stub ${stub.baseUrl}`);

let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  revokedSub.disconnect();
  await gw.close();
  await events?.close();
  await rt.shutdown();
  await stub.close();
  process.exit(0);
};
process.once("SIGTERM", () => void stop());
process.once("SIGINT", () => void stop());

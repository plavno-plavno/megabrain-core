// Verifies dev-stack without the desktop client: password login to real cortex, device registration,
// gateway connection, prompt turn, and model response.
//   MB_SMOKE_EMAIL=… MB_SMOKE_PASSWORD=… node --experimental-strip-types scripts/dev-smoke.ts
import { randomUUID } from "node:crypto";
import { openClient } from "@megabrain/gateway";

const cortex = process.env.MB_CORTEX_URL ?? "http://127.0.0.1:3100";
const gateway = process.env.MB_GATEWAY_URL ?? "ws://127.0.0.1:18443/v1/connect";
const email = process.env.MB_SMOKE_EMAIL;
const password = process.env.MB_SMOKE_PASSWORD;
if (!email || !password) throw new Error("MB_SMOKE_EMAIL and MB_SMOKE_PASSWORD are required");

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- cortex responses are read untyped
type Json = Record<string, any>;
const post = async (path: string, body: unknown, token?: string): Promise<Json> => {
  const res = await fetch(new URL(path, cortex), {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as Json;
  if (!res.ok) throw new Error(`${path} ${res.status}: ${JSON.stringify(json)}`);
  return json;
};

const login = await post("/api/v1/auth/email/login", { email, password });
const deviceId = `smoke-${randomUUID()}`;
const reg = await post("/api/v1/me/devices", { deviceId, name: "smoke", platform: "linux" }, login.token as string);
console.log(`device ${reg.device.deviceId}: ${reg.device.status}, policy ${JSON.stringify(reg.policy)}`);

const ws = await openClient(gateway, reg.session.access_token as string);
ws.send({ type: "client.hello", protocol: 1, deviceId, capabilities: [], roots: [] });
ws.send({ type: "stream.resume" });
ws.send({ type: "user.message", clientMessageId: randomUUID(), text: "Привет! Ответь одним словом: как дела?" });
const reply = (await ws.waitFor((m) => m.type === "assistant.message", 120_000)) as { text?: string };
console.log(`assistant: ${reply.text}`);
await ws.close();

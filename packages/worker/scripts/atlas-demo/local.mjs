import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { openClient } from "@megabrain/gateway";
import { cortex, host, http, withOperator } from "../pharma-demo/local.mjs";

export const account = {
  email: "mia@atlas.example",
  password: parseEnv(readFileSync(cortex + ".env", "utf8")).CORTEX_DEMO_EMPLOYEE_PASSWORD,
};
assert(account.password);
export async function withDemo(fn) {
  const { token, user } = await http(host, "/api/v1/auth/email/login", "POST", account);
  const api = (path, method, body) => http(host + "/api/v1", path, method, body, token);
  try {
    return await withDevice(api, user.id, fn);
  } finally {
    await api("/auth/logout", "POST");
  }
}

export async function withDevice(api, uid, fn) {
  const deviceId = "atlas-seed-" + randomUUID();
  let client, device;
  try {
    assert.equal((await api("/me/settings")).language, "en");
    device = await api("/me/devices", "POST", { deviceId, name: "Atlas demo setup", platform: "linux" });
    client = await openClient("ws://127.0.0.1:18443/v1/connect", device.session.access_token);
    client.send({ type: "client.hello", protocol: 1, deviceId, capabilities: [], roots: [] });
    client.send({ type: "stream.resume" });
    async function call(type, body = {}) {
      const requestId = randomUUID();
      client.send({ type, requestId, ...body });
      const result = await client.waitFor(m => m.requestId === requestId, 20000)
        .catch(() => { throw Error("Timeout calling " + type); });
      if (result.type === "error") throw Error(type + " " + result.code + " " + result.message);
      return result;
    }
    return await fn({ api, uid, client, call });
  } finally {
    await client?.close();
    if (device) await withOperator(admin => admin("/devices/" + deviceId + "/revoke", "POST", { reason: "Demo setup complete" }));
  }
}

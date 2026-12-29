// The container only receives a scoped, renewable OpenBao token via a mounted file.
import process from "node:process";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { trustedBase } from "./dist/bao.js";

const env = process.env;
const base = trustedBase(env.MB_VAULT_ADDR);
const tenant = z
  .string()
  .regex(/^[\w-]{1,100}$/)
  .parse(env.MB_TENANT);
const runtime = z
  .object({
    MB_CONNECTORS_DB: z.string().min(1),
    MB_CONNECTORS_TOKEN: z.string().min(32),
    MB_CONNECTORS_INDEX_TOKEN: z.string().min(32),
    MB_CONNECTORS_CORTEX_TOKEN: z.string().min(1),
  })
  .strict();
async function call(path, method = "GET") {
  const response = await globalThis.fetch(base + "/v1/" + path, {
    method,
    headers: { "x-vault-token": env.MB_VAULT_TOKEN },
    redirect: "error",
    signal: globalThis.AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error("vault_unavailable");
  return response.json();
}
async function start() {
  env.MB_VAULT_TOKEN = (await readFile("/run/meridian/token", "utf8")).trim();
  const data = await call("secret/data/meridian-connectors/" + tenant + "/runtime");
  Object.assign(env, runtime.parse(data.data.data));
  globalThis
    .setInterval(async () => {
      try {
        await call("auth/token/renew-self", "POST");
      } catch {
        globalThis.console.error("meridian-connectors: OpenBao renewal failed");
        process.kill(process.pid, "SIGTERM");
      }
    }, 6 * 3600000)
    .unref();
  await import("./dist/main.js");
}
start().catch(() => {
  globalThis.console.error("meridian-connectors: OpenBao bootstrap failed");
  process.exitCode = 1;
});

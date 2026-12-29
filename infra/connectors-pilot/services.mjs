const { fetch, AbortSignal } = globalThis;
import { randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { fileURLToPath, URL } from "node:url";
import { startSpaceEventsConsumer } from "../../packages/worker/dist/context-ingest.js";
import { chatIndexActivity, startChatRelay } from "../../packages/worker/dist/chat-index.js";
const worker = createRequire(new URL("../../packages/worker/package.json", import.meta.url));
const connectors = createRequire(new URL("../../packages/connectors/package.json", import.meta.url));
export const secret = () => randomBytes(32).toString("hex");

export async function prepareDatabase(url, defer) {
  const { Pool } = connectors("pg");
  const pool = new Pool({ connectionString: url });
  defer(() => pool.end());
  const pass = secret();
  await pool.query(await readFile(new URL("../../packages/connectors/schema.sql", import.meta.url), "utf8"));
  await pool.query(`CREATE ROLE pilot_worker LOGIN PASSWORD '${pass}' NOSUPERUSER NOBYPASSRLS;
    GRANT USAGE ON SCHEMA meridian_connectors TO pilot_worker;
    GRANT SELECT,INSERT,UPDATE ON ALL TABLES IN SCHEMA meridian_connectors TO pilot_worker;
    GRANT DELETE ON meridian_connectors.bindings TO pilot_worker;`);
  const runtime = new URL(url);
  runtime.username = "pilot_worker";
  runtime.password = pass;
  return { pool, connection: runtime.href };
}

export async function prepareVault(base, tenant, root) {
  const path = "meridian-connectors/" + tenant;
  const post = async (route, data) => {
    const r = await fetch(base + "/v1/" + route, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      headers: { "X-Vault-Token": root, "content-type": "application/json" },
      body: JSON.stringify(data),
    });
    if (!r.ok) throw new Error("OpenBao " + route + " returned " + r.status);
    return r;
  };
  await post("secret/data/" + path + "/application", { data: { apiId: 1, apiHash: "synthetic" } });
  await post("secret/data/" + path + "/bot", { data: { id: randomUUID(), telegramUser: 711, token: "711:synthetic" } });
  await post("sys/policies/acl/connector-pilot", {
    policy: `
    path "secret/data/${path}/application" { capabilities = ["read"] }
    path "secret/data/${path}/bot" { capabilities = ["read"] }
    path "secret/data/${path}/sessions/*" { capabilities = ["create","update","read"] }
    path "secret/metadata/${path}/sessions/*" { capabilities = ["delete"] }`,
  });
  const response = await post("auth/token/create", {
    policies: ["connector-pilot"],
    ttl: "10m",
    no_default_policy: true,
  });
  return {
    token: (await response.json()).auth.client_token,
    async keyStatus(id) {
      const r = await fetch(base + "/v1/secret/metadata/" + path + "/sessions/" + id, {
        headers: { "X-Vault-Token": root },
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      });
      await r.body?.cancel();
      return r.status;
    },
  };
}

export async function withPipeline(tenant, broker, run) {
  const { TestWorkflowEnvironment } = worker("@temporalio/testing");
  const { Worker, Runtime, DefaultLogger } = worker("@temporalio/worker");
  Runtime.install({ logger: new DefaultLogger("ERROR") });
  const env = await TestWorkflowEnvironment.createLocal();
  const taskQueue = "pilot-" + tenant;
  let consumer, relay;
  try {
    const opts = { connection: env.nativeConnection, namespace: env.namespace };
    const wf = await Worker.create({
      ...opts,
      taskQueue,
      workflowsPath: fileURLToPath(new URL("../../packages/workflows/dist/workflows/index.js", import.meta.url)),
    });
    const space = await Worker.create({
      ...opts,
      taskQueue: "tools-space",
      activities: {
        indexChat: chatIndexActivity(tenant, async () => undefined),
      },
    });
    consumer = await startSpaceEventsConsumer([broker], { client: env.client, taskQueue }, taskQueue);
    await wf.runUntil(() =>
      space.runUntil(async () => {
        relay = startChatRelay(tenant, [broker]);
        try {
          await run();
        } finally {
          await relay.close();
        }
      }),
    );
  } finally {
    try {
      await consumer?.close();
    } finally {
      await env.teardown();
    }
  }
}

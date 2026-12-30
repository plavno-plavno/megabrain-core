// One-shot local acceptance run. Real read-only snapshots, isolated Temporal queue,
// local role fixtures, capture-only delivery. No user Jobs or external notifications.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath, URL } from "node:url";
import { resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import process from "node:process";
import { z } from "zod";
import { Client, Connection } from "@temporalio/client";
import { DefaultLogger, NativeConnection, Runtime, Worker } from "@temporalio/worker";
import { Bindings, compileTask, createToolActivities, mcpTool, recurringActivities, startTestMcpServer } from "@megabrain/activities";

const { CORTEX_OPERATOR_EMAIL: email, CORTEX_OPERATOR_PASSWORD: password, EVAL_PROVIDER: provider, EVAL_MODEL: id } = process.env;
assert(email && password && provider && id, "Supply local Cortex operator settings and EVAL_PROVIDER / EVAL_MODEL");
const workspace = resolve(process.argv[2] ?? ".");
const branch = "explore/recurring-agent-tasks";
const queue = "jobs-pilot-" + randomUUID();
const namespace = "acme";
const address = "127.0.0.1:7233";
const local = (port, path, options) =>
  globalThis.fetch("http://127.0.0.1:" + port + path, { ...options, redirect: "error", signal: globalThis.AbortSignal.timeout(8000) });

async function snapshot() {
  const repos = ["core", "cortex", "client"].map((name) => {
    const cwd = resolve(workspace, "megabrain-" + name + "-recurring-tasks");
    const git = (...args) =>
      execFileSync("git", args, {
        cwd,
        timeout: 15000,
        encoding: "utf8",
        env: { PATH: process.env.PATH, HOME: process.env.HOME, GIT_TERMINAL_PROMPT: "0" },
      }).trim();
    assert.equal(git("branch", "--show-current"), branch);
    const head = git("rev-parse", "HEAD");
    const remote = git("ls-remote", "--exit-code", "origin", "refs/heads/" + branch).split(/\s/)[0];
    return { name, head, remote, match: head === remote };
  });
  const services = {};
  for (const [name, port, path] of [
    ["gateway", 18443, "/healthz"],
    ["spaces", 18480, "/healthz"],
    ["cortex", 3100, "/docs"],
    ["admin", 3200, "/"],
    ["lab", 18771, "/"],
  ]) {
    services[name] = await local(port, path)
      .then(async (r) => {
        await r.body?.cancel();
        return r.status;
      })
      .catch(() => 0);
  }
  const login = await local(3100, "/api/v1/auth/email/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  assert(login.ok, "Local login failed");
  const { token } = await login.json();
  const headers = { authorization: "Bearer " + token };
  const get = async (path) => {
    const r = await local(3100, "/api/v1/me/" + path, { headers });
    assert(r.ok, "Cortex snapshot failed: " + r.status);
    return r.json();
  };
  try {
    const rows = [];
    for (let page = 0; ; page++) {
      const batch = await get("tasks?page=" + page);
      rows.push(...batch);
      if (batch.length < 100) break;
    }
    assert.equal(new Set(rows.map((r) => r.id)).size, rows.length, "Job list changed during paging. Repeat the pilot.");
    const jobs = {
      total: rows.length,
      failed: rows.filter((r) => r.status === "failed").length,
      stale: rows.filter((r) => r.stale).length,
      approvals: rows.filter((r) => r.status === "waiting_approval").length,
    };
    const { effectiveLimit, used, remaining, resetsAt } = (await get("quotas")).session;
    assert([effectiveLimit, used, remaining].every(Number.isSafeInteger), "A finite session quota is required");
    return { asOf: new Date().toISOString(), repos, services, jobs, quota: { effectiveLimit, used, remaining, resetsAt } };
  } finally {
    const logout = await local(3100, "/api/v1/auth/logout", { method: "POST", headers });
    assert(logout.ok, "Could not close the pilot session");
  }
}

const evidence = await snapshot();
const up = Object.values(evidence.services).filter((s) => s === 200).length;
const records = {
  publication: { value: evidence.repos.map((r) => r.name + "=" + (r.match ? "synced" : "different")).join(", ") },
  availability: { value: JSON.stringify({ http200: up, total: Object.keys(evidence.services).length }) },
  incidents: { value: JSON.stringify(evidence.jobs) },
  quota: { effectiveLimit: evidence.quota.effectiveLimit, used: evidence.quota.used },
};
const cases = [
  { title: "Release branch sync", source: "publication", action: { kind: "notify", message: "Local vs origin: {value}" } },
  {
    title: "Operations handover",
    source: "availability",
    action: {
      kind: "analyze",
      maxCalls: 2,
      additionalSource: { name: "incidents", object: "snapshot" },
      instruction:
        "Draft a concise English handover. In order, give HTTP endpoints responding successfully out of total, total jobs, failed jobs, stale jobs and pending approvals. State all counts in digits, including zero. Do not infer overall health.",
      review: {
        executor: { agentId: "reviewer", version: 1 },
        instruction:
          "Return one sentence using this format with counts in digits: X/Y endpoints responded successfully, N jobs, A failed, B stale, C pending approvals. Preserve zero counts. Set notify=true.",
      },
    },
  },
  {
    title: "Session token budget",
    source: "quota",
    formula: "(effectiveLimit - used + abs(effectiveLimit - used)) / 2",
    action: { kind: "notify", message: "Remaining session tokens: {value}" },
  },
];
const bindings = Bindings.parse(
  Object.fromEntries(
    Object.keys(records).map((name) => [
      name,
      {
        read: "mcp:pilot/" + name,
        field: "value",
        description: name,
        ...(name === "quota" ? { variables: ["effectiveLimit", "used"] } : {}),
      },
    ]),
  ),
);
const grant = {
  claims: { agent: { version: 1 }, limits: { maxTokens: 1000 } },
  allows: (key) => Object.values(bindings).some((b) => b.read === key),
  tool: (key) => (grant.allows(key) ? { risk: "read", approval: "never" } : undefined),
};
const permissions = { authorize: async () => grant, get: async () => grant };
const cleanup = [];
Runtime.install({ logger: new DefaultLogger("ERROR") });
async function pilot() {
  const secret = randomUUID();
  const endpoint = await startTestMcpServer(secret, (server) => {
    for (const [name, record] of Object.entries(records)) {
      server.registerTool(name, { inputSchema: { id: z.literal("snapshot") }, annotations: { readOnlyHint: true } }, async () => ({
        content: [],
        structuredContent: record,
      }));
    }
  });
  cleanup.push(() => endpoint.close());
  const handler = mcpTool({
    connectionId: "mcp:pilot",
    connections: async (id) => ({
      id,
      url: endpoint.url,
      status: "open",
      transport: "streamable-http",
      auth: { mode: "service_account", secretRef: "pilot" },
    }),
    secrets: { read: async () => secret },
  });
  cleanup.push(() => handler.close());
  const connection = await Connection.connect({ address, connectTimeout: "5s" });
  cleanup.push(() => connection.close());
  const client = new Client({ namespace, connection });
  const native = await NativeConnection.connect({ address });
  cleanup.push(() => native.close());
  const reports = new Map(),
    messages = new Map();
  const activities = recurringActivities({
    bindings,
    permissions,
    client,
    queue,
    execute: createToolActivities({ handlers: [handler], permissions, blobs: {} }).executeTool,
    specs: { getForStart: async () => ({ model: { provider, id }, capabilities: { canRunAgents: ["reviewer"], canCreateWatch: true } }) },
    blobs: { getText: async () => "Review the operations handover for omissions." },
    cortex: {
      listAvailableAgents: async () => ({ agents: [{ id: "reviewer", title: "Reviewer", version: 1 }] }),
      reportUsage: async () => ({ exhausted: false }),
    },
    model: {
      call: (request) =>
        client.workflow.execute("evaluateTaskRequest", {
          taskQueue: queue,
          workflowId: queue + "-" + randomUUID(),
          args: [request],
          workflowExecutionTimeout: "55s",
        }),
    },
    registry: async (path, r) => {
      assert.equal(path, "report");
      reports.set(r.id, r);
    },
    notify: async (n) => {
      const key = n.notificationId.split("#")[0];
      messages.set(key, [...(messages.get(key) ?? []), n.body]);
    },
  });
  for (const [taskQueue, options] of [
    [queue, { workflowsPath: fileURLToPath(new URL("../../workflows/src/testing/transfer-stand.ts", import.meta.url)) }],
    [queue + "-recurring", { activities }],
  ]) {
    const worker = await Worker.create({ taskQueue, namespace, connection: native, ...options });
    const run = worker.run();
    cleanup.push(async () => {
      if (worker.getState() === "RUNNING") worker.shutdown();
      await run;
    });
  }
  const results = [];
  for (const { source, ...test } of cases) {
    const ctx = { userId: "pilot", agentId: "operator", tenant: "pilot", idempotencyKey: randomUUID() };
    const plan = compileTask(
      {
        ...test,
        trigger: { kind: "event", fallbackMinutes: 15 },
        context: "none",
        source: { name: source, object: "snapshot" },
        finish: "repeat",
        expiresAt: new Date(Date.now() + 600000).toISOString(),
      },
      ctx,
      grant,
      bindings,
      Date.now(),
    );
    const task = await client.workflow.start("recurringTaskWorkflow", {
      taskQueue: queue,
      workflowId: plan.id,
      args: [plan],
      workflowExecutionTimeout: "180s",
    });
    const until = async (checks) => {
      const deadline = Date.now() + 125000;
      while (Date.now() < deadline) {
        const r = reports.get(plan.id);
        if (r?.fault) throw Error(test.title + " failed: " + r.fault);
        if (r?.checks === checks && r.status === "waiting") return r;
        await wait(100);
      }
      throw Error("Timeout: " + test.title);
    };
    try {
      const first = await until(1);
      assert.equal(first.matches, 1);
      assert.equal(first.calls, source === "availability" ? 2 : 0);
      await task.signal("taskEvent", "same-snapshot");
      const second = await until(2);
      assert.equal(second.calls, first.calls);
      assert.equal(second.skipped, 1);
      assert.equal(messages.get(plan.id)?.length, 1);
      const message = messages.get(plan.id)[0];
      if (source === "availability") {
        const { total, failed, stale, approvals } = evidence.jobs;
        assert.deepEqual(
          message.match(/\d+/g)?.map(Number),
          [up, Object.keys(evidence.services).length, total, failed, stale, approvals],
          message,
        );
        assert.deepEqual(
          first.steps.map((s) => s.name),
          ["availability", "incidents", "operator", "reviewer"],
        );
      }
      if (source === "quota") assert.equal(message, "Remaining session tokens: " + evidence.quota.remaining);
      if (source === "publication") assert.equal(message, "Local vs origin: " + records.publication.value);
      results.push({
        title: test.title,
        id: plan.id,
        message,
        steps: first.steps,
        calls: second.calls,
        tokens: second.tokens,
        checks: second.checks,
        skipped: second.skipped,
        deliveries: second.matches,
      });
      await task.signal("taskControl", "cancel", second.revision);
      assert.equal((await task.result()).status, "cancelled");
    } catch (error) {
      await task.terminate("Stop isolated pilot").catch(() => {});
      throw error;
    }
  }
  return results;
}
try {
  const results = await pilot();
  process.stdout.write(JSON.stringify({ evidence, results }, null, 2) + "\n");
} finally {
  for (const close of cleanup.reverse()) await close();
}

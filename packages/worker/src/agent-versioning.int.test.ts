import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Client, Connection, type WorkflowHandle } from "@temporalio/client";
import { NativeConnection, Worker } from "@temporalio/worker";
import { snapshotQuery, toolTaskQueue, userMessageSignal, wakeSignal, type RunActivities, type ModelActivities } from "@megabrain/workflows";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWorkflowWorker } from "./create-worker.js";
import { countRunningOnVersion, setCurrentDeploymentVersion, waitForDeploymentVersion } from "./deployment-admin.js";

// Task 7.5a on the test bench: harness is pinned to a version and switches to a new one only at Continue-As-New
// (via alarm) with the same conversation; a farm run finishes on its original version.
const address = process.env.TEMPORAL_ADDRESS ?? "127.0.0.1:7233";
const namespace = process.env.MB_TENANT ?? "acme";

const run: RunActivities = {
  async prepareRun(i) {
    return {
      agent: { id: i.agentId, version: i.version },
      model: { provider: "fake", id: "fake" },
      system: "test",
      tools: [],
      limits: { maxSteps: 5, maxTokens: 100_000, timeoutMs: 600_000 },
    };
  },
  async reportRunUsage() {
    return null;
  },
  async turnTools() {
    return [];
  },
  async publishStream() {},
  async storeTranscript() {
    return "blob://none";
  },
  async loadTranscript() {
    return [];
  },
  async currentAgentVersion() {
    return null;
  },
  async finishRun() {},
  async confirmUpload() {
    return {};
  },
};
let modelDelayMs = 0;
const model: ModelActivities = {
  async callModel(input) {
    if (modelDelayMs) await delay(modelDelayMs);
    const last = input.request.messages.at(-1);
    return { text: `ответ: ${last && "content" in last ? last.content : ""}`, toolCalls: [], finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
  },
};

async function buildIdOf(h: WorkflowHandle): Promise<string | undefined> {
  const d = await h.describe();
  return d.raw.workflowExecutionInfo?.versioningInfo?.deploymentVersion?.buildId ?? undefined;
}

async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 60_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (ok(v)) return v;
    if (Date.now() > deadline) throw new Error(`timeout, last ${JSON.stringify(v)}`);
    await delay(300);
  }
}

describe("agent-workflow: Обновление кода долгоживущих workflow (стенд)", () => {
  let native: NativeConnection;
  let client: Client;
  beforeAll(async () => {
    native = await NativeConnection.connect({ address });
    client = new Client({ connection: await Connection.connect({ address }), namespace });
  });
  afterAll(async () => {
    await client.connection.close();
    await native.close();
  });

  it("agent-workflow: Переход в точке переноса, Выкат новой версии во время хода и вывод старой версии — тот же диалог на новой версии", async () => {
    const tag = randomUUID().slice(0, 8);
    const deploymentName = `test-agent-${tag}`;
    const taskQueue = `test-agent-${tag}`;
    const common = { connection: native, namespace, role: "harness" as const, deploymentName, taskQueue };
    const w1 = await createWorkflowWorker({ ...common, buildId: "v1" });
    const w2 = await createWorkflowWorker({ ...common, buildId: "v2" });
    const sys = await Worker.create({ connection: native, namespace, taskQueue: toolTaskQueue("system"), activities: run });
    const llm = await Worker.create({ connection: native, namespace, taskQueue: toolTaskQueue("llm"), activities: model });

    await sys.runUntil(() =>
      llm.runUntil(() =>
        w1.runUntil(() =>
          w2.runUntil(async () => {
            await waitForDeploymentVersion(client, namespace, { deploymentName, buildId: "v1" });
            await setCurrentDeploymentVersion(client, namespace, { deploymentName, buildId: "v1" });
            const workflowId = `harness/acme/user:ver-${tag}`;
            const h = await client.workflow.start("agentWorkflow", {
              taskQueue,
              workflowId,
              args: [{ runId: `run-${tag}`, kind: "harness", tenant: "acme", userId: "user:42", agentId: "harness", agentVersion: 1 }],
            });
            await h.signal(userMessageSignal, { clientMessageId: "m1", text: "до выката" });
            await until(() => h.query(snapshotQuery), (s) => s.messages.length === 2);
            expect(await buildIdOf(h)).toBe("v1");

            // Rollout mid-turn: slow model, v2 becomes current — the turn finishes on v1.
            modelDelayMs = 1_500;
            await h.signal(userMessageSignal, { clientMessageId: "m2", text: "во время выката" });
            await delay(300);
            await waitForDeploymentVersion(client, namespace, { deploymentName, buildId: "v2" });
            await setCurrentDeploymentVersion(client, namespace, { deploymentName, buildId: "v2" });
            await until(() => client.workflow.getHandle(workflowId).query(snapshotQuery), (s) => s.messages.length === 4);
            modelDelayMs = 0;

            // Alarm (if the workflow has not yet transitioned on its own after the turn) — now on v2 with the same conversation.
            await client.workflow.getHandle(workflowId).signal(wakeSignal).catch(() => undefined);
            await until(() => buildIdOf(client.workflow.getHandle(workflowId)), (b) => b === "v2");
            const snap = await until(() => client.workflow.getHandle(workflowId).query(snapshotQuery), (s) => s.ready && s.messages.length === 4);
            expect(snap.messages.filter((m) => m.role === "user").map((m) => (m as { content: string }).content)).toEqual(["до выката", "во время выката"]);
            expect(await until(() => countRunningOnVersion(client, { deploymentName, buildId: "v1" }), (n) => n === 0)).toBe(0);

            // A farm run of the new version starts on v2.
            const farm = await client.workflow.execute("agentWorkflow", {
              taskQueue,
              workflowId: `farm-${tag}`,
              args: [{ runId: `farm-${tag}`, kind: "farm", tenant: "acme", userId: "user:42", agentId: "supplier-monitor", agentVersion: 7, task: "задача" }],
            });
            expect(farm.status).toBe("completed");
            await client.workflow.getHandle(workflowId).terminate("test done");
          }),
        ),
      ),
    );
  }, 180_000);
});

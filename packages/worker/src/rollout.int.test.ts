import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Client, Connection } from "@temporalio/client";
import { NativeConnection } from "@temporalio/worker";
import { addPendingSignal, probeStateQuery, stopSignal, type VersionProbeState } from "@megabrain/workflows";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWorkflowWorker } from "./create-worker.js";
import {
  countRunningOnVersion,
  setCurrentDeploymentVersion,
  waitForDeploymentVersion,
  wakeWorkflowsOnVersion,
} from "./deployment-admin.js";

// Tasks 1.5 and 2.4 on staging: a pinned long-lived workflow moves to a new version
// on Continue-As-New via "wake-up", carries over pending state, and the old version drains.
const address = process.env.TEMPORAL_ADDRESS ?? "127.0.0.1:7233";
const namespace = process.env.MB_TENANT ?? "acme";

async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, timeoutMs = 60_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (ok(v)) return v;
    if (Date.now() > deadline) throw new Error(`condition not met within ${timeoutMs} ms, last value: ${JSON.stringify(v)}`);
    await delay(500);
  }
}

describe("worker: выкат новой версии и вывод старой", () => {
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

  it("спящий закреплённый workflow после будильника переходит на новую версию с ожидающим состоянием", async () => {
    const run = randomUUID().slice(0, 8);
    const deploymentName = `test-harness-${run}`;
    const taskQueue = `test-harness-${run}`;
    const v1 = { deploymentName, buildId: "v1" };
    const v2 = { deploymentName, buildId: "v2" };
    const common = { connection: native, namespace, role: "harness" as const, deploymentName, taskQueue };
    const w1 = await createWorkflowWorker({ ...common, buildId: "v1" });
    const w2 = await createWorkflowWorker({ ...common, buildId: "v2" });

    await w1.runUntil(() =>
      w2.runUntil(async () => {
        await waitForDeploymentVersion(client, namespace, v1);
        await setCurrentDeploymentVersion(client, namespace, v1);
        const handle = await client.workflow.start("versionProbeWorkflow", { taskQueue, workflowId: `probe-${run}`, args: [] });
        await handle.signal(addPendingSignal, "approval-1");
        const before = await until(() => handle.query(probeStateQuery), (s) => s.pending.length === 1);
        expect(before.runs).toEqual(["v1"]);

        // Rollout: the new version becomes current. A sleeping workflow does not learn about it on its own.
        await waitForDeploymentVersion(client, namespace, v2);
        await setCurrentDeploymentVersion(client, namespace, v2);
        await delay(2_000);
        expect(await countRunningOnVersion(client, v1)).toBe(1);

        // Draining the old version: batch wake-up.
        expect(await wakeWorkflowsOnVersion(client, v1)).toBe(1);
        const after = await until(
          () => client.workflow.getHandle(`probe-${run}`).query(probeStateQuery),
          (s: VersionProbeState) => s.runs.length === 2,
        );
        expect(after.runs).toEqual(["v1", "v2"]);
        expect(after.pending).toEqual(["approval-1"]);
        await until(() => countRunningOnVersion(client, v1), (n) => n === 0);

        await client.workflow.getHandle(`probe-${run}`).signal(stopSignal);
      }),
    );
  }, 180_000);
});

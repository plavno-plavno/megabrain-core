import { randomUUID } from "node:crypto";
import { Client, Connection } from "@temporalio/client";
import { NativeConnection } from "@temporalio/worker";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWorkflowWorker } from "./create-worker.js";
import { setCurrentDeploymentVersion, waitForDeploymentVersion } from "./deployment-admin.js";

// Task 1.4 on the stand: two workers with different versions of the same deployment serve their respective workflows.
const address = process.env.TEMPORAL_ADDRESS ?? "127.0.0.1:7233";
const namespace = process.env.MB_TENANT ?? "acme";

describe("worker: версионирование воркеров на стенде", () => {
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

  it("новые workflow идут на текущую версию развёртывания", async () => {
    const run = randomUUID().slice(0, 8);
    const deploymentName = `test-farm-${run}`;
    const taskQueue = `test-farm-${run}`;
    const v1 = { deploymentName, buildId: "v1" };
    const v2 = { deploymentName, buildId: "v2" };
    const w1 = await createWorkflowWorker({ connection: native, namespace, role: "farm", buildId: "v1", deploymentName, taskQueue });
    const w2 = await createWorkflowWorker({ connection: native, namespace, role: "farm", buildId: "v2", deploymentName, taskQueue });

    await Promise.all([
      w1.runUntil(async () => {
        await w2.runUntil(async () => {
          await waitForDeploymentVersion(client, namespace, v1);
          await setCurrentDeploymentVersion(client, namespace, v1);
          const first = await client.workflow.execute("pingWorkflow", { taskQueue, workflowId: `ping-${run}-1`, args: ["one"] });
          expect(first.buildId).toBe("v1");

          await waitForDeploymentVersion(client, namespace, v2);
          await setCurrentDeploymentVersion(client, namespace, v2);
          const second = await client.workflow.execute("pingWorkflow", { taskQueue, workflowId: `ping-${run}-2`, args: ["two"] });
          expect(second.buildId).toBe("v2");
        });
      }),
    ]);
  }, 120_000);
});

import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { TestWorkflowEnvironment } from "@temporalio/testing";
import { Worker } from "@temporalio/worker";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { toolTaskQueue } from "../agent/dispatch.js";
import type { ProvisioningActivities } from "./provision.js";

// Задача 9.2: подготовка пользователя — пространство, затем harness; повтор и сбой между шагами.
describe("harness: подготовка пользователя", () => {
  let env: TestWorkflowEnvironment;
  beforeAll(async () => {
    env = await TestWorkflowEnvironment.createLocal();
  }, 120_000);
  afterAll(async () => env?.teardown());

  it("harness: Сбой между шагами — шаг повторяется, пространство не создаётся дважды", async () => {
    const spaces = new Set<string>();
    let spaceCalls = 0;
    let harnessCalls = 0;
    const acts: ProvisioningActivities = {
      async createUserSpace({ tenant, userId }) {
        spaceCalls += 1;
        const created = !spaces.has(`${tenant}/${userId}`);
        spaces.add(`${tenant}/${userId}`);
        return { created };
      },
      async startHarness({ tenant, userId }) {
        harnessCalls += 1;
        if (harnessCalls === 1) throw new Error("temporal frontend unavailable");
        return { workflowId: `harness/${tenant}/${userId}`, started: harnessCalls === 2 };
      },
    };
    const taskQueue = `prov-${randomUUID().slice(0, 8)}`;
    const wf = await Worker.create({ connection: env.nativeConnection, taskQueue, workflowsPath: fileURLToPath(new URL("./index.ts", import.meta.url)) });
    const aw = await Worker.create({ connection: env.nativeConnection, taskQueue: toolTaskQueue("system"), activities: acts });
    const result = await wf.runUntil(() =>
      aw.runUntil(async () => {
        const first = await env.client.workflow.execute("provisionUserWorkflow", { taskQueue, workflowId: `provision/acme/user:42`, args: [{ tenant: "acme", userId: "user:42" }] });
        const again = await env.client.workflow.execute("provisionUserWorkflow", { taskQueue, workflowId: `provision/acme/user:42/again`, args: [{ tenant: "acme", userId: "user:42" }] });
        return { first, again };
      }),
    );
    expect(result.first).toEqual({ spaceCreated: true, harnessWorkflowId: "harness/acme/user:42", harnessStarted: true });
    expect(result.again.spaceCreated).toBe(false);
    expect(result.again.harnessStarted).toBe(false);
    expect(spaceCalls).toBe(2); // по одному на каждую подготовку: сбой второго шага не повторяет первый
    expect(harnessCalls).toBe(3); // сбой, успех, повторная подготовка
  }, 120_000);
});

import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { setTimeout as wait } from "node:timers/promises";
import { Client, Connection } from "@temporalio/client";
import { NativeConnection, Worker } from "@temporalio/worker";
import type { RecurringActivities, TaskPlan, TaskReport } from "@megabrain/contracts";
import { expect, it } from "vitest";

it("стенд Temporal: напоминание, перезапуск воркера, сбой, восстановление и одобрение", async () => {
  const namespace = "acme",
    taskQueue = "task-test-" + randomUUID();
  const address = "127.0.0.1:7233";
  const connection = await Connection.connect({ address, connectTimeout: "4s" });
  const client = new Client({ connection, namespace });
  const native = await NativeConnection.connect({ address });
  const snapshot = new Map<string, TaskReport>();
  const sent: string[] = [];
  let writes = 0;
  let deliveryAttempts = 0;
  const activities: RecurringActivities = {
    async recordTask(r) {
      snapshot.set(r.id, r);
    },
    async checkTask({ plan, check, approved }) {
      if (plan.trigger.kind === "at") return { message: "Проверить договор" };
      if (plan.trigger.kind === "interval") return { skipped: true };
      if (check === 1) return { fault: "source" };
      if (!approved) return { approval: { hash: "123", destination: "sap", value: "TR-101" } };
      writes++;
      return { message: "Перенос подтверждён" };
    },
    async deliverTask({ plan, message }) {
      if (plan.action.kind === "transfer" && ++deliveryAttempts === 1) throw new Error("simulated delivery outage");
      sent.push(message);
    },
    async taskCalendar() {
      throw new Error("unexpected");
    },
  };
  const start = async () => {
    const workers = await Promise.all([
      Worker.create({ connection: native, namespace, taskQueue, workflowsPath: fileURLToPath(new URL("./recurring.ts", import.meta.url)) }),
      Worker.create({ connection: native, namespace, taskQueue: taskQueue + "-recurring", activities }),
    ]);
    const promises = workers.map((w) => w.run());
    return async () => {
      workers.forEach((w) => w.shutdown());
      await Promise.all(promises);
    };
  };
  let stop = await start();
  const base: TaskPlan = {
    id: "task/acme/" + randomUUID(),
    title: "Тест",
    owner: "user:42",
    tenant: "acme",
    agentId: "harness",
    version: 1,
    context: "none",
    mode: "code",
    finish: "first",
    expiresAt: new Date(Date.now() + 90000).toISOString(),
    trigger: { kind: "event", fallbackMinutes: 10 },
    source: { name: "orders", object: "48291" },
    action: { kind: "transfer", destination: "sap" },
  };
  const launch = (plan: TaskPlan) =>
    client.workflow.start("recurringTaskWorkflow", { workflowId: plan.id, taskQueue, args: [plan], workflowExecutionTimeout: "100s" });
  const until = async (status: string, id = base.id) => {
    for (let i = 0; i < 150; i++) {
      const last = snapshot.get(id);
      if (last?.status === status) return last;
      await wait(100);
    }
    throw new Error("missing " + status + " current " + JSON.stringify(snapshot.get(id)));
  };
  try {
    const intervalId = "task/acme/" + randomUUID();
    const interval = await launch({
      ...base,
      id: intervalId,
      trigger: { kind: "interval", everyMinutes: 10 },
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
      action: { kind: "notify", message: "test" },
      routing: { ownership: "space", destination: "thread", notifications: "attention_only" },
      spaceId: "test",
      threadId: "one",
    });
    for (let i = 0; i < 100 && snapshot.get(intervalId)?.revision !== 3; i++) await wait(50);
    expect(snapshot.get(intervalId)).toMatchObject({ revision: 3, status: "waiting", routing: { destination: "thread" } });
    await interval.signal("taskControl", "reschedule", 2, 8);
    await interval.signal("taskControl", "reschedule", 3, 2);
    await interval.signal("taskControl", "reschedule", 3, 15);
    for (let i = 0; i < 100 && snapshot.get(intervalId)?.revision !== 4; i++) await wait(50);
    expect(snapshot.get(intervalId)).toMatchObject({ trigger: { everyMinutes: 15 }, checks: 1 });
    expect(snapshot.get(intervalId)!.nextAt!).toBeGreaterThan(Date.now() + 14 * 60000);
    await interval.signal("taskControl", "cancel", 4);
    await interval.result();
    const task = await launch(base);
    const bad = await until("failed");
    expect(bad.fault).toBe("source");
    const reminder = await launch({
      ...base,
      id: "task/acme/" + randomUUID(),
      source: undefined,
      trigger: { kind: "at", at: new Date(Date.now() + 2000).toISOString() },
      action: { kind: "notify", message: "Проверить договор" },
    });
    await stop();
    stop = await start();
    await reminder.result();
    await task.signal("taskControl", "restart", bad.revision);
    const ready = await until("waiting_approval");
    expect(ready.approval?.value).toBe("TR-101");
    await task.signal("taskControl", "approve", ready.revision);
    const outage = await until("failed");
    expect(outage.fault).toBe("delivery");
    await task.signal("taskControl", "restart", outage.revision);
    await task.result();
    expect(writes).toBe(1);
    expect(deliveryAttempts).toBe(2);
    const id = "task/acme/" + randomUUID();
    const later = await launch({
      ...base,
      id,
      source: undefined,
      trigger: { kind: "at", at: new Date(Date.now() + 60000).toISOString() },
      action: { kind: "notify", message: "Не доставлять" },
    });
    await later.signal("taskControl", "pause", (await until("waiting", id)).revision);
    await later.signal("taskControl", "resume", (await until("paused", id)).revision);
    await later.signal("taskControl", "cancel", (await until("waiting", id)).revision);
    expect((await later.result()).status).toBe("cancelled");
    expect(sent).toEqual(["Проверить договор", "Перенос подтверждён"]);
  } finally {
    await stop();
    await native.close();
    await connection.close();
  }
});

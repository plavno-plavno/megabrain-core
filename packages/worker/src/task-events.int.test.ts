import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Admin, Producer, stringSerializers } from "@platformatic/kafka";
import { Client, Connection } from "@temporalio/client";
import { NativeConnection, Worker } from "@temporalio/worker";
import { recurringActivities, recurringTools } from "@megabrain/activities";
import type { TaskReport } from "@megabrain/contracts";
import { expect, it } from "vitest";
import { startTaskEvents } from "./task-events.js";

it("Redpanda и Temporal: событие заказа, дедупликация и ежедневная сводка", async () => {
  const tag = randomUUID().slice(0, 12);
  const queue = "rec-" + tag;
  const topic = "mb.in." + tag + ".tasks";
  const bootstrapBrokers = ["127.0.0.1:19092"];
  const admin = new Admin({ bootstrapBrokers, clientId: queue });
  const producer = new Producer({ bootstrapBrokers, clientId: queue, serializers: stringSerializers });
  const address = "127.0.0.1:7233";
  const namespace = "acme";
  const native = await NativeConnection.connect({ address });
  const connection = await Connection.connect({ address });
  const client = new Client({ connection, namespace });
  const latest = new Map<string, TaskReport>();
  const notifications: string[] = [];
  let number: string | null = null;
  const grant = { claims: { agent: { version: 1 } }, tool: () => ({ risk: "read", approval: "never" }) };
  const deps = {
    queue,
    client,
    bindings: { orders: { description: "отгрузка", read: "mcp:erp/get", field: "tracking" } },
    permissions: { authorize: async () => grant, get: async () => grant, refresh: async () => grant },
    specs: { getForStart: async () => ({ capabilities: { canCreateWatch: true } }) },
    execute: async () => ({ ok: true, output: { tracking: number } }),
    registry: async (path: string, r: TaskReport) => {
      if (path === "report") latest.set(r.id, r);
      return [];
    },
    notify: async (n: { body: string }) => {
      notifications.push(n.body);
    },
  };
  const workers = await Promise.all([
    Worker.create({
      connection: native,
      namespace,
      taskQueue: queue,
      workflowsPath: fileURLToPath(new URL("../../workflows/src/recurring.ts", import.meta.url)),
    }),
    Worker.create({ connection: native, namespace, taskQueue: queue + "-recurring", activities: recurringActivities(deps as never) }),
  ]);
  const running = workers.map((w) => w.run());
  const create = recurringTools(deps as never).find((t) => t.name === "create_task")!;
  const launch = async (kind: "event" | "daily") => {
    const task = (await create.execute(
      "create_task",
      {
        title: "Заказ",
        context: "none",
        expiresAt: new Date(Date.now() + 172800000).toISOString(),
        finish: "first",
        trigger: kind === "event" ? { kind, fallbackMinutes: 15 } : { kind, hour: 9, minute: 15, timeZone: "Europe/Minsk" },
        source: kind === "event" ? { name: "orders", object: "48291" } : undefined,
        action: { kind: "notify", message: kind },
      },
      { idempotencyKey: tag + kind, userId: "user:42", tenant: namespace, agentId: "harness" } as never,
    )) as { taskId: string };
    return client.workflow.getHandle(task.taskId);
  };
  let consumer: Awaited<ReturnType<typeof startTaskEvents>> | undefined;
  const until = async (fn: () => boolean) => {
    for (let i = 0; i < 450; i++) {
      if (fn()) return;
      await delay(100);
    }
    throw new Error("timeout " + JSON.stringify([...latest.values()]));
  };
  const handles: ReturnType<typeof client.workflow.getHandle>[] = [];
  let created = false;
  try {
    await admin.createTopics({ topics: [topic], replicas: 1, partitions: 1 });
    created = true;
    const event = await launch("event");
    handles.push(event);
    const daily = await launch("daily");
    handles.push(daily);
    await until(() => latest.get(event.workflowId)?.skipped === 1 && !!latest.get(daily.workflowId)?.nextAt);
    const schedule = client.schedule.getHandle("daily-" + daily.workflowId.replaceAll("/", "-"));
    const next = new Date(latest.get(daily.workflowId)!.nextAt!);
    expect(next.getUTCHours()).toBe(6);
    expect(next.getUTCMinutes()).toBe(15);
    await schedule.trigger();
    await until(() => latest.get(daily.workflowId)?.status === "completed");
    await daily.result();
    number = "TR-22";
    let received = 0;
    consumer = await startTaskEvents(bootstrapBrokers, tag, async (e) => {
      received++;
      await event.signal("taskEvent", e.eventId);
    });
    const sentAt = Date.now();
    const value = JSON.stringify({ name: "orders", object: "48291", eventId: "row-5" });
    await producer.send({ messages: [value, value].map((v) => ({ topic, key: "48291", value: v })) });
    await until(() => received === 2 && latest.get(event.workflowId)?.status === "completed");
    await event.result();
    expect(Date.now() - sentAt).toBeLessThan(20_000);
    expect(latest.get(event.workflowId)?.checks).toBe(2);
    expect(notifications).toEqual(["daily", "event"]);
  } finally {
    await consumer?.close();
    for (const h of handles) {
      await h.terminate("Dispose isolated task test").catch(() => undefined);
      await client.schedule
        .getHandle("daily-" + h.workflowId.replaceAll("/", "-"))
        .delete()
        .catch(() => undefined);
    }
    await producer.close();
    if (created) await admin.deleteTopics({ topics: [topic] });
    await admin.close();
    workers.forEach((w) => w.shutdown());
    await Promise.all(running);
    await connection.close();
    await native.close();
  }
});

import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { TestWorkflowEnvironment } from "@temporalio/testing";
import { Worker } from "@temporalio/worker";
import { expect, it, vi } from "vitest";
import { toolTaskQueue } from "../../workflows/src/agent/dispatch.js";
import { chatIndexActivity, startChatRelay } from "./chat-index.js";
import { startSpaceEventsConsumer } from "./context-ingest.js";

const broker = process.env.MB_CONNECTORS_TEST_BROKER;
it.skipIf(!broker)(
  "relays metadata via isolated Redpanda and Temporal without storing chat text or vectors in history",
  async () => {
    const env = await TestWorkflowEnvironment.createLocal();
    const tenant = randomUUID();
    const event = {
      event: "external_chat.changed",
      scope: "connectors",
      sourceKind: "external_chat",
      tenant,
      id: "71",
      bindingId: randomUUID(),
      generation: 1,
      at: new Date().toISOString(),
    };
    const taskQueue = "chat-test-" + tenant;
    const wf = await Worker.create({
      connection: env.nativeConnection,
      namespace: env.namespace,
      taskQueue,
      workflowsPath: fileURLToPath(new URL("../../workflows/src/workflows/index.ts", import.meta.url)),
    });
    const committed = vi.fn();
    const space = await Worker.create({
      connection: env.nativeConnection,
      namespace: env.namespace,
      taskQueue: toolTaskQueue("space"),
      activities: {
        indexChat: chatIndexActivity(tenant, async (text) => (text === "synthetic-secret" ? [0.43567] : undefined)),
      },
    });
    const consumer = await startSpaceEventsConsumer([broker!], { client: env.client, taskQueue }, taskQueue);
    vi.stubEnv("MB_CONNECTORS_INDEX_TOKEN", "x".repeat(32));
    vi.stubEnv("MB_CONNECTORS_PORT", "19011");
    const http = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (url !== "http://127.0.0.1:19011/internal/chat-index") return http(url, init);
      const payload = JSON.parse(String(init.body));
      if (payload.op === "pending") return Response.json(committed.mock.calls.length ? [] : [event]);
      if (payload.op === "prepare") return Response.json({ text: "synthetic-secret" });
      committed(payload);
      return Response.json({});
    });
    const relay = startChatRelay(tenant, [broker!]);
    try {
      await wf.runUntil(() =>
        space.runUntil(async () => {
          for (let i = 0; i < 80 && !committed.mock.calls.length; i++) await sleep(250);
          expect(committed).toHaveBeenCalledWith({ op: "commit", tenant, event, vector: [0.43567] });
          const handle = env.client.workflow.getHandle("chat-index/" + tenant + "/" + event.bindingId + "/71");
          await handle.result();
          const history = await handle.fetchHistory();
          for (const e of history.events ?? []) {
            const payloads =
              e.workflowExecutionStartedEventAttributes?.input?.payloads ??
              e.activityTaskScheduledEventAttributes?.input?.payloads ??
              e.activityTaskCompletedEventAttributes?.result?.payloads ??
              [];
            for (const p of payloads)
              expect(Buffer.from(p.data ?? []).toString()).not.toMatch(/synthetic-secret|0\.43567/);
          }
        }),
      );
    } finally {
      await relay?.close();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await consumer.close();
      await env.teardown();
    }
  },
  60000,
);

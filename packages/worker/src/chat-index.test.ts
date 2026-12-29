import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { Client } from "@temporalio/client";
import { handleSpaceEvent } from "./context-ingest.js";
import { chatIndexActivity } from "./chat-index.js";

const event = {
  event: "external_chat.changed",
  scope: "connectors",
  tenant: "synthetic",
  sourceKind: "external_chat",
  id: "17",
  bindingId: randomUUID(),
  generation: 1,
  at: new Date().toISOString(),
};
it("passes only typed metadata to Temporal and uses a stable job id on redelivery", async () => {
  const start = vi.fn();
  const deps = { client: { workflow: { start } } as unknown as Client };
  for (const extra of [
    { body: "secret" },
    { text: "private" },
    { author: "user:2" },
    { chatId: 32 },
    { attachment: "secret" },
  ]) {
    expect(await handleSpaceEvent({ ...event, ...extra }, deps)).toEqual({ handled: false });
  }
  expect(start).not.toHaveBeenCalled();
  const first = await handleSpaceEvent(event, deps);
  expect(first.handled).toBe(true);
  start.mockRejectedValueOnce(Object.assign(new Error(), { name: "WorkflowExecutionAlreadyStartedError" }));
  expect(await handleSpaceEvent(event, deps)).toEqual(first);
  expect(start).toHaveBeenCalledWith(
    "ingestChatWorkflow",
    expect.objectContaining({ workflowId: first.workflowId, args: [event] }),
  );
});
it("never embeds stale or foreign events", async () => {
  const embed = vi.fn();
  const fetcher = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ skip: true }) });
  vi.stubGlobal("fetch", fetcher);
  vi.stubEnv("MB_CONNECTORS_INDEX_TOKEN", "x".repeat(32));
  vi.stubEnv("MB_CONNECTORS_PORT", "19011");
  try {
    const run = chatIndexActivity(event.tenant, embed);
    await expect(run({ ...event, tenant: "foreign" })).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
    await run(event);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(embed).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

import { describe, expect, it, vi } from "vitest";
import { SPACE_REVOKED_CHANNEL } from "@megabrain/stream";
import { handleCortexEvent, type CortexEventDeps } from "./cortex-events.js";

function makeEventDeps() {
  const published: Array<{ channel: string; payload: unknown }> = [];
  const signals: Array<{ workflowId: string; reason?: string }> = [];
  const seen = new Set<string>();

  const redis = {
    set: vi.fn(async (key: string) => {
      if (seen.has(key)) return null;
      seen.add(key);
      return "OK";
    }),
    publish: vi.fn(async (channel: string, msg: string) => {
      published.push({ channel, payload: JSON.parse(msg) });
      return 1;
    }),
  };

  const client = {
    workflow: {
      list: vi.fn(() =>
        (async function* () {
          yield { workflowId: "harness/acme/user:7" };
        })(),
      ),
      getHandle: vi.fn((workflowId: string) => ({
        signal: vi.fn(async (_sig: unknown, arg: { reason?: string }) => {
          signals.push({ workflowId, ...(arg?.reason ? { reason: arg.reason } : {}) });
        }),
        cancel: vi.fn(async () => undefined),
      })),
      start: vi.fn(async () => undefined),
    },
  };

  const deps = {
    client,
    redis,
    revocations: { revoke: vi.fn(async () => undefined) },
  } as unknown as CortexEventDeps;

  return { deps, published, signals, client };
}

describe("workspace-search: cortex-events публикация user_disabled на mb:space-revoked", () => {
  it("публикует { kind: 'user_disabled', tenant, spaceId: '*', userId } при user.disabled", async () => {
    const { deps, published, signals } = makeEventDeps();
    const res = await handleCortexEvent(
      {
        id: "evt-user-disabled-1",
        type: "user.disabled",
        time: "2026-12-11T12:00:00.000Z",
        tenant: "acme",
        pv: 9,
        userId: "user:7",
      },
      deps,
    );

    expect(res).toEqual({ handled: true, affected: 1 });
    expect(signals).toEqual([{ workflowId: "harness/acme/user:7", reason: "user disabled" }]);
    expect(published).toEqual([
      {
        channel: SPACE_REVOKED_CHANNEL,
        payload: { kind: "user_disabled", tenant: "acme", spaceId: "*", userId: "user:7" },
      },
    ]);
  });

  it("сбрасывает кэш эмбеддингов и запускает reindexContextWorkflow при llm.embedding_model_changed", async () => {
    const { deps, client } = makeEventDeps();
    const invalidated: number[] = [];
    const res = await handleCortexEvent(
      {
        id: "evt-emb-changed-1",
        type: "llm.embedding_model_changed",
        time: "2026-12-13T00:00:00.000Z",
        tenant: "acme",
        pv: 10,
        enabled: true,
        model: "text-embedding-3-large",
        dimensions: 3072,
        generation: 3,
      },
      {
        ...deps,
        onEmbeddingModelChanged: (ev) => {
          invalidated.push(ev.generation);
        },
      },
    );

    expect(res.handled).toBe(true);
    expect(invalidated).toEqual([3]);
    expect(client.workflow.start).toHaveBeenCalledWith(
      "reindexContextWorkflow",
      expect.objectContaining({
        workflowId: "reindex/acme/gen-3",
        args: [{ tenant: "acme", generation: 3, dimensions: 3072, model: "text-embedding-3-large", concurrency: 4 }],
      }),
    );
  });
});

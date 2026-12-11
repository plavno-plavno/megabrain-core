import { describe, expect, it, vi } from "vitest";
import type { HarnessStarterDeps } from "./harness.js";
import { ensureHarness } from "./harness.js";

function deps(opts: { hasToken: boolean; version?: number }) {
  const authorize = vi.fn(async () => ({}));
  const start = vi.fn(async () => ({}));
  const d = {
    client: {
      workflow: {
        getHandle: () => ({ describe: async () => ({ status: { name: "RUNNING" } }), query: async () => ({ agent: { version: opts.version ?? 8 } }) }),
        start,
      },
    },
    cortex: { getAgent: async () => ({ currentVersion: 9 }) },
    permissions: { get: async () => (opts.hasToken ? {} : Promise.reject(new Error("unknown_run"))), authorize },
    harnessTaskQueue: "harness",
  } as unknown as HarnessStarterDeps;
  return { d, authorize, start };
}

describe("harness: Один harness на пользователя — подготовка при входе", () => {
  it("harness идёт, токен на месте — ничего не делается", async () => {
    const { d, authorize, start } = deps({ hasToken: true });
    expect(await ensureHarness(d, "acme", "user:2")).toEqual({ workflowId: "harness/acme/user:2", started: false });
    expect(authorize).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  it("harness идёт, токен потерян — права выдаются заново на его версии, workflow не перезапускается", async () => {
    const { d, authorize, start } = deps({ hasToken: false, version: 8 });
    expect(await ensureHarness(d, "acme", "user:2")).toEqual({ workflowId: "harness/acme/user:2", started: false });
    expect(authorize).toHaveBeenCalledWith({ runId: "harness/acme/user:2", userId: "user:2", agentId: "harness", version: 8, clientFacing: true });
    expect(start).not.toHaveBeenCalled();
  });
});

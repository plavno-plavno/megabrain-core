import { expect, it, vi } from "vitest";
import { workspaceTools } from "./workspace-actions.js";
import type { ToolCallContext } from "./tools/types.js";

const runId = "harness/demo/user:10";
const ctx = {
  tenant: "demo",
  runId,
  workflowId: runId,
  agentId: "harness",
  userId: "user:10",
  idempotencyKey: "operation",
} as ToolCallContext;
const actor = { userId: ctx.userId, name: "Owner" };
const command = { op: "create_space", title: "Test", members: [{ userId: "user:11", role: "editor" }], threads: ["A", "B"] };
const stamp = "a".repeat(64);
function setup() {
  const claims = { tenant: "demo", run_id: runId, sub: ctx.userId, agent: { id: "harness" } };
  const grant = async () => ({ claims });
  const request = vi.fn(async ({ phase }: { phase: string }) =>
    phase === "preview"
      ? { stamp, preview: { actor, space: null, members: [{ name: "Alisa", userId: "user:11", before: null, after: "editor" }] } }
      : { spaceId: "spc_id", replayed: false },
  );
  const change = vi.fn().mockResolvedValueOnce({ id: "thr_a", title: "A" }).mockRejectedValueOnce(new Error("offline"));
  const [read, write] = workspaceTools({ permissions: { get: grant, refresh: grant }, request, threads: { change } } as never);
  return { read: read!, write: write!, change, request };
}
it("requires a resolved role, ignores no extra actor fields and never writes on preview", async () => {
  const { write, request, change } = setup();
  for (const invalid of [
    { ...command, members: [{ userId: "user:11" }] },
    { ...command, owner: "user:3" },
  ]) {
    await expect(write.execute("", { phase: "preview", command: invalid }, ctx)).rejects.toMatchObject({ code: "invalid_input" });
  }
  expect(request).not.toHaveBeenCalled();
  const plan = await write.execute("", { phase: "preview", command }, ctx);
  expect(plan).toMatchObject({ stamp, actor, members: [{ name: "Alisa", after: "editor" }] });
  expect(change).not.toHaveBeenCalled();
  expect(request).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledWith(expect.objectContaining({ phase: "preview", actor: "user:10" }));
});
it("refuses foreign, space, and unapproved activity inputs", async () => {
  const { write, request, read } = setup();
  for (const extra of [{ userId: "user:11" }, { spaceId: "spc_a" }, { agentId: "farm" }, { workflowId: "other" }]) {
    await expect(read.execute("", { op: "spaces" }, { ...ctx, ...extra })).rejects.toMatchObject({ code: "forbidden" });
  }
  await expect(write.execute("", { phase: "apply", command }, ctx)).rejects.toMatchObject({ code: "workspace_changed" });
  expect(request).not.toHaveBeenCalled();
});
it("reports partial success and the existing space when creating the second thread fails", async () => {
  const { write, change } = setup();
  const result = await write.execute("", { phase: "apply", command, approved: { stamp, actor } }, ctx);
  expect(result).toMatchObject({ status: "partial", spaceId: "spc_id", unconfirmedFrom: 1, completed: [{ id: "thr_a" }] });
  expect(change).toHaveBeenCalledTimes(2);
});

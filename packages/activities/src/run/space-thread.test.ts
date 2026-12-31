import { expect, it, vi } from "vitest";
import { createSpaceThreadActivities } from "./space-thread.js";

const input = { tenant: "acme", spaceId: "s", threadId: "t", threadWorkflowId: "thread/acme/s/t",
  userId: "user:1", agentId: "harness", clientMessageId: "1", prompt: "hello" };

function setup() {
  const start = vi.fn(async () => {});
  const authorize = vi.fn(async () => {});
  const cortex = {
    getAgent: async () => ({ status: "active", currentVersion: 2 }),
    listAvailableAgents: vi.fn(async () => ({ agents: ["yes", "outside", "denied"].map(id => ({id, title: id, description: id})) })),
    getSpace: vi.fn(async () => ({ agents: ["yes", "denied"] })),
    getAgentVersion: vi.fn(async () => ({ spec: { capabilities: { canRunAgents: ["yes", "outside"] } } })),
  };
  const activity = createSpaceThreadActivities({ cortex: cortex as never, permissions: { authorize } as never,
    client: { workflow: { start } } as never, farmTaskQueue: "test" });
  return { start, authorize, cortex, dispatch: activity.dispatchSpaceAgentRun };
}

it("skips the catalog for direct Atlas turns but requires authorization", async () => {
  const { dispatch, start, authorize, cortex } = setup();
  await expect(dispatch(input)).resolves.toMatchObject({ agentTitle: "Атлас" });
  expect(authorize).toHaveBeenCalledOnce();
  expect(start).toHaveBeenCalledOnce();
  expect(cortex.listAvailableAgents).not.toHaveBeenCalled();
  authorize.mockRejectedValueOnce(Error("revoked"));
  await expect(dispatch({ ...input, autoTeam: true })).rejects.toThrow("revoked");
  expect(start).toHaveBeenCalledOnce();
  expect(cortex.getSpace).not.toHaveBeenCalled();
});

it("keeps the team intersection and launches all three reads concurrently", async () => {
  const { dispatch, start, cortex } = setup();
  const gate = Promise.withResolvers<{ agents: {id:string; title:string; description:string}[] }>();
  cortex.listAvailableAgents.mockReturnValueOnce(gate.promise);
  const started = dispatch({ ...input, autoTeam: true });
  await vi.waitFor(() => expect(cortex.getAgentVersion).toHaveBeenCalledOnce());
  expect(cortex.getSpace).toHaveBeenCalledOnce();
  expect(start).not.toHaveBeenCalled();
  gate.resolve(await cortex.listAvailableAgents());
  await started;
  expect(start).toHaveBeenCalledWith("agentWorkflow", expect.objectContaining({
    args: [expect.objectContaining({ spaceTeam: expect.objectContaining({ candidates: [{id:"yes",title:"yes",description:"yes"}] }) })],
  }));
});

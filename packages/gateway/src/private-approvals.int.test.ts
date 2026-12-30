import { expect, it } from "vitest";
import { recordApproval } from "@megabrain/stream";
import type { AgentEvent } from "@megabrain/contracts";
import { startTestGateway } from "./testing.js";

it("private decisions survive reconnect and never leak through thread catch-up or live events", async () => {
  const t = await startTestGateway(undefined, (cfg) => {
    for (const id of ["alice", "owner", "editor", "viewer"])
      cfg.users["user:" + id] = {
        status: "active",
        roles: ["employee"],
        email: id + "@acme.test",
        phone: null,
        preferredChannel: null,
        mailbox: null,
        canRun: [],
        deniedTools: [],
      };
    cfg.spaces.spc_test = {
      title: "Team",
      status: "active",
      quotaBytes: 1000000,
      members: { "user:alice": "editor", "user:owner": "owner", "user:editor": "editor", "user:viewer": "viewer" },
      agents: [],
      connections: [],
    };
  });
  const spaceId = "spc_test",
    threadId = "th_test",
    user = "user:alice",
    requestId = "run-42|call-1",
    runId = "run-42",
    tool = "mcp:mail/send";
  const meta = { spaceId, threadId, runId, requestId, tool };
  const request = { ...meta, type: "approval.request" as const, scope: "call" as const, args: { body: "PRIVATE_PAYLOAD" } };
  const audit = {
    ...meta,
    user,
    agent: { id: "harness", version: 1 },
    tenant: "acme",
    time: new Date().toISOString(),
    type: "approval.requested",
  } as AgentEvent;
  const thread = "thread/acme/spc_test/th_test";
  const connect = async (id: string) => {
    const c = await t.connect(await t.sessionToken("user:" + id, "dev-" + id));
    c.send({ type: "stream.resume", approvalInbox: true });
    await c.waitFor((m) => m.type === "approval.inbox");
    return c;
  };
  try {
    const alice = await connect("alice");
    await t.stream.publish(thread, request);
    const others = await Promise.all(["owner", "editor", "viewer"].map(connect));
    for (const c of others) c.send({ type: "space.subscribe", spaceId, threadId });
    await recordApproval(t.stream, request, [audit]);
    await alice.waitFor((m) => m.type === "approval.inbox" && m.items[0]?.args.body === "PRIVATE_PAYLOAD");
    await alice.close();
    const again = await connect("alice");
    expect(again.received).toContainEqual(
      expect.objectContaining({ type: "approval.inbox", items: [expect.objectContaining({ requestId, initiatedBy: user })] }),
    );
    await t.stream.publish(thread, request);
    await t.stream.publish(thread, {
      type: "task.update",
      spaceId,
      threadId,
      taskId: runId,
      kind: "agent_run",
      title: "Report",
      status: "waiting_approval",
    });
    for (const c of others) {
      await c.waitFor((m) => m.type === "task.update");
      expect(JSON.stringify(c.received)).not.toMatch(/PRIVATE_PAYLOAD|call-1|mcp:mail/);
    }
    t.runtime.snapshotValue = {
      approvalOwner: { tenant: "acme", userId: user, spaceId, threadId, runId },
      pendingApprovals: [request],
    } as unknown as NonNullable<typeof t.runtime.snapshotValue>;
    t.runtime.approvals.set(requestId, user);
    const decide = { type: "approval.decision", requestId, decisionId: "d1", decision: "approve" };
    others[0]!.send(decide);
    await others[0]!.waitFor((m) => m.type === "error" && m.ref === "approval.decision");
    expect(t.runtime.decisions).toHaveLength(0);
    again.send(decide);
    await new Promise((r) => setTimeout(r, 180));
    expect(t.runtime.decisions).toHaveLength(1);
    await recordApproval(t.stream, { type: "approval.resolved", requestId, outcome: "approved" }, [
      { ...audit, type: "approval.decided" } as AgentEvent,
    ]);
    await again.waitFor((m) => m.type === "approval.inbox" && m.items[0]?.outcome === "approved");
    await recordApproval(t.stream, request, [audit]);
    const replay = await connect("alice");
    expect(JSON.stringify(replay.received)).not.toContain("PRIVATE_PAYLOAD");
    await Promise.all([...others, again, replay].map((c) => c.close()));
  } finally {
    await t.close();
  }
}, 30000);

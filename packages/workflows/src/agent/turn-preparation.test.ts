import { describe, expect, it } from "vitest";
import { runInput, tool } from "../testing/agent-env.js";
import { conversationEvents, runScope } from "./run-scope.js";
import { applyAmbientContext, latestQuery, projectMessages, turnCatalogue } from "./turn-preparation.js";
import type { ChatMessageData } from "./types.js";

const message = { type: "assistant.message", responseId: "r", text: "OK" } as const;

describe("agent run scope", () => {
  it.each(["harness", "specialist"])("routes %s as a farm run when answering a thread", (agentId) => {
    const input = runInput({ agentId, kind: "farm", spaceId: "s", threadId: "t", runId: "r" });
    const scope = runScope(input, 9);
    const notification = { type: "notification", notificationId: "n", title: "title", body: "body" } as const;
    expect(scope.setup).toMatchObject({ kind: "farm", agentId, version: 9, spaceId: "s" });
    expect(scope.streamMeta).toEqual({
      spaceId: "s", threadId: "t", runId: "r", author: { kind: "agent", name: agentId, id: agentId, agentVersion: 9 },
    });
    const events = scope.events([message, notification]);
    expect(events[0]).toEqual({ ...scope.streamMeta, ...message });
    expect(events[1]).toBe(notification);
  });

  it("keeps personal turns separate and leaves private approval routing intact", () => {
    const personal = runScope(runInput({ kind: "harness", agentId: "harness" }), 1);
    expect(personal.streamMeta).toBeUndefined();
    expect(personal.turnTools("device")).toMatchObject({ kind: "harness", deviceId: "device" });
    const approval = { type: "approval.resolved", requestId: "q", outcome: "approved" } as const;
    const events = [message, approval];
    for (const id of ["a", "b"]) {
      const routed = personal.events(conversationEvents(events, id));
      expect(routed[0]).toEqual({ ...message, originConversationId: id });
      expect(routed[1]).toBe(approval);
    }
    expect(message).not.toHaveProperty("originConversationId");
  });
});

describe("turn preparation", () => {
  it("checks the final effective tools once for the model and execution", () => {
    const safe = tool("context.search@1");
    const extra = tool("query", { risk: "write" });
    const base = [tool("query"), safe, tool("run_agent"), tool("create_watch"), tool("cancel_watch"),
      tool("mcp:erp/create_order"), tool("page.create@1"), tool("doc.edit@1")];
    const { tools, modelTools } = turnCatalogue(base, [extra], true);
    expect([...tools.values()]).toEqual([safe]);
    expect(modelTools).toEqual([{ key: safe.key, description: safe.description, inputSchema: safe.inputSchema }]);
    expect(turnCatalogue(base, [extra]).tools.get("query")).toBe(extra);
  });

  it.each([true, false])("does not persist snippets or partial-answer continuation (personal=%s)", (personal) => {
    const history: ChatMessageData[] = [
      { role: "user", content: "  check stock  ", messageId: "id" },
      { role: "assistant", content: "checking" },
    ];
    const original = structuredClone(history);
    const turn = { responseSeq: 1, ambientSnippets: "evidence", partialText: "A", recoveryHint: "continue" };
    expect(latestQuery(history)).toBe("check stock");
    expect(projectMessages(history, turn, personal, true)).toEqual([
      { role: "user", content: "  check stock  \n\nevidence" }, history[1],
      { role: "assistant", content: "A" }, { role: "user", content: "continue" },
    ]);
    expect(history).toEqual(original);
  });

  it("records a completed empty lookup without clearing earlier risk flags", () => {
    const turn = { untrustedContextRead: true };
    applyAmbientContext(turn, null);
    expect(turn).toEqual({ untrustedContextRead: true, ambientSnippets: "" });
  });
});

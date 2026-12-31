import type { PrepareRunInput, StreamEventDraft, TurnToolsInput } from "@megabrain/contracts";
import type { AgentRunInput } from "./types.js";

/** Atlas can also be a farm run in a thread. Only the run kind selects the personal harness. */
export function runScope(input: AgentRunInput, agentVersion: number) {
  const identity = { runId: input.runId, kind: input.kind, tenant: input.tenant, userId: input.userId };
  const space = input.spaceId ? { spaceId: input.spaceId } : {};
  const streamMeta = input.spaceId ? {
    spaceId: input.spaceId,
    ...(input.threadId ? { threadId: input.threadId } : {}),
    runId: input.runId,
    author: { kind: "agent" as const, id: input.agentId, name: input.agentTitle ?? input.agentId, agentVersion },
  } : undefined;
  const setup = { ...identity, agentId: input.agentId, version: agentVersion, ...space } satisfies PrepareRunInput;
  return {
    setup,
    streamMeta,
    turnTools(deviceId?: string): TurnToolsInput {
      return { ...identity, ...(deviceId ? { deviceId } : {}), ...space };
    },
    events(events: StreamEventDraft[]): StreamEventDraft[] {
      if (!streamMeta) return events;
      return events.map((event) => {
        switch (event.type) {
          case "notification":
          case "conversation.switched":
          case "thread.message":
            return event;
          default:
            return { ...streamMeta, ...event };
        }
      });
    },
  };
}

/** Each concurrent personal turn keeps its original conversation. Approvals use their own route. */
export function conversationEvents(events: StreamEventDraft[], originConversationId: string): StreamEventDraft[] {
  return events.map((event) => event.type === "approval.request" || event.type === "approval.resolved"
    ? event : { ...event, originConversationId });
}

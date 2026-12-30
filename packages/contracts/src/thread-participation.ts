/** Internal, read-only review of a short window from one shared thread. */
export interface ThreadReview {
  tenant: string;
  spaceId: string;
  threadId: string;
  userId: string;
  stage: "pause" | "idle";
  mode: "open" | "reply" | "reserved";
  messages: {
    seq: number;
    speaker: string;
    kind: "human" | "agent" | "orchestrator" | "initiative";
    text: string;
  }[];
}

export type ThreadDecision =
  | { action: "react"; anchor: number; emoji: import("./interactions.js").ReactionEmoji }
  | { action: "silent" | "wait" }
  | { action: "mediate" | "reply" | "joke" | "remind"; text: string; version: number };

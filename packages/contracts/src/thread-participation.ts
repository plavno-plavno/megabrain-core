import type { ReactionEmoji } from "./interactions.js";

/** Internal, read-only review of a short window from one shared thread. */
export interface ThreadReview {
  tenant: string;
  spaceId: string;
  threadId: string;
  userId: string;
  stage: "pause" | "idle";
  mode: "open" | "reply" | "reserved" | "direct";
  messages: {
    seq: number;
    speaker: string;
    kind: "human" | "agent" | "orchestrator" | "initiative";
    text: string;
    quotedAtlas?: string;
  }[];
}

export type ThreadDecision =
  | { action: "react"; anchor: number; emoji: ReactionEmoji }
  | { action: "silent" | "wait" }
  | { action: "mediate" | "reply" | "joke" | "remind"; text: string; version: number };

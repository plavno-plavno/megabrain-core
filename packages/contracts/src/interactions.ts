import { z } from "zod";
const id = z.string().min(1).max(200);
const revision = z.number().int().positive();
const content = z.string().trim().min(1).max(200000);
const ref = { messageId: id, revision };
export const quoteSchema = z.object({
  ...ref,
  author: id,
  agentId: id.optional(),
  text: z.string().max(4000),
  attachments: z.array(z.string().max(1024)).max(10).optional(),
});
export const reactionEmoji = [
  "👍",
  "❤️",
  "🔥",
  "👏",
  "😂",
  "🎉",
  "🤔",
  "👀",
  "🙏",
  "💯",
  "🥰",
  "😮",
  "😢",
  "👎",
  "🤝",
  "🚀",
  "✅",
  "💡",
  "😍",
  "🤣",
  "🤩",
  "🥳",
  "💪",
  "🌟",
  "🤯",
  "😅",
  "🫶",
  "☕",
  "🩷",
  "🫡",
  "😎",
  "⭐",
] as const;
export type ReactionEmoji = (typeof reactionEmoji)[number];
const reactions = z.object({ version: revision, items: z.array(z.object({ actor: id, name: id, emoji: z.enum(reactionEmoji) })) });
export type Reactions = z.infer<typeof reactions>;
export const ReactionEvent = z.object({
  type: z.literal("message.reactions"),
  cursor: id,
  messageId: id,
  reactions,
  conversationId: id.optional(),
  spaceId: id.optional(),
  threadId: id.optional(),
  streamKey: z.string().optional(),
});
export type ReactionEvent = z.infer<typeof ReactionEvent>;
export const messageMeta = {
  ts: z.string().max(40).optional(),
  reactions: reactions.optional(),
  addressedAgentIds: z.array(id).max(20).optional(),
  originConversationId: id.optional(),
  revision: revision.optional(),
  editedAt: z.string().optional(),
  replyTo: quoteSchema.optional(),
  variant: z.object({ index: z.number().int().nonnegative(), count: revision }).optional(),
};
export type Quote = z.infer<typeof quoteSchema>;
export type Revision = { revision: number; text: string; editedAt?: string };
export type MessageMeta = {
  ts?: string;
  reactions?: Reactions;
  addressedAgentIds?: string[];
  originConversationId?: string;
  revision?: number;
  editedAt?: string;
  replyTo?: Quote;
  variant?: { index: number; count: number };
};
export const messageAction = z.discriminatedUnion("op", [
  z
    .object({
      op: z.literal("reply"),
      ...ref,
      text: content,
      attachments: z.array(z.string().min(1).max(1024)).max(10).optional(),
      mentions: z.array(id).max(20).optional(),
    })
    .strict(),
  z.object({ op: z.literal("react"), ...ref, emoji: z.enum(reactionEmoji).nullable() }).strict(),
  z.object({ op: z.literal("history"), ...ref }).strict(),
  z.object({ op: z.literal("edit"), ...ref, text: content }).strict(),
  z.object({ op: z.literal("fork"), ...ref, text: content }).strict(),
  z.object({ op: z.literal("select"), ...ref, index: z.number().int().nonnegative() }).strict(),
]);
export const MessageAction = z
  .object({
    type: z.literal("conversations.action"),
    requestId: id,
    target: z.union([z.object({ conversationId: id }).strict(), z.object({ spaceId: id, threadId: id }).strict()]),
    action: messageAction,
  })
  .strict();
export type MessageAction = z.infer<typeof MessageAction>;
export type Interaction = MessageAction & { userId: string; userName: string; deviceId?: string };
export const InteractionResult = z.object({
  type: z.literal("conversations.result"),
  requestId: id,
  error: z.enum(["conflict", "forbidden", "not_found", "busy", "unavailable"]).optional(),
  history: z.array(z.object({ revision, text: content, editedAt: z.string().optional() })).optional(),
});
export type ActionResult = Omit<z.infer<typeof InteractionResult>, "type" | "requestId">;

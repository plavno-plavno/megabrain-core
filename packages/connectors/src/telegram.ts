import { attachment, type Attachment, type Extracted } from "./media.js";
import { z } from "zod";

const id = z
  .number()
  .int()
  .refine((v) => v !== 0);
const positive = z.number().int().positive();
export const mode = z.enum(["account", "bot"]);
export type Mode = z.infer<typeof mode>;
export type Event =
  | { kind: "lost"; chat: string }
  | { kind: "delete"; chat: string; key: string }
  | {
      kind: "text";
      chat: string;
      key: string;
      author: string;
      sent: number;
      revision: number;
      text: string;
      reply?: string;
      attachment?: Attachment;
      extracted?: Extracted;
    };

// Only cloud supergroups and channels have stable, cross-account message IDs.
// Ordinary groups and direct messages stay in the connection's namespace.
function messageKey(chat: number, local: number, origin: Mode): string {
  if (chat <= -1_000_000_000_000 && chat > -2_000_000_000_000) {
    const server = origin === "account" ? local / 1_048_576 : local;
    if (Number.isSafeInteger(server)) return "server:" + server;
  }
  return origin + ":" + local;
}

const botMessage = z.object({
  chat: z.object({ id, type: z.enum(["group", "supergroup"]) }),
  message_id: positive,
  date: positive,
  edit_date: positive.optional(),
  from: z.object({ id }).optional(),
  sender_chat: z.object({ id }).optional(),
  text: z.string().min(1).optional(),
  caption: z.string().optional(),
  reply_to_message: z.object({ message_id: positive }).optional(),
});
const membership = z.object({
  chat: z.object({ id }),
  new_chat_member: z.object({ status: z.string(), is_member: z.boolean().optional() }),
});
export const botUpdate = z.object({
  update_id: z.number().int().nonnegative(),
  message: z.unknown().optional(),
  edited_message: z.unknown().optional(),
  my_chat_member: z.unknown().optional(),
});
export function fromBot(update: z.infer<typeof botUpdate>): Event | undefined {
  const member = membership.safeParse(update.my_chat_member);
  if (member.success) {
    const m = member.data.new_chat_member;
    if (m.status === "left" || m.status === "kicked" || m.is_member === false) {
      return { kind: "lost", chat: String(member.data.chat.id) };
    }
  }
  const result = botMessage.safeParse(update.edited_message ?? update.message);
  if (!result.success) return;
  const m = result.data;
  const media = attachment(update.edited_message ?? update.message, "bot");
  if (!media && !m.text) return;
  if (!m.sender_chat && !m.from) return;
  return {
    kind: "text",
    chat: String(m.chat.id),
    key: messageKey(m.chat.id, m.message_id, "bot"),
    author: m.sender_chat ? "chat:" + m.sender_chat.id : "user:" + m.from!.id,
    sent: m.date,
    revision: m.edit_date ?? m.date,
    text: m.text ?? m.caption ?? "",
    ...(media ? { attachment: media } : {}),
    reply: m.reply_to_message && messageKey(m.chat.id, m.reply_to_message.message_id, "bot"),
  };
}

export const tdHeader = z.object({ id: positive, chat_id: id, date: positive });
const tdMessage = tdHeader.extend({
  edit_date: z.number().int().nonnegative().optional(),
  sending_state: z.null().optional(),
  sender_id: z.union([z.object({ user_id: id }), z.object({ chat_id: id })]),
  content: z
    .object({
      _: z.string(),
      text: z.object({ text: z.string() }).optional(),
      caption: z.object({ text: z.string() }).optional(),
    })
    .passthrough(),
  reply_to: z.object({ chat_id: id, message_id: positive }).nullish().catch(undefined),
});
export function fromAccount(input: unknown): Event | undefined {
  const result = tdMessage.safeParse(input);
  if (!result.success) return;
  const m = result.data;
  const media = attachment(m.content, "account");
  if (!media && (m.content._ !== "messageText" || !m.content.text?.text)) return;
  return {
    kind: "text",
    chat: String(m.chat_id),
    key: messageKey(m.chat_id, m.id, "account"),
    author: "user_id" in m.sender_id ? "user:" + m.sender_id.user_id : "chat:" + m.sender_id.chat_id,
    sent: m.date,
    revision: m.edit_date || m.date,
    text: m.content.text?.text ?? m.content.caption?.text ?? "",
    ...(media ? { attachment: media } : {}),
    reply: m.reply_to?.chat_id === m.chat_id ? messageKey(m.chat_id, m.reply_to.message_id, "account") : undefined,
  };
}

const deletion = z.object({
  _: z.literal("updateDeleteMessages"),
  chat_id: id,
  message_ids: z.array(positive),
  is_permanent: z.literal(true),
  from_cache: z.literal(false),
});
export function deletions(input: unknown): Event[] {
  const result = deletion.safeParse(input);
  if (!result.success) return [];
  const { chat_id, message_ids } = result.data;
  return message_ids.map((n) => ({ kind: "delete", chat: String(chat_id), key: messageKey(chat_id, n, "account") }));
}

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import type { TelegramBot } from "./bot.js";
import { sameActor, type Identity } from "./login.js";

interface Pair {
  actor: Identity;
  digest: string;
  expires: number;
  username: string;
  group?: { id: number; title: string; admin: number };
  error?: string;
}
const incoming = z.object({
  chat: z.object({ id: z.number().int().negative(), title: z.string(), type: z.enum(["group", "supergroup"]) }),
  from: z.object({ id: z.number().int().positive(), is_bot: z.literal(false) }),
  sender_chat: z.never().optional(),
  text: z.string(),
});
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const command = /^\/start(?:@(\w+))?\s+([\w-]{32})$/i;
type GroupVerifier = Pick<TelegramBot, "checkGroup">;
export class Pairing {
  readonly pending = new Map<string, Pair>();
  issue(actor: Identity, username: string) {
    this.expire();
    if (this.pending.size >= 500) throw new Error("too_many_requests");
    const code = randomBytes(24).toString("base64url");
    const id = randomUUID();
    const expires = Date.now() + 300_000;
    this.pending.set(id, { actor, username, digest: digest(code), expires });
    return { id, expires, link: "https://t.me/" + username + "?startgroup=" + code };
  }
  expire() {
    for (const [id, p] of this.pending) if (p.expires <= Date.now()) this.pending.delete(id);
  }
  private find(actor: Identity, id: string) {
    const pair = this.pending.get(id);
    if (!pair || pair.expires <= Date.now() || !sameActor(pair.actor, actor)) throw new Error("not_found");
    return pair;
  }
  async receive(message: unknown, bot: GroupVerifier, signal: AbortSignal) {
    const text = z.object({ text: z.string() }).safeParse(message);
    const match = text.success && command.exec(text.data.text);
    if (!match) return false;
    // Never send a pairing command into the message index, even on replay.
    const parsed = incoming.safeParse(message);
    if (!parsed.success) return true;
    this.expire();
    const hash = digest(match[2]!);
    const pair = [...this.pending.values()].find((p) => p.digest === hash);
    if (!pair || (match[1] && match[1].toLowerCase() !== pair.username.toLowerCase())) return true;
    pair.digest = "";
    const { chat, from } = parsed.data;
    try {
      await bot.checkGroup(chat.id, from.id, signal);
      pair.group = { id: chat.id, title: chat.title, admin: from.id };
    } catch {
      pair.error = "group_access_denied";
    }
    return true;
  }
  status(actor: Identity, id: string) {
    const { group, error } = this.find(actor, id);
    if (group) return { stage: "confirm", chat: group.id, title: group.title };
    return error ? { stage: "failed", error } : { stage: "waiting" };
  }
  cancel(actor: Identity, id: string) {
    this.find(actor, id);
    this.pending.delete(id);
  }
  async confirm(actor: Identity, id: string, chat: number, bot: GroupVerifier, signal: AbortSignal) {
    const pair = this.find(actor, id);
    if (!pair.group || pair.group.id !== chat) throw new Error("invalid_group");
    this.pending.delete(id);
    await bot.checkGroup(chat, pair.group.admin, signal);
    if (pair.expires <= Date.now()) throw new Error("expired");
  }
}

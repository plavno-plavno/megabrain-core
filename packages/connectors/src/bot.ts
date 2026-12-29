import { maxBytes } from "./media.js";
import type { Pairing } from "./pairing.js";
import { z } from "zod";
import type { Inbox } from "./store.js";
import { botUpdate, fromBot, type Event } from "./telegram.js";

const response = z.object({ ok: z.literal(true), result: z.unknown() });
const updates = z.array(botUpdate);
const identity = z.object({
  id: z.number().int().positive(),
  is_bot: z.literal(true),
  username: z
    .string()
    .regex(/^[a-zA-Z0-9_]+$/)
    .optional(),
  can_read_all_group_messages: z.boolean().optional(),
});

export class TelegramBot {
  constructor(
    private readonly token: string,
    private readonly request = fetch,
    private readonly pairing?: Pairing,
  ) {
    if (!/^\d+:[\w-]+$/.test(token)) throw new Error("invalid_bot_token");
  }

  private async call(
    method: "getFile" | "getMe" | "getUpdates" | "getChatAdministrators" | "getChatMember",
    body: object,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const result = await this.request("https://api.telegram.org/bot" + this.token + "/" + method, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(40_000)]),
    });
    if (!result.ok) throw new Error("telegram_http_" + result.status);
    return response.parse(await result.json()).result;
  }

  async verify(expected: number, signal: AbortSignal) {
    const me = identity.parse(await this.call("getMe", {}, signal));
    if (me.id !== expected) throw new Error("wrong_telegram_identity");
  }

  async profile(signal: AbortSignal) {
    return identity.parse(await this.call("getMe", {}, signal));
  }
  async checkGroup(chat: number, admin: number, signal: AbortSignal) {
    const me = await this.profile(signal);
    const admins = z
      .array(z.object({ user: z.object({ id: z.number().int() }), status: z.string() }))
      .parse(await this.call("getChatAdministrators", { chat_id: chat }, signal));
    if (!admins.some((a) => a.user.id === admin && ["creator", "administrator"].includes(a.status)))
      throw new Error("admin_required");
    const member = z
      .object({ status: z.string() })
      .parse(await this.call("getChatMember", { chat_id: chat, user_id: me.id }, signal));
    if (member.status !== "administrator" && !(member.status === "member" && me.can_read_all_group_messages))
      throw new Error("no_visibility");
  }

  async poll(store: Inbox, signal: AbortSignal) {
    store.download = async (attachment) => {
      const file = z
        .object({
          file_path: z.string().regex(/^[a-zA-Z0-9_-]+\/[a-zA-Z0-9_.-]+$/),
          file_size: z.number().positive().max(maxBytes),
        })
        .parse(await this.call("getFile", { file_id: attachment.id }, signal));
      const result = await this.request("https://api.telegram.org/file/bot" + this.token + "/" + file.file_path, {
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
      });
      if (!result.ok || !result.body) throw new Error("download_failed");
      const reader = result.body.getReader(),
        parts: Uint8Array[] = [];
      let length = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        length += value.length;
        if (length > maxBytes) {
          await reader.cancel();
          throw new Error("oversize");
        }
        parts.push(value);
      }
      return Buffer.concat(parts);
    };
    const offset = await store.offset();
    const batch = updates.parse(
      await this.call(
        "getUpdates",
        {
          offset,
          timeout: 25,
          allowed_updates: ["message", "edited_message", "my_chat_member"],
        },
        signal,
      ),
    );
    const events: Event[] = [];
    for (const update of batch) {
      if (await this.pairing?.receive(update.message ?? update.edited_message, this, signal)) continue;
      const event = fromBot(update);
      if (event) events.push(event);
    }
    // Telegram confirms the batch only on the next call with this offset.
    await store.commit(events, batch.length ? batch[batch.length - 1]!.update_id + 1 : offset);
  }
}

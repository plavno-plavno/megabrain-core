import { expect, it } from "vitest";
import { deletions, fromAccount, fromBot } from "./telegram.js";

const chat = -1000000000158;
const bot = {
  chat: { id: chat, type: "supergroup" },
  from: { id: 51 },
  message_id: 17,
  date: 100,
  edit_date: 105,
  text: "да",
  reply_to_message: { message_id: 16 },
};
const td = {
  chat_id: chat,
  id: 17 * 1048576,
  date: 100,
  edit_date: 105,
  sender_id: { user_id: 51 },
  content: { _: "messageText", text: { text: "да" } },
  reply_to: { chat_id: chat, message_id: 16 * 1048576 },
};

it("maps a Telegram edit and reply to the same keys across supergroup adapters", () => {
  const event = fromBot({ update_id: 12, edited_message: bot });
  expect(event).toMatchObject({ key: "server:17", reply: "server:16", revision: 105, author: "user:51" });
  expect(fromAccount(td)).toEqual(event);
});
it("does not merge account-specific IDs in ordinary groups or follow cross-chat replies", () => {
  const event = fromBot({ update_id: 10, message: { ...bot, chat: { id: -9, type: "group" } } });
  expect(event).toMatchObject({ key: "bot:17" });
  expect(fromAccount({ ...td, chat_id: -9 })).toMatchObject({ key: "account:17825792", reply: undefined });
});
it("ignores private bot messages, service updates and unsent account drafts", () => {
  expect(fromBot({ update_id: 2, message: { ...bot, chat: { id: 9, type: "private" } } })).toBeUndefined();
  expect(fromAccount({ ...td, sending_state: {} })).toBeUndefined();
  expect(fromAccount({ ...td, content: { _: "messagePhoto" } })).toBeUndefined();
});
it("distinguishes cache eviction from deletion", () => {
  const update = { _: "updateDeleteMessages", chat_id: chat, message_ids: [td.id], is_permanent: true };
  expect(deletions({ ...update, from_cache: true })).toEqual([]);
  expect(deletions({ ...update, from_cache: false })).toEqual([
    { kind: "delete", chat: String(chat), key: "server:17" },
  ]);
});

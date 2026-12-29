import { expect, it } from "vitest";
import { account, history, type AccountClient } from "./account.js";
import type { Inbox } from "./store.js";
import type { Event } from "./telegram.js";

const signal = new AbortController().signal;
const msg = (id: number, date: number) => ({
  id,
  date,
  chat_id: 10,
  sender_id: { user_id: 10 },
  content: { _: "messageText", text: { text: "check" } },
});
const ready = { _: "updateAuthorizationState", authorization_state: { _: "authorizationStateReady" } };
const selected = { chat: "10", since: 100 };
function inbox() {
  const events: Event[] = [];
  const store: Inbox = {
    selections: async () => [selected],
    offset: async () => 0,
    commit: async (batch) => {
      events.push(...batch);
    },
  };
  return { store, events };
}

it("pages from the oldest id even on short pages and stops at the permission boundary", async () => {
  const { store, events } = inbox();
  const cursors: number[] = [];
  const client: AccountClient = {
    updates: (async function* () {})(),
    read: async (req) => {
      if (req._ !== "getChatHistory") throw new Error("unexpected");
      cursors.push(req.from_message_id);
      return { messages: cursors.length === 1 ? [msg(30, 110)] : [msg(30, 110), msg(29, 100), msg(28, 99)] };
    },
  };
  await history(client, store, selected, signal);
  expect(cursors).toEqual([0, 30]);
  expect(events.map((e) => e.kind === "text" && e.sent)).toEqual([110, 100]);
});

it("listens during backfill and only reads edits in selected chats", async () => {
  const { store, events } = inbox();
  const ops: string[] = [];
  const client: AccountClient = {
    updates: (async function* () {
      yield ready;
      yield { _: "updateNewMessage", message: msg(30, 110) };
      yield { _: "updateMessageEdited", chat_id: 11, message_id: 25 };
      yield { _: "updateMessageEdited", chat_id: 10, message_id: 30 };
    })(),
    read: async (req) => {
      ops.push(req._);
      if (req._ === "getMe") return { id: 99 };
      if (req._ === "getMessage") return { ...msg(30, 110), edit_date: 112 };
      return { messages: [msg(30, 110), msg(27, 98)] };
    },
  };
  await account(client, store, 99, signal);
  expect(ops).toEqual(["getMe", "getChatHistory", "getMessage"]);
  expect(events.map((e) => e.kind === "text" && e.revision)).toEqual([110, 110, 112]);
});
it("blocks access to a mismatched session before history", async () => {
  const { store } = inbox();
  await expect(
    account(
      {
        updates: (async function* () {
          yield ready;
        })(),
        read: async () => ({ id: 98 }),
      },
      store,
      99,
      signal,
    ),
  ).rejects.toThrow("wrong_telegram_identity");
});

// Child-process integration test only. Never contact the Telegram network.
import { createRequire } from "node:module";
import process from "node:process";
const tdl = createRequire(import.meta.url)("tdl");
const chat = -1000000000007;
const content = { _: "messageText", text: { text: "synthetic" } };
const msg = { id: 11 * 1048576, chat_id: chat, sender_id: { user_id: 5 }, date: 110, content };
let configured = false;
tdl.configure = () => {
  if (configured) throw new Error("already configured");
  configured = true;
};
tdl.createClient = () => ({
  on() {},
  isClosed() { return false; },
  async close() {},
  iterUpdates() {
    const events = [
      { _: "updateAuthorizationState", authorization_state: { _: "authorizationStateReady" } },
      { _: "updateNewMessage", message: msg },
    ];
    let finish;
    return {
      [Symbol.asyncIterator]() { return this; },
      async next() {
        if (events.length) return { value: events.shift(), done: false };
        return new Promise((resolve) => { finish = resolve; });
      },
      async return() {
        finish?.({ done: true });
        return { done: true };
      },
    };
  },
  async invoke(req) {
    if (req._ === "getMe") return { id: Number(process.env.TEST_ACCOUNT_ID) };
    if (req._ === "getChatHistory") return { messages: req.from_message_id ? [] : [msg] };
    throw new Error("unexpected method");
  },
});

globalThis.fetch = async (url, opts) => {
  opts.signal.throwIfAborted();
  if (url.endsWith("/getMe")) {
    return globalThis.Response.json({ ok: true, result: { id: Number(process.env.TEST_BOT_ID), is_bot: true } });
  }
  if (!url.endsWith("/getUpdates")) throw new Error("unexpected request");
  const offset = JSON.parse(opts.body).offset;
  const restart = Number(process.env.TEST_RESTART);
  if (offset === 42 + restart) {
    return new Promise((_, reject) => opts.signal.addEventListener("abort", () => reject(new Error("stop")), { once: true }));
  }
  if (offset !== (restart ? 42 : 0)) throw new Error("wrong offset");
  return globalThis.Response.json({ ok: true, result: [{
    update_id: 41 + restart, message: {
      message_id: 11 + restart, chat: { id: chat, type: "supergroup" }, date: 110, from: { id: 5 }, text: "synthetic",
    },
  }] });
};

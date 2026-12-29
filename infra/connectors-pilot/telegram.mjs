// Loaded only by the isolated pilot child. Neither adapter may reach Telegram.
import { createRequire } from "node:module";
import { readFile, mkdir } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

const { URL, Response, process, queueMicrotask } = globalThis;
let initialPoll = true;
const tdl = createRequire(new URL("../../packages/connectors/package.json", import.meta.url))("tdl");
const fixture = async () => JSON.parse(await readFile(process.env.MB_CONNECTORS_ROOT + "/fixture.json", "utf8"));
const chat = -1000000000007;
const auth = (_, extra) => ({
  _: "updateAuthorizationState",
  authorization_state: { _: "authorizationState" + _, ...extra },
});
const td = ({ id, date, text }) => ({
  id: id * 1048576,
  date,
  chat_id: chat,
  sender_id: { user_id: 5 },
  content: { _: "messageText", text: { text } },
});
tdl.configure = () => {};
tdl.createClient = ({ databaseDirectory }) => {
  let update,
    closed = false;
  return {
    on(event, cb) {
      if (event === "update") {
        update = cb;
        queueMicrotask(() => cb(auth("WaitPhoneNumber")));
      }
    },
    isClosed: () => closed,
    async close() {
      closed = true;
    },
    iterUpdates() {
      let ready = false,
        last = 0,
        stopped = false;
      return {
        [Symbol.asyncIterator]() {
          return this;
        },
        async next() {
          if (!ready) {
            ready = true;
            return { done: false, value: auth("Ready") };
          }
          while (!closed && !stopped) {
            const msg = (await fixture()).messages.find((m) => m.id > last && !m.historyOnly);
            if (msg) {
              last = msg.id;
              return { done: false, value: { _: "updateNewMessage", message: td(msg) } };
            }
            await sleep(150);
          }
          return { done: true };
        },
        async return() {
          stopped = true;
          return { done: true };
        },
      };
    },
    async invoke(req) {
      switch (req._) {
        case "requestQrCodeAuthentication":
          update(auth("WaitOtherDeviceConfirmation", { link: "tg://login?token=synthetic" }));
          void (async () => {
            while (!closed && !(await fixture()).scanned) await sleep(50);
            if (!closed) update(auth("WaitPassword"));
          })();
          return {};
        case "checkAuthenticationPassword":
          if (req.password !== "synthetic") throw new Error("invalid");
          await mkdir(databaseDirectory, { recursive: true });
          update(auth("Ready"));
          return {};
        case "getMe":
          return { id: 710 };
        case "getChats":
          return { chat_ids: [chat] };
        case "getChat":
          return { id: chat, title: "Pilot", type: { _: "chatTypeSupergroup" } };
        case "getChatHistory":
          return { messages: req.from_message_id ? [] : (await fixture()).messages.map(td).reverse() };
        case "logOut":
          return {};
        default:
          throw new Error("unsupported TDLib request");
      }
    },
  };
};

const localFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  const endpoint = new URL(url);
  if (
    [process.env.MB_VAULT_ADDR, process.env.MB_CONNECTORS_CORTEX_URL].includes(endpoint.origin) &&
    endpoint.hostname === "127.0.0.1"
  )
    return localFetch(url, { ...opts, redirect: "error" });
  if (endpoint.origin !== "https://api.telegram.org") throw new Error("non-local request denied");
  const response = (result) => Response.json({ ok: true, result });
  switch (endpoint.pathname.split("/").at(-1)) {
    case "getMe":
      return response({ id: 711, username: "meridian_fixture_bot", is_bot: true });
    case "getChatAdministrators":
      return response([{ user: { id: 5 }, status: "creator" }]);
    case "getChatMember":
      return response({ status: "administrator" });
    case "getUpdates": {
      const { offset } = JSON.parse(opts.body);
      await sleep(250, undefined, { signal: opts.signal });
      const { code, messages, expectedOffset } = await fixture();
      if (initialPoll && offset !== expectedOffset) throw new Error("Bot cursor was not recovered");
      initialPoll = false;
      const rows = code ? [{ id: 1, date: 1, text: "/start " + code }, ...messages] : messages;
      return response(
        rows
          .filter((m) => m.id >= offset)
          .map(({ id, date, text }) => ({
            update_id: id,
            message: {
              message_id: id,
              date,
              text,
              chat: { id: chat, type: "supergroup", title: "Pilot" },
              from: { id: 5, is_bot: false },
            },
          })),
      );
    }
    default:
      throw new Error("unsupported Bot API request");
  }
};

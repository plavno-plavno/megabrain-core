import { expect, it, vi } from "vitest";
import { Login } from "./login.js";
import { Pairing } from "./pairing.js";
import { TelegramBot } from "./bot.js";
import { account } from "./account.js";

const owner = { tenant: "test", owner: "user:7", sid: "session", space: "space1" };
const signal = new AbortController().signal;
const auth = (_: string, link?: string) => ({ _: "updateAuthorizationState", authorization_state: { _, link } });
it("rotates QR, asks for a second factor, lists only cloud chats and cancels the authorized device", async () => {
  const calls: string[] = [];
  const client = {
    close: vi.fn(async () => {}),
    isClosed: () => false,
    invoke: async (req: { _: string; chat_id?: number }) => {
      calls.push(req._);
      if (req._ === "getMe") return { id: 9 };
      if (req._ === "getChats") return { chat_ids: [1, 2] };
      if (req._ === "getChat")
        return {
          id: req.chat_id,
          title: "demo",
          type: { _: req.chat_id === 1 ? "chatTypeSecret" : "chatTypePrivate" },
        };
    },
  };
  const login = new Login(owner, client, Date.now() + 60000);
  await login.update(auth("authorizationStateWaitPhoneNumber"));
  for (const token of ["one", "two"])
    await login.update(auth("authorizationStateWaitOtherDeviceConfirmation", "tg://login?token=" + token));
  expect(login.status).toEqual({ stage: "qr", link: "tg://login?token=two" });
  await login.update(auth("authorizationStateWaitPassword"));
  await login.password("test");
  await login.update(auth("authorizationStateReady"));
  expect(await login.catalog(false, 20)).toEqual([{ id: 2, title: "demo", type: "chatTypePrivate" }]);
  await login.close(false);
  expect(calls).toEqual([
    "requestQrCodeAuthentication",
    "checkAuthenticationPassword",
    "getMe",
    "getChats",
    "getChat",
    "getChat",
    "logOut",
  ]);
  expect(client.close).toHaveBeenCalledOnce();
  expect(login.status).toEqual({ stage: "closed" });
});
it("revokes selected bindings when TDLib reports a logged-out device on restart", async () => {
  const commit = vi.fn();
  await expect(
    account(
      {
        updates: (async function* () {
          yield auth("authorizationStateWaitPhoneNumber");
        })(),
        read: vi.fn(),
      },
      { offset: vi.fn(), selections: async () => [{ chat: "4", since: 0 }], commit },
      9,
      signal,
    ),
  ).rejects.toThrow("login_required");
  expect(commit).toHaveBeenCalledWith([{ kind: "lost", chat: "4" }]);
});
function fixture() {
  const pairing = new Pairing();
  const issue = pairing.issue(owner, "meridianbot");
  const message = {
    chat: { id: -17, type: "group", title: "demo" },
    from: { id: 5, is_bot: false },
    text: "/start@meridianbot " + issue.link.split("=")[1],
  };
  return { pairing, message, id: issue.id };
}
it("consumes each code once and requires the same actor, group, session and Space", async () => {
  const { pairing, message, id } = fixture();
  const bot = { checkGroup: vi.fn(async () => {}) };
  await pairing.receive({ ...message, chat: { ...message.chat, type: "private" } }, bot, signal);
  expect(pairing.status(owner, id).stage).toBe("waiting");
  await pairing.receive(message, bot, signal);
  await pairing.receive(message, bot, signal);
  expect(bot.checkGroup).toHaveBeenCalledOnce();
  for (const patch of [{ sid: "other" }, { space: "other" }, { owner: "user:8" }, { tenant: "x" }]) {
    await expect(pairing.confirm({ ...owner, ...patch }, id, -17, bot, signal)).rejects.toThrow("not_found");
  }
  await expect(pairing.confirm(owner, id, -18, bot, signal)).rejects.toThrow("invalid_group");
  await pairing.confirm(owner, id, -17, bot, signal);
  await expect(pairing.confirm(owner, id, -17, bot, signal)).rejects.toThrow("not_found");
  expect(bot.checkGroup).toHaveBeenCalledTimes(2);
});
it("rejects expired codes and missing Telegram privileges", async () => {
  const { pairing, message, id } = fixture();
  pairing.pending.get(id)!.expires = 0;
  expect(() => pairing.status(owner, id)).toThrow();
  const profile = { id: 9, is_bot: true };
  let admin = false;
  const bot = new TelegramBot("9:test", async (url) =>
    Response.json({
      ok: true,
      result: String(url).endsWith("getMe")
        ? profile
        : String(url).endsWith("getChatAdministrators")
          ? admin
            ? [{ user: { id: 5 }, status: "creator" }]
            : []
          : { status: "member" },
    }),
  );
  await expect(bot.checkGroup(message.chat.id, 5, signal)).rejects.toThrow("admin_required");
  admin = true;
  await expect(bot.checkGroup(message.chat.id, 5, signal)).rejects.toThrow("no_visibility");
});

it("logs out the last authorized device and closes TDLib without starting a new login", async () => {
  const { logoutDevice } = await import("./native.js");
  for (const ready of [true, false]) {
    const invoke = vi.fn();
    const close = vi.fn();
    await logoutDevice({
      iterUpdates: () =>
        (async function* () {
          yield auth("authorizationStateWaitTdlibParameters");
          yield auth(ready ? "authorizationStateReady" : "authorizationStateWaitPhoneNumber");
        })(),
      on: vi.fn(),
      isClosed: () => false,
      invoke,
      close,
    } as never);
    if (ready) expect(invoke).toHaveBeenCalledWith({ _: "logOut" });
    else expect(invoke).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  }
});

it("claims a link inside the real polling path without forwarding its code to the index", async () => {
  const { pairing, message, id } = fixture();
  const request = vi.fn<typeof fetch>(async (url) => {
    const method = String(url).split("/").at(-1)!;
    const responses: Record<string, unknown> = {
      getUpdates: [{ update_id: 8, message: { ...message, message_id: 33, date: 100 } }],
      getMe: { id: 9, is_bot: true, username: "meridianbot" },
      getChatAdministrators: [{ user: { id: 5 }, status: "creator" }],
      getChatMember: { status: "administrator" },
    };
    return Response.json({ ok: true, result: responses[method] });
  });
  const bot = new TelegramBot("9:test", request, pairing);
  const commit = vi.fn();
  await bot.poll({ offset: async () => 0, commit, selections: async () => [] }, signal);
  expect(commit).toHaveBeenCalledWith([], 9);
  expect(pairing.status(owner, id)).toMatchObject({ stage: "confirm", chat: -17 });
  await pairing.confirm(owner, id, -17, bot, signal);
  expect(request).toHaveBeenCalledTimes(7);
});

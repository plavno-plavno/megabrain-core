import { expect, it, vi } from "vitest";
import { TelegramBot } from "./bot.js";
import type { Inbox } from "./store.js";

const signal = new AbortController().signal;
function fixture() {
  let next = 40;
  const commit = vi.fn<Inbox["commit"]>(async (_, n) => {
    if (n) next = n;
  });
  const store: Inbox = { offset: async () => next, selections: async () => [], commit };
  const request = vi.fn<typeof fetch>(async (url) =>
    Response.json({
      ok: true,
      result: String(url).endsWith("getMe")
        ? { id: 5, is_bot: true }
        : [
            {
              update_id: 40,
              message: { text: "ok", message_id: 1, date: 2, from: { id: 6 }, chat: { id: -2, type: "group" } },
            },
            { update_id: 41, my_chat_member: { chat: { id: -2 }, new_chat_member: { status: "kicked" } } },
            { update_id: 42, other: true },
          ],
    }),
  );
  return { store, commit, request, bot: new TelegramBot("5:test", request) };
}

it("retries an uncommitted batch, advances over ignored events and revokes a lost group", async () => {
  const { store, commit, request, bot } = fixture();
  commit.mockRejectedValueOnce(new Error("offline"));
  await expect(bot.poll(store, signal)).rejects.toThrow("offline");
  await bot.poll(store, signal);
  expect(request.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).offset)).toEqual([40, 40]);
  expect(await store.offset()).toBe(43);
  expect(commit).toHaveBeenLastCalledWith([expect.objectContaining({ text: "ok" }), { kind: "lost", chat: "-2" }], 43);
});
it("rejects another bot and refuses malformed responses without logging the token", async () => {
  const { store, commit, request, bot } = fixture();
  await expect(bot.verify(6, signal)).rejects.toThrow("wrong_telegram_identity");
  request.mockResolvedValueOnce(new Response("error", { status: 429 }));
  await expect(bot.poll(store, signal)).rejects.toThrow("telegram_http_429");
  expect(commit).not.toHaveBeenCalled();
});

import { expect, it, vi } from "vitest";
import { MemoryThreadStateStore } from "@megabrain/stream";
import { readThreadPage } from "./thread-history.js";

const key = { tenant: "a", spaceId: "s", threadId: "t" };
const snap = {
  ...key, ready: true, archived: false, title: "Test", updatedAt: "2026-12-30", activeRuns: [],
  messages: [{ seq: 10, id: "10", text: "ok", role: "user" as const }], messageCount: 10,
};
const cursor = async () => "100-1";
const window = { limit: 1 };

it("reads a valid page without querying Temporal and keeps the global page boundary", async () => {
  const load = vi.fn(async () => snap);
  const state = Object.assign(new MemoryThreadStateStore(), { readHistory: vi.fn(async () => snap) });
  const page = await readThreadPage(key, window, state, cursor, load);
  expect(page).toMatchObject({ hasOlder: true, messages: snap.messages, activeRuns: [] });
  expect(load).not.toHaveBeenCalled();
  expect(state.readHistory).toHaveBeenCalledWith({ ...key, cursor: "100-1" }, window);
});

it("falls back on DB failure and only saves a stable idle page", async () => {
  const state = Object.assign(new MemoryThreadStateStore(), {
    readHistory: vi.fn(async () => { throw Error("unavailable"); }), saveHistory: vi.fn(async () => {}),
  });
  const load = vi.fn(async () => snap);
  await readThreadPage(key, window, state, cursor, load, "99-0");
  await readThreadPage(key, window, state, cursor, load, "0-0");
  await readThreadPage(key, window, state, cursor, async () => ({ ...snap, archived: true }));
  await readThreadPage(key, window, state, cursor, async () => ({ ...snap, activeRuns: [{} as never] }));
  await readThreadPage(key, undefined, state, cursor, load);
  expect(state.saveHistory).not.toHaveBeenCalled();
  expect(await readThreadPage(key, window, state, cursor, load)).toBe(snap);
  expect(state.saveHistory).toHaveBeenCalledTimes(1);
});

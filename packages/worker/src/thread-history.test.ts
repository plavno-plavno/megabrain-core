import { afterEach, expect, it, vi } from "vitest";
import { MemoryThreadStateStore } from "@megabrain/stream";
import { createHistoryWriter } from "./thread-history.js";

afterEach(() => vi.useRealTimers());

it("coalesces published turns, ignores personal streams and discards a moving boundary", async () => {
  vi.useFakeTimers();
  const state = Object.assign(new MemoryThreadStateStore(), { saveHistory: vi.fn(async () => {}) });
  const cursor = vi.fn(async () => "2-0");
  const snapshot = vi.fn(async () => ({
    ready: true, archived: false, spaceId: "s", threadId: "t", title: "Title", updatedAt: "time", messageCount: 1,
    activeRuns: [], messages: [{ role: "user" as const, text: "ok", id: "id", seq: 1 }],
  }));
  const writer = createHistoryWriter(state, { cursor, snapshot }, 100);
  const key = "thread/acme/s/t";
  writer.changed("harness/acme/u");
  writer.changed(key);
  await vi.advanceTimersByTimeAsync(80);
  writer.changed(key);
  await vi.advanceTimersByTimeAsync(99);
  expect(snapshot).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(snapshot).toHaveBeenCalledTimes(1);
  expect(state.saveHistory).toHaveBeenCalledWith({ tenant: "acme", spaceId: "s", threadId: "t", cursor: "2-0" },
    1, [expect.objectContaining({ seq: 1 })]);
  cursor.mockResolvedValueOnce("1-0");
  writer.changed(key);
  await vi.advanceTimersByTimeAsync(100);
  expect(state.saveHistory).toHaveBeenCalledTimes(1);
  writer.changed(key);
  writer.stop();
  await vi.advanceTimersByTimeAsync(100);
  expect(snapshot).toHaveBeenCalledTimes(2);
});

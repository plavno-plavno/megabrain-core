import { it, expect } from "vitest";
import type { ShownMessage } from "@megabrain/contracts";
import { schedule, reviewWindow, type Participation, IDLE_MS } from "./participation.js";

it("responds to new activity without a daily counter and backs off after speaking", () => {
  let now = Date.parse("2026-12-24T10:00:00Z");
  const state: Participation = {};
  const messages: ShownMessage[] = [];
  function append() {
    const seq = messages.length + 1;
    messages.push({ role: "user", id: "m" + seq, text: "hello", seq, ts: new Date(now).toISOString(),
      author: { kind: "user", id: "u" + seq, name: "Confidential" }, attachments: ["private.pdf"] });
    schedule(state, messages, "u", now);
  }
  append();
  expect(state.pending?.at).toBe(now + IDLE_MS);
  for (let i = 0; i < 20; i++) {
    for (let n = 0; n < 5; n++) append();
    expect(state.pending?.at).toBe(now + 18000);
    const view = reviewWindow(state, messages, now);
    expect(view.mode).toBe("open");
    expect(JSON.stringify(view)).not.toMatch(/Confidential|private.pdf/);
    expect(view.messages.length).toBeLessThanOrEqual(16);
    state.lastPostSeq = messages.length;
    state.lastReview = state.lastPost = now;
    schedule(state, messages, "u", now);
    expect(state.pending).toBeUndefined();
    now += 75000;
    append();
    expect(reviewWindow(state, messages, now).mode).toBe("reply");
    append(); append();
    expect(reviewWindow(state, messages, now).mode).toBe("reserved");
  }
});

import { threadWindow, type SpaceThreadSnapshot, type ThreadWindow } from "@megabrain/workflows";
import type { ThreadStatePort } from "@megabrain/stream";

/** The live cursor is a version fence, not a message number. Any edit or reaction changes it. */
export async function readThreadPage(
  key: { tenant: string; spaceId: string; threadId: string },
  window: ThreadWindow | undefined,
  state: ThreadStatePort | undefined,
  lastCursor: () => Promise<string | undefined>,
  load: () => Promise<SpaceThreadSnapshot | undefined>,
  boundary?: string,
): Promise<SpaceThreadSnapshot | undefined> {
  if (!window || !("limit" in window) || !window.limit || !state?.readHistory) return load();
  const cursor = boundary ?? await lastCursor().catch(() => undefined);
  if (!cursor || cursor === "0-0") return load();
  const version = { ...key, cursor };
  const saved = await state.readHistory(version, window).catch(() => undefined);
  if (saved && saved.messages.length) {
    const page = threadWindow(saved.messages, window);
    return {
      spaceId: key.spaceId, threadId: key.threadId, ready: true, archived: false, activeRuns: [],
      ...saved, ...page, hasOlder: (page.messages[0]?.seq ?? 1) > 1,
      hasNewer: (page.messages.at(-1)?.seq ?? 0) < saved.messageCount,
    };
  }

  const snap = await load();
  if (snap?.ready && !snap.archived && snap.spaceId === key.spaceId && snap.threadId === key.threadId &&
      !snap.activeRuns.length && snap.messages.length && state.saveHistory) {
    // Never associate a newer transcript with an earlier boundary. No PG write on the critical path.
    void lastCursor().then((after) => {
      if (after === cursor) return state.saveHistory!(version, snap.messageCount, snap.messages);
    }).catch(() => undefined);
  }
  return snap;
}

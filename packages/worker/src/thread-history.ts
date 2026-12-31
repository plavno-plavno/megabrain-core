import type { ThreadStatePort } from "@megabrain/stream";
import type { SpaceThreadSnapshot } from "@megabrain/workflows";

type Thread = { tenant: string; spaceId: string; threadId: string };
type Source = {
  cursor: (key: string) => Promise<string | undefined>;
  snapshot: (key: string) => Promise<SpaceThreadSnapshot>;
};

/** Coalesce final publications. Never make a send or a worker shutdown wait for a refresh. */
export function createHistoryWriter(store: ThreadStatePort | undefined, source: Source, delay = 10_000) {
  const pending = new Map<string, { thread: Thread; at: number }>();
  let timer: NodeJS.Timeout | undefined;
  let busy = false;
  let stopped = false;

  function schedule() {
    if (timer || busy || stopped || !pending.size) return;
    const [key, item] = pending.entries().next().value!;
    timer = setTimeout(() => {
      timer = undefined;
      // A second publication moved this thread to the back of the queue.
      if (pending.get(key) !== item) return schedule();
      pending.delete(key);
      busy = true;
      void refresh(key, item.thread).catch(() => {
        // Read-through recovery in the gateway covers transient errors and process restarts.
      }).finally(() => { busy = false; schedule(); });
    }, Math.max(0, item.at - Date.now()));
    timer.unref();
  }

  async function refresh(key: string, thread: Thread) {
    const cursor = await source.cursor(key);
    if (!cursor || stopped) return;
    const snap = await source.snapshot(key);
    if (stopped || !snap.ready || snap.archived || snap.activeRuns.length || snap.spaceId !== thread.spaceId ||
        snap.threadId !== thread.threadId || cursor !== await source.cursor(key)) return;
    await store?.saveHistory?.({ ...thread, cursor }, snap.messageCount, snap.messages);
  }

  return {
    changed(key: string) {
      if (stopped || !store?.saveHistory) return;
      const parts = /^thread\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(key);
      if (!parts) return;
      pending.delete(key);
      if (pending.size >= 512) pending.delete(pending.keys().next().value!);
      pending.set(key, { thread: { tenant: parts[1]!, spaceId: parts[2]!, threadId: parts[3]! }, at: Date.now() + delay });
      schedule();
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      pending.clear();
    },
  };
}

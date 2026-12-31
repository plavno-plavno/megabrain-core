import type { ShownMessage } from "@megabrain/contracts";

export type ThreadWindow =
  | { limit: number; beforeSeq?: number }
  | { focus: string; seq?: number; radius: number };

// Bound the result before Temporal serializes the query response. A single large message
// must still be returned so that a page can always advance.
export function threadWindow(rows: readonly (ShownMessage & { versions?: unknown })[], query?: ThreadWindow) {
  if (!query) return { messages: rows.map(({ versions: _, ...row }) => row) };
  const seq = (i: number) => rows[i]!.seq ?? i + 1;
  const lowerBound = (target: number) => {
    let lo = 0, hi = rows.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (seq(mid) < target) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  let start = 0, end = rows.length, focus = -1;
  if ("focus" in query) {
    const hint = query.seq === undefined ? -1 : lowerBound(query.seq);
    focus = rows[hint]?.id === query.focus ? hint : rows.findIndex((row) => row.id === query.focus);
    if (focus < 0 && hint >= 0 && hint < rows.length && seq(hint) === query.seq) focus = hint;
    if (focus < 0) return { messages: [], hasOlder: false, hasNewer: false };
    start = Math.max(0, focus - query.radius);
    end = Math.min(end, focus + query.radius + 1);
  } else {
    if (query.beforeSeq !== undefined) end = lowerBound(query.beforeSeq);
    start = Math.max(0, end - query.limit);
  }
  const messages: ShownMessage[] = [];
  let remaining = 512 * 1024;
  // A UTF-16 code unit takes at most three UTF-8 bytes. A focus window grows outwards.
  const add = (i: number, prepend: boolean) => {
    const { versions: _, ...row } = rows[i]!;
    const message = { ...row, seq: seq(i) };
    const bound = 3 * JSON.stringify(message).length;
    if (messages.length && bound > remaining) return false;
    remaining -= bound;
    if (prepend) messages.unshift(message);
    else messages.push(message);
    return true;
  };
  let left = focus < 0 ? end : focus;
  let right = left;
  if (focus >= 0) add(right++, false);
  while (left > start || right < end) {
    if (left > start && !add(left - 1, true)) break;
    if (left > start) left--;
    if (right < end && !add(right, false)) break;
    if (right < end) right++;
  }
  return { messages, hasOlder: left > 0, hasNewer: right < rows.length };
}

import type { ShownMessage, ThreadReview } from "@megabrain/contracts";

const MINUTE = 60_000;
export const IDLE_MS = 4 * 60 * MINUTE;
export const INITIATIVE_PREFIX = "initiative/";
export interface Participation {
  muted?: boolean;
  sinceSeq?: number;
  lastReview?: number;
  lastPost?: number;
  lastPostSeq?: number;
  pending?: { at: number; stage: ThreadReview["stage"]; userId: string };
}

// Only a human message can open a new opportunity. Task results can postpone it,
// while an unsolicited post consumes it permanently, even across Continue-As-New.
export function schedule(state: Participation, messages: readonly ShownMessage[], userId: string, now: number) {
  delete state.pending;
  if (state.muted) return;
  const recent = messages.slice(-16).filter(m => (m.seq ?? 0) > (state.sinceSeq ?? 0));
  const humans = recent.filter(m => m.role === "user" && (m.seq ?? 0) > (state.lastPostSeq ?? 0) && m.text.trim());
  if (!humans.length) return;
  const last = recent.at(-1)!;
  const hot = humans.filter(m => m.ts && now - Date.parse(m.ts) <= 2 * MINUTE).length >= 5;
  const possibleReply = state.lastPost !== undefined && now - state.lastPost < 10 * MINUTE && humans.length <= 2;
  const pause = possibleReply || humans.length >= 2 || last.role === "assistant";
  // In busy threads look for a natural gap. A short reply can be acknowledged
  // promptly, but speculative reviews of ordinary chatter are spaced out.
  const delay = hot ? 18_000 : possibleReply ? 30_000 : 90_000;
  const cooldown = possibleReply ? 30_000 : hot ? MINUTE : 3 * MINUTE;
  state.pending = pause
    ? { stage: "pause", userId, at: Math.max(now + delay, (state.lastReview ?? 0) + cooldown) }
    : { stage: "idle", userId, at: now + IDLE_MS };
}

export function reviewWindow(state: Participation, messages: readonly ShownMessage[], now: number): Pick<ThreadReview, "mode" | "messages"> {
  const recent = messages.slice(-16).filter(m => (m.seq ?? 0) > (state.sinceSeq ?? 0));
  const people = new Map<string, number>();
  const rows: ThreadReview["messages"] = [];
  let humanCount = 0;
  for (const m of recent) {
    if (!m.author || !m.seq || !m.text.trim()) continue;
    const human = m.author.kind === "user";
    if (human) {
      if (!people.has(m.author.id)) people.set(m.author.id, people.size + 1);
      if (m.seq > (state.lastPostSeq ?? 0)) humanCount++;
    }
    const kind = human ? "human" : m.author.id !== "harness" ? "agent" :
      m.id.startsWith(INITIATIVE_PREFIX) && !m.runId ? "initiative" : "orchestrator";
    // Never include attachment references, raw user IDs or private context.
    const speaker = human ? "P" + people.get(m.author.id) : kind === "agent" ? m.author.name.slice(0, 80) : "harness";
    const text = m.text.length > 900 ? m.text.slice(0, 450) + " … " + m.text.slice(-450) : m.text;
    rows.push({ kind, seq: m.seq, speaker, text });
  }
  const sincePost = now - (state.lastPost ?? 0);
  const mode = !state.lastPost || humanCount >= 5 || sincePost >= 30 * MINUTE ? "open"
    : humanCount <= 2 && sincePost < 10 * MINUTE ? "reply" : "reserved";
  return { messages: rows, mode };
}

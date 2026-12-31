import type { AuthorAttribution, ShownMessage, SpaceUnreadSummary, ThreadNotifyMode, ThreadReader, ThreadSummary } from "@megabrain/contracts";

export interface UpsertThreadInput {
  readonly tenant: string;
  readonly spaceId: string;
  readonly threadId: string;
  readonly title: string;
  readonly updatedAt: string;
  readonly latestSeq?: number;
}

export interface RecordThreadMessageInput {
  readonly tenant: string;
  readonly spaceId: string;
  readonly threadId: string;
  readonly title?: string;
  readonly seq: number;
  readonly messageId: string;
  readonly ts: string;
  readonly author: AuthorAttribution;
  readonly preview: string;
  readonly mentionedUserIds?: readonly string[];
  readonly autoReadUserId?: string;
}

export interface MarkReadInput {
  readonly tenant: string;
  readonly spaceId: string;
  readonly threadId: string;
  readonly userId: string;
  readonly seq: number;
}

export interface MarkReadResult {
  readonly userLastReadSeq: number;
  readonly maxReadSeq: number;
  readonly maxReadByUser: string | null;
  readonly secondReadSeq: number;
  readonly watermarkChanged: boolean;
  readonly userCursorAdvanced: boolean;
}

export interface ThreadReadMeta {
  readonly lastReadSeq: number;
  readonly otherReadWatermark: number;
}

export interface HistoryKey {
  tenant: string;
  spaceId: string;
  threadId: string;
  cursor: string;
}

export interface HistoryRows {
  title: string;
  updatedAt: string;
  messageCount: number;
  messages: ShownMessage[];
}

export interface ThreadStatePort {
  readHistory?(key: HistoryKey, window: { limit: number; beforeSeq?: number }): Promise<HistoryRows | undefined>;
  saveHistory?(key: HistoryKey, count: number, messages: readonly ShownMessage[]): Promise<void>;
  upsertThread(input: UpsertThreadInput): Promise<void>;
  recordMessage(input: RecordThreadMessageInput): Promise<MarkReadResult>;
  markRead(input: MarkReadInput): Promise<MarkReadResult>;
  setNotifyMode(input: {
    readonly tenant: string;
    readonly spaceId: string;
    readonly threadId: string;
    readonly userId: string;
    readonly mode: ThreadNotifyMode;
  }): Promise<void>;
  archiveThread(input: { readonly tenant: string; readonly spaceId: string; readonly threadId: string }): Promise<void>;
  listThreads(input: {
    readonly tenant: string;
    readonly spaceId: string;
    readonly userId: string;
    readonly limit?: number;
  }): Promise<ThreadSummary[]>;
  getThreadReadMeta(input: {
    readonly tenant: string;
    readonly spaceId: string;
    readonly threadId: string;
    readonly userId: string;
  }): Promise<ThreadReadMeta>;
  getSpaceUnreadSummaries(input: {
    readonly tenant: string;
    readonly userId: string;
    readonly spaceIds: readonly string[];
  }): Promise<SpaceUnreadSummary[]>;
  listReaders(input: {
    readonly tenant: string;
    readonly spaceId: string;
    readonly threadId: string;
    readonly seq: number;
    readonly limit?: number;
  }): Promise<ThreadReader[]>;
  close?(): Promise<void>;
}

/** O(1) computation of the highest seq read by any other thread participant (excluding self). */
export function computeOtherReadWatermark(
  selfUserId: string,
  maxReadSeq: number,
  maxReadByUser: string | null | undefined,
  secondReadSeq: number,
): number {
  return selfUserId && maxReadByUser === selfUserId ? secondReadSeq : maxReadSeq;
}

/** Truncates text to a single-line preview for notifications and the thread list. */
export function compactThreadPreview(text: string, maxChars = 120): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars - 1)}…`;
}

interface ThreadRow {
  tenant: string;
  spaceId: string;
  threadId: string;
  title: string;
  latestSeq: number;
  latestMsgAt: string;
  latestPreview?: string;
  maxReadSeq: number;
  maxReadByUser: string | null;
  secondReadSeq: number;
  archived: boolean;
}

interface ReadStateRow {
  lastReadSeq: number;
  baselineSeq: number;
  notifyMode: ThreadNotifyMode;
  updatedAt: string;
}

interface MentionRow {
  seq: number;
  messageId: string;
  authorName: string;
}

/** Pure in-memory `ThreadStatePort` implementation (matching SQL `Top-2 Watermark` semantics for tests and fallback). */
export class MemoryThreadStateStore implements ThreadStatePort {
  private readonly threads = new Map<string, ThreadRow>();
  private readonly reads = new Map<string, ReadStateRow>();
  private readonly mentions = new Map<string, MentionRow[]>();

  private threadKey(tenant: string, spaceId: string, threadId: string): string {
    return `${tenant}\0${spaceId}\0${threadId}`;
  }

  private readKey(tenant: string, spaceId: string, threadId: string, userId: string): string {
    return `${tenant}\0${spaceId}\0${threadId}\0${userId}`;
  }

  async upsertThread(input: UpsertThreadInput): Promise<void> {
    const key = this.threadKey(input.tenant, input.spaceId, input.threadId);
    const existing = this.threads.get(key);
    const seq = Math.max(existing?.latestSeq ?? 0, input.latestSeq ?? 0);
    if (!existing) {
      this.threads.set(key, {
        tenant: input.tenant,
        spaceId: input.spaceId,
        threadId: input.threadId,
        title: input.title,
        latestSeq: seq,
        latestMsgAt: input.updatedAt,
        maxReadSeq: 0,
        maxReadByUser: null,
        secondReadSeq: 0,
        archived: false,
      });
      return;
    }
    if (input.title) existing.title = input.title;
    existing.latestSeq = seq;
    if (input.updatedAt > existing.latestMsgAt) existing.latestMsgAt = input.updatedAt;
  }

  async recordMessage(input: RecordThreadMessageInput): Promise<MarkReadResult> {
    const key = this.threadKey(input.tenant, input.spaceId, input.threadId);
    const row = this.threads.get(key) ?? {
      tenant: input.tenant,
      spaceId: input.spaceId,
      threadId: input.threadId,
      title: input.title ?? input.threadId,
      latestSeq: 0,
      latestMsgAt: input.ts,
      maxReadSeq: 0,
      maxReadByUser: null,
      secondReadSeq: 0,
      archived: false,
    };
    if (input.title) row.title = input.title;
    if (input.seq >= row.latestSeq) {
      row.latestSeq = input.seq;
      row.latestMsgAt = input.ts;
      row.latestPreview = compactThreadPreview(input.preview);
    }
    row.archived = false;
    this.threads.set(key, row);

    for (const uid of input.mentionedUserIds ?? []) {
      if (!uid || uid === input.author.id) continue;
      const mKey = this.readKey(input.tenant, input.spaceId, input.threadId, uid);
      const list = this.mentions.get(mKey) ?? [];
      if (!list.some((m) => m.seq === input.seq)) {
        list.push({ seq: input.seq, messageId: input.messageId, authorName: input.author.name });
        this.mentions.set(mKey, list);
      }
    }

    if (input.autoReadUserId) {
      return this.markRead({
        tenant: input.tenant,
        spaceId: input.spaceId,
        threadId: input.threadId,
        userId: input.autoReadUserId,
        seq: input.seq,
      });
    }

    return {
      userLastReadSeq: 0,
      maxReadSeq: row.maxReadSeq,
      maxReadByUser: row.maxReadByUser,
      secondReadSeq: row.secondReadSeq,
      watermarkChanged: false,
      userCursorAdvanced: false,
    };
  }

  async markRead(input: MarkReadInput): Promise<MarkReadResult> {
    const rKey = this.readKey(input.tenant, input.spaceId, input.threadId, input.userId);
    const prev = this.reads.get(rKey) ?? {
      lastReadSeq: 0,
      baselineSeq: 0,
      notifyMode: "all" as const,
      updatedAt: new Date(0).toISOString(),
    };
    const nextReadSeq = Math.max(prev.lastReadSeq, input.seq);
    const userCursorAdvanced = nextReadSeq > prev.lastReadSeq;
    const now = new Date().toISOString();
    this.reads.set(rKey, {
      ...prev,
      lastReadSeq: nextReadSeq,
      updatedAt: userCursorAdvanced ? now : prev.updatedAt,
    });

    const mList = this.mentions.get(rKey);
    if (mList?.length) {
      const kept = mList.filter((m) => m.seq > nextReadSeq);
      if (kept.length > 0) this.mentions.set(rKey, kept);
      else this.mentions.delete(rKey);
    }

    const tKey = this.threadKey(input.tenant, input.spaceId, input.threadId);
    const t = this.threads.get(tKey);
    if (!t) {
      return {
        userLastReadSeq: nextReadSeq,
        maxReadSeq: 0,
        maxReadByUser: null,
        secondReadSeq: 0,
        watermarkChanged: false,
        userCursorAdvanced,
      };
    }

    let watermarkChanged = false;
    if (nextReadSeq > t.maxReadSeq) {
      if (t.maxReadByUser && t.maxReadByUser !== input.userId) {
        t.secondReadSeq = t.maxReadSeq;
      }
      t.maxReadByUser = input.userId;
      t.maxReadSeq = nextReadSeq;
      watermarkChanged = true;
    } else if (t.maxReadByUser !== input.userId && nextReadSeq > t.secondReadSeq) {
      t.secondReadSeq = nextReadSeq;
      watermarkChanged = true;
    }

    return {
      userLastReadSeq: nextReadSeq,
      maxReadSeq: t.maxReadSeq,
      maxReadByUser: t.maxReadByUser,
      secondReadSeq: t.secondReadSeq,
      watermarkChanged,
      userCursorAdvanced,
    };
  }

  async setNotifyMode(input: {
    readonly tenant: string;
    readonly spaceId: string;
    readonly threadId: string;
    readonly userId: string;
    readonly mode: ThreadNotifyMode;
  }): Promise<void> {
    const rKey = this.readKey(input.tenant, input.spaceId, input.threadId, input.userId);
    const prev = this.reads.get(rKey) ?? {
      lastReadSeq: 0,
      baselineSeq: 0,
      notifyMode: "all" as const,
      updatedAt: new Date().toISOString(),
    };
    this.reads.set(rKey, { ...prev, notifyMode: input.mode });
  }

  async archiveThread(input: { readonly tenant: string; readonly spaceId: string; readonly threadId: string }): Promise<void> {
    const t = this.threads.get(this.threadKey(input.tenant, input.spaceId, input.threadId));
    if (t) t.archived = true;
    const prefix = `${input.tenant}\0${input.spaceId}\0${input.threadId}\0`;
    for (const k of this.mentions.keys()) {
      if (k.startsWith(prefix)) this.mentions.delete(k);
    }
  }

  async listThreads(input: {
    readonly tenant: string;
    readonly spaceId: string;
    readonly userId: string;
    readonly limit?: number;
  }): Promise<ThreadSummary[]> {
    const out: ThreadSummary[] = [];
    for (const t of this.threads.values()) {
      if (t.tenant !== input.tenant || t.spaceId !== input.spaceId || t.archived) continue;
      const rKey = this.readKey(input.tenant, input.spaceId, t.threadId, input.userId);
      const r = this.reads.get(rKey);
      const floor = Math.max(r?.lastReadSeq ?? 0, r?.baselineSeq ?? 0);
      const unreadCount = Math.max(0, t.latestSeq - floor);
      const unreadMentions = (this.mentions.get(rKey) ?? []).filter((m) => m.seq > floor).length;
      out.push({
        id: t.threadId,
        spaceId: t.spaceId,
        title: t.title,
        updatedAt: t.latestMsgAt,
        messageCount: t.latestSeq,
        latestSeq: t.latestSeq,
        unreadCount,
        unreadMentions,
        lastReadSeq: r?.lastReadSeq ?? 0,
        otherReadWatermark: computeOtherReadWatermark(input.userId, t.maxReadSeq, t.maxReadByUser, t.secondReadSeq),
        notifyMode: r?.notifyMode ?? "all",
        ...(t.latestPreview ? { lastPreview: t.latestPreview } : {}),
      });
    }
    out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return out.slice(0, input.limit ?? 500);
  }

  async getThreadReadMeta(input: {
    readonly tenant: string;
    readonly spaceId: string;
    readonly threadId: string;
    readonly userId: string;
  }): Promise<ThreadReadMeta> {
    const t = this.threads.get(this.threadKey(input.tenant, input.spaceId, input.threadId));
    const r = this.reads.get(this.readKey(input.tenant, input.spaceId, input.threadId, input.userId));
    return {
      lastReadSeq: r?.lastReadSeq ?? 0,
      otherReadWatermark: t ? computeOtherReadWatermark(input.userId, t.maxReadSeq, t.maxReadByUser, t.secondReadSeq) : 0,
    };
  }

  async getSpaceUnreadSummaries(input: {
    readonly tenant: string;
    readonly userId: string;
    readonly spaceIds: readonly string[];
  }): Promise<SpaceUnreadSummary[]> {
    const wanted = new Set(input.spaceIds);
    const bySpace = new Map<string, { unreadCount: number; unreadMentions: number; latestMsgAt?: string }>();
    for (const sid of input.spaceIds) bySpace.set(sid, { unreadCount: 0, unreadMentions: 0 });

    for (const t of this.threads.values()) {
      if (t.tenant !== input.tenant || t.archived || !wanted.has(t.spaceId)) continue;
      const rKey = this.readKey(input.tenant, t.spaceId, t.threadId, input.userId);
      const r = this.reads.get(rKey);
      const mode = r?.notifyMode ?? "all";
      const floor = Math.max(r?.lastReadSeq ?? 0, r?.baselineSeq ?? 0);
      const unreadMentions = (this.mentions.get(rKey) ?? []).filter((m) => m.seq > floor).length;
      const unreadMsgs = mode === "muted" ? 0 : mode === "mentions" ? unreadMentions : Math.max(0, t.latestSeq - floor);
      const agg = bySpace.get(t.spaceId)!;
      agg.unreadCount += unreadMsgs;
      agg.unreadMentions += unreadMentions;
      if (!agg.latestMsgAt || t.latestMsgAt > agg.latestMsgAt) agg.latestMsgAt = t.latestMsgAt;
    }

    return [...bySpace.entries()].map(([spaceId, agg]) => ({
      spaceId,
      unreadCount: agg.unreadCount,
      unreadMentions: agg.unreadMentions,
      ...(agg.latestMsgAt ? { latestMsgAt: agg.latestMsgAt } : {}),
    }));
  }

  async listReaders(input: {
    readonly tenant: string;
    readonly spaceId: string;
    readonly threadId: string;
    readonly seq: number;
    readonly limit?: number;
  }): Promise<ThreadReader[]> {
    const prefix = `${input.tenant}\0${input.spaceId}\0${input.threadId}\0`;
    const out: ThreadReader[] = [];
    for (const [k, r] of this.reads.entries()) {
      if (!k.startsWith(prefix) || r.lastReadSeq < input.seq) continue;
      const userId = k.slice(prefix.length);
      out.push({ userId, readAt: r.updatedAt });
    }
    out.sort((a, b) => b.readAt.localeCompare(a.readAt));
    return out.slice(0, input.limit ?? 100);
  }
}

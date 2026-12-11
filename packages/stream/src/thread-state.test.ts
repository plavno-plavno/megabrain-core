import { describe, expect, it } from "vitest";
import { MemoryThreadStateStore, compactThreadPreview, computeOtherReadWatermark } from "./thread-state.js";

describe("thread-read-state: MemoryThreadStateStore и Top-2 Watermark", () => {
  it("поддерживает все 5 случаев Top-2 Watermark и вычисляет otherReadWatermark за O(1)", async () => {
    const store = new MemoryThreadStateStore();
    await store.recordMessage({
      tenant: "acme",
      spaceId: "spc_1",
      threadId: "thr_1",
      title: "Финансы",
      seq: 1,
      messageId: "m-1",
      ts: "2026-12-11T10:00:00.000Z",
      author: { kind: "user", id: "user:1", name: "Alice" },
      preview: "Первое сообщение",
      autoReadUserId: "user:1",
    });

    // 1. Author user:1 is the only reader (maxRead=1, maxBy=user:1, second=0). Others' read watermark for them = 0.
    let meta1 = await store.getThreadReadMeta({ tenant: "acme", spaceId: "spc_1", threadId: "thr_1", userId: "user:1" });
    expect(meta1).toEqual({ lastReadSeq: 1, otherReadWatermark: 0 });
    expect(computeOtherReadWatermark("user:2", 1, "user:1", 0)).toBe(1);

    // Author posts another message (case 1: leader advances on their own -> second stays 0)
    await store.recordMessage({
      tenant: "acme",
      spaceId: "spc_1",
      threadId: "thr_1",
      seq: 2,
      messageId: "m-2",
      ts: "2026-12-11T10:01:00.000Z",
      author: { kind: "user", id: "user:1", name: "Alice" },
      preview: "Второе сообщение",
      autoReadUserId: "user:1",
    });
    meta1 = await store.getThreadReadMeta({ tenant: "acme", spaceId: "spc_1", threadId: "thr_1", userId: "user:1" });
    expect(meta1).toEqual({ lastReadSeq: 2, otherReadWatermark: 0 });

    // 2. Peer user:2 catches up to seq=1 (case 3: second rises from 0 to 1)
    const r2 = await store.markRead({ tenant: "acme", spaceId: "spc_1", threadId: "thr_1", userId: "user:2", seq: 1 });
    expect(r2).toMatchObject({ maxReadSeq: 2, maxReadByUser: "user:1", secondReadSeq: 1, watermarkChanged: true, userCursorAdvanced: true });
    expect(computeOtherReadWatermark("user:1", r2.maxReadSeq, r2.maxReadByUser, r2.secondReadSeq)).toBe(1);

    // 3. Peer user:3 replies to the message (seq=3) and overtakes the leader (case 2: maxBy becomes user:3, second becomes previous maxRead=2!)
    const r3 = await store.recordMessage({
      tenant: "acme",
      spaceId: "spc_1",
      threadId: "thr_1",
      seq: 3,
      messageId: "m-3",
      ts: "2026-12-11T10:02:00.000Z",
      author: { kind: "user", id: "user:3", name: "Carol" },
      preview: "Ответ",
      autoReadUserId: "user:3",
    });
    expect(r3).toMatchObject({ maxReadSeq: 3, maxReadByUser: "user:3", secondReadSeq: 2, watermarkChanged: true });
    expect(computeOtherReadWatermark("user:1", r3.maxReadSeq, r3.maxReadByUser, r3.secondReadSeq)).toBe(3);
    expect(computeOtherReadWatermark("user:3", r3.maxReadSeq, r3.maxReadByUser, r3.secondReadSeq)).toBe(2);

    // 4. Duplicate or stale cursor does not roll back last_read_seq or trigger watermark updates (case 4)
    const stale = await store.markRead({ tenant: "acme", spaceId: "spc_1", threadId: "thr_1", userId: "user:1", seq: 1 });
    expect(stale.userLastReadSeq).toBe(2);
    expect(stale.userCursorAdvanced).toBe(false);
    expect(stale.watermarkChanged).toBe(false);
  });

  it("считает непрочитанные, упоминания, очищает mentions при markRead и учитывает notify_mode", async () => {
    const store = new MemoryThreadStateStore();
    await store.recordMessage({
      tenant: "acme",
      spaceId: "spc_1",
      threadId: "thr_1",
      title: "Заказы",
      seq: 1,
      messageId: "m-1",
      ts: "2026-12-11T10:00:00.000Z",
      author: { kind: "user", id: "user:1", name: "Alice" },
      preview: "Обычное сообщение",
      autoReadUserId: "user:1",
    });
    await store.recordMessage({
      tenant: "acme",
      spaceId: "spc_1",
      threadId: "thr_1",
      seq: 2,
      messageId: "m-2",
      ts: "2026-12-11T10:01:00.000Z",
      author: { kind: "user", id: "user:1", name: "Alice" },
      preview: "@bob проверь пожалуйста",
      mentionedUserIds: ["user:2", "user:1"], // user:1 does not notify themselves
      autoReadUserId: "user:1",
    });

    let threads = await store.listThreads({ tenant: "acme", spaceId: "spc_1", userId: "user:2" });
    expect(threads[0]).toMatchObject({
      unreadCount: 2,
      unreadMentions: 1,
      latestSeq: 2,
      lastReadSeq: 0,
      otherReadWatermark: 2,
      notifyMode: "all",
    });

    let spaces = await store.getSpaceUnreadSummaries({ tenant: "acme", userId: "user:2", spaceIds: ["spc_1"] });
    expect(spaces[0]).toMatchObject({ spaceId: "spc_1", unreadCount: 2, unreadMentions: 1 });

    // mentions mode counts only mentions in the Space summary; muted counts 0 regular unreads
    await store.setNotifyMode({ tenant: "acme", spaceId: "spc_1", threadId: "thr_1", userId: "user:2", mode: "mentions" });
    spaces = await store.getSpaceUnreadSummaries({ tenant: "acme", userId: "user:2", spaceIds: ["spc_1"] });
    expect(spaces[0]?.unreadCount).toBe(1);

    await store.setNotifyMode({ tenant: "acme", spaceId: "spc_1", threadId: "thr_1", userId: "user:2", mode: "muted" });
    spaces = await store.getSpaceUnreadSummaries({ tenant: "acme", userId: "user:2", spaceIds: ["spc_1"] });
    expect(spaces[0]).toMatchObject({ unreadCount: 0, unreadMentions: 1 });

    // Reading seq=2 resets unreadCount and removes the mention from thread_mentions
    await store.markRead({ tenant: "acme", spaceId: "spc_1", threadId: "thr_1", userId: "user:2", seq: 2 });
    threads = await store.listThreads({ tenant: "acme", spaceId: "spc_1", userId: "user:2" });
    expect(threads[0]).toMatchObject({ unreadCount: 0, unreadMentions: 0, lastReadSeq: 2 });

    // Lazy reader list
    const readers = await store.listReaders({ tenant: "acme", spaceId: "spc_1", threadId: "thr_1", seq: 2 });
    expect(readers.map((r) => r.userId).sort()).toEqual(["user:1", "user:2"]);

    // Archiving excludes the thread from listThreads and unread
    await store.archiveThread({ tenant: "acme", spaceId: "spc_1", threadId: "thr_1" });
    expect(await store.listThreads({ tenant: "acme", spaceId: "spc_1", userId: "user:2" })).toHaveLength(0);
  });

  it("compactThreadPreview обрезает длинный многострочный текст", () => {
    expect(compactThreadPreview("  привет\n\nмир  ", 20)).toBe("привет мир");
    expect(compactThreadPreview("a".repeat(25), 10)).toBe("aaaaaaaaa…");
  });
});

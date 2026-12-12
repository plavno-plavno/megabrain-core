import { describe, expect, it, vi } from "vitest";
import { withAttachments } from "@megabrain/contracts";
import { MemoryThreadStateStore, MemoryWorkspaceSearchStore, type RedisStreamPort } from "@megabrain/stream";
import { createStreamActivities } from "./stream-sink.js";

function fakeStreamPort(): RedisStreamPort {
  return {
    publish: vi.fn(async () => "1-0"),
  } as unknown as RedisStreamPort;
}

describe("workspace-search: индексация в stream-sink.ts", () => {
  it("индексирует личный диалог и сообщения без <attachments>-разметки, сохраняя имена файлов", async () => {
    const search = new MemoryWorkspaceSearchStore();
    const acts = createStreamActivities(fakeStreamPort(), undefined, { workspaceSearch: search });

    await acts.publishStream({
      streamKey: "harness/acme/user:42",
      events: [],
      personalMeta: {
        tenant: "acme",
        userId: "user:42",
        conversationId: "conv-1",
        title: "Договор Ромашка",
        updatedAt: "2026-12-11T10:00:00.000Z",
        messages: [
          {
            role: "user",
            messageId: "0",
            seq: 1,
            text: withAttachments("Проверь сроки поставки", ["inbox/спецификация-alpha.docx"]),
            ts: "2026-12-11T10:00:00.000Z",
          },
          {
            role: "assistant",
            messageId: "3",
            seq: 2,
            text: "Срок поставки — 30 дней по INV-2026-042.",
            ts: "2026-12-11T10:00:05.000Z",
          },
        ],
      },
    });

    // Search by attachment filename succeeds and never leaks `<attachments>` or `space.read`.
    const byFile = await search.search({
      tenant: "acme",
      allowedScopes: ["personal:user:42"],
      query: "спецификация-alpha.docx",
      limit: 10,
      offset: 0,
    });
    expect(byFile.hits).toHaveLength(1);
    expect(byFile.hits[0]).toMatchObject({
      kind: "personal_message",
      scope: "personal",
      conversationId: "conv-1",
      messageId: "0",
      seq: 1,
    });
    expect(byFile.hits[0]?.snippet).not.toContain("<attachments>");
    expect(byFile.hits[0]?.snippet).not.toContain("space.read");

    const byCode = await search.search({
      tenant: "acme",
      allowedScopes: ["personal:user:42"],
      query: "INV-2026-042",
      limit: 10,
      offset: 0,
    });
    expect(byCode.hits).toHaveLength(1);
    expect(byCode.hits[0]).toMatchObject({
      kind: "personal_message",
      conversationId: "conv-1",
      messageId: "3",
      seq: 2,
    });
  });

  it("индексирует треды и сообщения Space (с runId как ShownMessage.id) и очищает тред при archiveThread", async () => {
    const search = new MemoryWorkspaceSearchStore();
    const threadState = new MemoryThreadStateStore();
    const acts = createStreamActivities(fakeStreamPort(), undefined, { workspaceSearch: search, threadState });

    await acts.publishStream({
      streamKey: "thread/acme/spc_1/thr_1",
      events: [
        {
          type: "thread.message",
          messageId: "m-1",
          spaceId: "spc_1",
          threadId: "thr_1",
          author: { kind: "user", id: "user:42", name: "Анна" },
          text: "Коллеги, проверьте контракт",
          attachments: ["docs/contract-q4.pdf"],
          seq: 1,
          ts: "2026-12-11T10:10:00.000Z",
        },
        {
          type: "assistant.message",
          responseId: "thread/acme/spc_1/thr_1#task:run-99",
          spaceId: "spc_1",
          threadId: "thr_1",
          runId: "run-99",
          author: { kind: "agent", id: "sales-report", name: "Аналитик", agentVersion: 2 },
          text: "Контракт INV-2026-042 подтверждён.",
          seq: 2,
          ts: "2026-12-11T10:10:10.000Z",
        },
      ],
      threadMeta: { tenant: "acme", title: "Квартальные контракты", autoReadUserId: "user:42" },
    });

    const found = await search.search({
      tenant: "acme",
      allowedScopes: ["shared:spc_1"],
      query: "INV-2026-042",
      limit: 10,
      offset: 0,
    });
    expect(found.hits).toHaveLength(1);
    expect(found.hits[0]).toMatchObject({
      kind: "thread_message",
      scope: "space",
      spaceId: "spc_1",
      threadId: "thr_1",
      threadTitle: "Квартальные контракты",
      messageId: "run-99", // Matches ShownMessage.id in spaceThreadWorkflow
      seq: 2,
      author: { kind: "agent", id: "sales-report", name: "Аналитик" },
    });

    // Archiving thread immediately wipes thread + all thread_message rows.
    await acts.publishStream({
      streamKey: "thread/acme/spc_1/thr_1",
      events: [],
      archiveThread: { tenant: "acme", spaceId: "spc_1", threadId: "thr_1" },
    });

    const afterArchive = await search.search({
      tenant: "acme",
      allowedScopes: ["shared:spc_1"],
      query: "контракт",
      limit: 10,
      offset: 0,
    });
    expect(afterArchive.hits).toHaveLength(0);
    expect(afterArchive.totalByCategory.threads).toBe(0);
  });

  it("сбой WorkspaceSearchStore выполняется в best-effort и не ломает публикацию потока", async () => {
    const brokenSearch = {
      upsert: vi.fn(async () => {
        throw new Error("db down");
      }),
      upsertMany: vi.fn(async () => {
        throw new Error("db down");
      }),
      deleteDocument: vi.fn(async () => undefined),
      deleteThread: vi.fn(async () => {
        throw new Error("db down");
      }),
      deleteScope: vi.fn(async () => undefined),
      search: vi.fn(),
    };
    const port = fakeStreamPort();
    const acts = createStreamActivities(port, undefined, { workspaceSearch: brokenSearch });

    await expect(
      acts.publishStream({
        streamKey: "harness/acme/user:42",
        events: [{ type: "assistant.message", responseId: "r-1", text: "Привет" }],
        personalMeta: {
          tenant: "acme",
          userId: "user:42",
          conversationId: "c-1",
          title: "Привет",
          updatedAt: "2026-12-11T10:00:00.000Z",
          messages: [{ role: "assistant", messageId: "1", seq: 2, text: "Привет" }],
        },
      }),
    ).resolves.toBeUndefined();
    expect(port.publish).toHaveBeenCalledTimes(1);
  });
});

import { describe, expect, it } from "vitest";
import {
  ApprovalRequest,
  ApprovalResolved,
  PROTOCOL_VERSION,
  ServerMessage,
  StreamEvent,
  parseClientMessage,
} from "./protocol.js";
import { FsReadArgs, FsSearchArgs, FsUploadArgs, FsUploadResult, LOCAL_TOOL_SCHEMAS } from "./device-tools.js";

describe("client-gateway: Известный тип сообщения", () => {
  it("user.message: валидное сообщение пользователя", () => {
    const raw = JSON.stringify({ type: "user.message", clientMessageId: "m1", text: "привет" });
    const res = parseClientMessage(raw);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.message.type).toBe("user.message");
      expect(res.message.clientMessageId).toBe("m1");
      expect(res.message.text).toBe("привет");
    }
  });

  it("client.hello: валидное приветствие с capabilities и roots", () => {
    const raw = JSON.stringify({
      type: "client.hello",
      protocol: PROTOCOL_VERSION,
      deviceId: "dev-1",
      capabilities: ["fs.read"],
      roots: [{ id: "r1", name: "Docs", path: "/home/user/docs" }],
    });
    const res = parseClientMessage(raw);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.message.type).toBe("client.hello");
      expect(res.message.protocol).toBe(1);
      expect(res.message.deviceId).toBe("dev-1");
      expect(res.message.capabilities).toEqual(["fs.read"]);
      expect(res.message.roots).toEqual([{ id: "r1", name: "Docs", path: "/home/user/docs" }]);
    }
  });

  it("approval.decision: approve", () => {
    const raw = JSON.stringify({
      type: "approval.decision",
      requestId: "req-1",
      decisionId: "dec-1",
      decision: "approve",
    });
    const res = parseClientMessage(raw);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.message.type).toBe("approval.decision");
      expect(res.message.decision).toBe("approve");
    }
  });

  it("approval.decision: reject", () => {
    const raw = JSON.stringify({
      type: "approval.decision",
      requestId: "req-2",
      decisionId: "dec-2",
      decision: "reject",
    });
    const res = parseClientMessage(raw);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.message.type).toBe("approval.decision");
      expect(res.message.decision).toBe("reject");
    }
  });

  it("task.cancel: отмена задачи", () => {
    const raw = JSON.stringify({ type: "task.cancel", taskId: "t1" });
    const res = parseClientMessage(raw);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.message.type).toBe("task.cancel");
      expect(res.message.taskId).toBe("t1");
    }
  });

  it("task.pause: пауза задачи", () => {
    const raw = JSON.stringify({ type: "task.pause", taskId: "t2" });
    const res = parseClientMessage(raw);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.message.type).toBe("task.pause");
      expect(res.message.taskId).toBe("t2");
    }
  });

  it("stream.resume: с курсором", () => {
    const raw = JSON.stringify({ type: "stream.resume", cursor: "cur-1" });
    const res = parseClientMessage(raw);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.message.type).toBe("stream.resume");
      expect(res.message.cursor).toBe("cur-1");
    }
  });

  it("stream.resume: без курсора", () => {
    const raw = JSON.stringify({ type: "stream.resume" });
    const res = parseClientMessage(raw);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.message.type).toBe("stream.resume");
      expect(res.message.cursor).toBeUndefined();
    }
  });

  it("device.result: ok:true с result", () => {
    const raw = JSON.stringify({
      type: "device.result",
      callId: "call-1",
      ok: true,
      result: { entries: [] },
    });
    const res = parseClientMessage(raw);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.message.type).toBe("device.result");
      expect(res.message.ok).toBe(true);
      expect(res.message.result).toEqual({ entries: [] });
    }
  });

  it("device.result: ok:false с error code denied_by_user", () => {
    const raw = JSON.stringify({
      type: "device.result",
      callId: "call-2",
      ok: false,
      error: { code: "denied_by_user", message: "user denied" },
    });
    const res = parseClientMessage(raw);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.message.type).toBe("device.result");
      expect(res.message.ok).toBe(false);
      expect(res.message.error.code).toBe("denied_by_user");
    }
  });
});

describe("client-gateway: Неизвестный тип сообщения", () => {
  it("foo.bar: неизвестный тип", () => {
    const raw = JSON.stringify({ type: "foo.bar", data: {} });
    const res = parseClientMessage(raw);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.type).toBe("error");
      expect(res.error.code).toBe("unknown_type");
      expect(res.error.ref).toBe("foo.bar");
    }
  });
});

describe("client-gateway: Некорректный конверт", () => {
  it("не-JSON строка", () => {
    const res = parseClientMessage("not json at all");
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe("invalid_message");
    }
  });

  it("JSON массив", () => {
    const res = parseClientMessage(JSON.stringify([1, 2, 3]));
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe("invalid_message");
    }
  });

  it("объект без поля type", () => {
    const res = parseClientMessage(JSON.stringify({ foo: "bar" }));
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe("invalid_message");
    }
  });

  it("user.message с пустым text", () => {
    const raw = JSON.stringify({ type: "user.message", clientMessageId: "m1", text: "" });
    const res = parseClientMessage(raw);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe("invalid_message");
      expect(res.error.message).toContain("text");
    }
  });

  it("client.hello с capability fs.write (недопустимо на этапе 1)", () => {
    const raw = JSON.stringify({
      type: "client.hello",
      protocol: PROTOCOL_VERSION,
      deviceId: "dev-1",
      capabilities: ["fs.write"],
      roots: [],
    });
    const res = parseClientMessage(raw);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe("invalid_message");
      expect(res.error.message).toContain("capabilities.0");
    }
  });

  it("client.hello с protocol 2", () => {
    const raw = JSON.stringify({
      type: "client.hello",
      protocol: 2,
      deviceId: "dev-1",
      capabilities: [],
      roots: [],
    });
    const res = parseClientMessage(raw);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe("invalid_message");
    }
  });

  it("approval.decision с decision 'maybe'", () => {
    const raw = JSON.stringify({
      type: "approval.decision",
      requestId: "req-1",
      decisionId: "dec-1",
      decision: "maybe",
    });
    const res = parseClientMessage(raw);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe("invalid_message");
    }
  });

  it("device.result ok:false без error", () => {
    const raw = JSON.stringify({ type: "device.result", callId: "c1", ok: false });
    const res = parseClientMessage(raw);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe("invalid_message");
    }
  });
});

describe("client-gateway: ServerMessage схема", () => {
  it("assistant.delta: валидное событие потока", () => {
    const msg = { type: "assistant.delta", cursor: "c1", responseId: "r1", text: "hello" };
    const parsed = ServerMessage.safeParse(msg);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.type).toBe("assistant.delta");
    }
  });

  it("assistant.reset: валидное событие потока", () => {
    const msg = { type: "assistant.reset", cursor: "c1", responseId: "r1" };
    const parsed = ServerMessage.safeParse(msg);
    expect(parsed.success).toBe(true);
  });

  it("assistant.message: валидное событие потока", () => {
    const msg = { type: "assistant.message", cursor: "c1", responseId: "r1", text: "done" };
    const parsed = ServerMessage.safeParse(msg);
    expect(parsed.success).toBe(true);
  });

  it("tool.started: валидное событие потока", () => {
    const msg = { type: "tool.started", cursor: "c1", toolCallId: "tc1", tool: "fs.list", summary: "listing" };
    const parsed = ServerMessage.safeParse(msg);
    expect(parsed.success).toBe(true);
  });

  it("tool.finished: валидное событие потока", () => {
    const msg = { type: "tool.finished", cursor: "c1", toolCallId: "tc1", tool: "fs.list", outcome: "ok" };
    const parsed = ServerMessage.safeParse(msg);
    expect(parsed.success).toBe(true);
  });

  it("approval.request: scope session", () => {
    const msg = {
      type: "approval.request",
      cursor: "c1",
      requestId: "req1",
      tool: "fs.read",
      args: { root: "r1", path: "file.txt" },
      runId: "run1",
      scope: "session",
    };
    const parsed = ServerMessage.safeParse(msg);
    expect(parsed.success).toBe(true);
  });

  it("approval.resolved: outcome withdrawn", () => {
    const msg = { type: "approval.resolved", cursor: "c1", requestId: "req1", outcome: "withdrawn" };
    const parsed = ServerMessage.safeParse(msg);
    expect(parsed.success).toBe(true);
  });

  it("task.update: валидное событие потока", () => {
    const msg = {
      type: "task.update",
      cursor: "c1",
      taskId: "t1",
      kind: "agent_run",
      title: "Task",
      status: "running",
    };
    const parsed = ServerMessage.safeParse(msg);
    expect(parsed.success).toBe(true);
  });

  it("notification: валидное событие потока", () => {
    const msg = { type: "notification", cursor: "c1", notificationId: "n1", title: "Title", body: "Body" };
    const parsed = ServerMessage.safeParse(msg);
    expect(parsed.success).toBe(true);
  });

  it("stream.snapshot: валидное событие", () => {
    const msg = {
      type: "stream.snapshot",
      cursor: "c1",
      messages: [{ role: "user", id: "m1", text: "hi" }],
      pendingApprovals: [],
      tasks: [],
    };
    const parsed = ServerMessage.safeParse(msg);
    expect(parsed.success).toBe(true);
  });

  it("device.call: с ISO deadline", () => {
    const msg = {
      type: "device.call",
      callId: "call1",
      tool: "fs.read",
      args: { root: "r1", path: "f.txt" },
      deadline: "2025-01-01T00:00:00Z",
    };
    const parsed = ServerMessage.safeParse(msg);
    expect(parsed.success).toBe(true);
  });

  it("error: code auth_expired", () => {
    const msg = { type: "error", code: "auth_expired", message: "token expired" };
    const parsed = ServerMessage.safeParse(msg);
    expect(parsed.success).toBe(true);
  });

  it("assistant.delta без cursor не проходит ServerMessage.safeParse", () => {
    const msg = { type: "assistant.delta", responseId: "r1", text: "hello" };
    const parsed = ServerMessage.safeParse(msg);
    expect(parsed.success).toBe(false);
  });

  it("device.call с лишним cursor всё равно парсится как ServerMessage", () => {
    const msg = {
      type: "device.call",
      callId: "call1",
      tool: "fs.read",
      args: {},
      deadline: "2025-01-01T00:00:00Z",
      cursor: "should-not-be-here",
    };
    const parsed = ServerMessage.safeParse(msg);
    expect(parsed.success).toBe(true);
  });

  it("client-gateway: Второе устройство переподключилось — device.call не проходит StreamEvent.safeParse: в поток не пишется и при stream.resume не воспроизводится", () => {
    const msg = {
      type: "device.call",
      callId: "call1",
      tool: "fs.read",
      args: {},
      deadline: "2025-01-01T00:00:00Z",
    };
    const parsed = StreamEvent.safeParse(msg);
    expect(parsed.success).toBe(false);
  });
});

describe("client-gateway: Ограничения approval", () => {
  it("approval.request с scope forever не проходит", () => {
    const msg = {
      type: "approval.request",
      cursor: "c1",
      requestId: "req1",
      tool: "fs.read",
      args: {},
      runId: "run1",
      scope: "forever",
    };
    const parsed = ApprovalRequest.safeParse(msg);
    expect(parsed.success).toBe(false);
  });

  it("approval.resolved с outcome maybe не проходит", () => {
    const msg = { type: "approval.resolved", cursor: "c1", requestId: "req1", outcome: "maybe" };
    const parsed = ApprovalResolved.safeParse(msg);
    expect(parsed.success).toBe(false);
  });
});

describe("client-gateway: LOCAL_TOOL_SCHEMAS", () => {
  it("ключи схем точно соответствуют ожидаемым инструментам", () => {
    expect(Object.keys(LOCAL_TOOL_SCHEMAS)).toEqual(["fs.list", "fs.stat", "fs.search", "fs.read", "fs.upload"]);
  });

  it("FsReadArgs: offset по умолчанию 0", () => {
    const parsed = FsReadArgs.parse({ root: "r1", path: "file.txt" });
    expect(parsed.offset).toBe(0);
  });

  it("FsReadArgs: length 300000 отклоняется", () => {
    const parsed = FsReadArgs.safeParse({ root: "r1", path: "file.txt", length: 300_000 });
    expect(parsed.success).toBe(false);
  });

  it("FsSearchArgs: limit по умолчанию 50, content по умолчанию false", () => {
    const parsed = FsSearchArgs.parse({ root: "r1", query: "test" });
    expect(parsed.limit).toBe(50);
    expect(parsed.content).toBe(false);
  });

  it("FsUploadArgs: targetPath не начинающийся с inbox/ отклоняется", () => {
    const parsed = FsUploadArgs.safeParse({
      root: "r1",
      path: "file.bin",
      uploadUrl: "https://example.com/upload",
      targetPath: "docs/file.bin",
      expiresAt: "2025-01-01T00:00:00Z",
      maxBytes: 1024,
    });
    expect(parsed.success).toBe(false);
  });

  it("FsUploadArgs: uploadUrl не являющийся URL отклоняется", () => {
    const parsed = FsUploadArgs.safeParse({
      root: "r1",
      path: "file.bin",
      uploadUrl: "not-a-url",
      targetPath: "inbox/file.bin",
      expiresAt: "2025-01-01T00:00:00Z",
      maxBytes: 1024,
    });
    expect(parsed.success).toBe(false);
  });

  it("FsUploadResult: sha256 не из 64 строчных hex символов отклоняется", () => {
    const parsed = FsUploadResult.safeParse({ size: 100, sha256: "ABCDEF" });
    expect(parsed.success).toBe(false);
  });

  it("FsUploadResult: валидный sha256 принимается", () => {
    const validSha = "a".repeat(64);
    const parsed = FsUploadResult.safeParse({ size: 100, sha256: validSha });
    expect(parsed.success).toBe(true);
  });
});

describe("client-gateway: Типы сообщений", () => {
  it("client-gateway: Сообщения сверх таблицы концепта — approval.resolved, assistant.reset, stream.snapshot и error входят в ServerMessage", () => {
    const msgs = [
      { type: "approval.resolved", cursor: "1-0", requestId: "q1", outcome: "withdrawn" },
      { type: "assistant.reset", cursor: "2-0", responseId: "r1" },
      { type: "stream.snapshot", cursor: "3-0", messages: [], pendingApprovals: [], tasks: [] },
      { type: "error", code: "unknown_type", message: "unknown message type" },
    ];
    for (const m of msgs) expect(ServerMessage.safeParse(m).success, m.type).toBe(true);
  });
});

describe("client-gateway: Файлы пространства в клиенте — сообщения", () => {
  it("files.* и user.message с вложениями проходят схему", async () => {
    const { parseClientMessage } = await import("./protocol.js");
    for (const m of [
      { type: "files.list", requestId: "r1", prefix: "inbox/" },
      { type: "files.upload", requestId: "r2", name: "a.pdf", size: 10, mediaType: "application/pdf" },
      { type: "files.upload.confirm", requestId: "r3", uploadId: "u", size: 10, sha256: "a".repeat(64), text: "x" },
      { type: "files.download", requestId: "r4", path: "artifacts/x/y/report.md" },
      { type: "files.write", requestId: "r4w", path: "docs/plan.md", content: "# План", mediaType: "text/markdown", spaceId: "spc_1" },
      { type: "files.delete", requestId: "r5", path: "inbox/a.pdf" },
      { type: "user.message", clientMessageId: "m", text: "см. файл", attachments: ["inbox/a.pdf"] },
    ]) {
      expect(parseClientMessage(JSON.stringify(m))).toMatchObject({ ok: true });
    }
  });

  it("неверный хэш и больше 10 вложений — invalid_message", async () => {
    const { parseClientMessage } = await import("./protocol.js");
    expect(parseClientMessage(JSON.stringify({ type: "files.upload.confirm", requestId: "r", uploadId: "u", size: 1, sha256: "zz" }))).toMatchObject({ ok: false, error: { code: "invalid_message" } });
    const many = Array.from({ length: 11 }, (_, i) => `inbox/${i}.txt`);
    expect(parseClientMessage(JSON.stringify({ type: "user.message", clientMessageId: "m", text: "x", attachments: many }))).toMatchObject({ ok: false, error: { code: "invalid_message" } });
  });

  it("withAttachments и splitAttachments взаимно обратны; текст без вложений не меняется", async () => {
    const { withAttachments, splitAttachments } = await import("./protocol.js");
    expect(withAttachments("привет", undefined)).toBe("привет");
    const content = withAttachments("Что в договоре?", ["inbox/Договор.docx", "docs/b.pdf"]);
    expect(content).toContain("space.read");
    expect(splitAttachments(content)).toEqual({ text: "Что в договоре?", attachments: ["inbox/Договор.docx", "docs/b.pdf"] });
    expect(splitAttachments("просто текст")).toEqual({ text: "просто текст" });
  });

  it("tool.finished несёт карточку артефакта и files.written проходит ServerMessage", async () => {
    const { ServerMessage } = await import("./protocol.js");
    const ok = ServerMessage.safeParse({ type: "tool.finished", cursor: "1-0", toolCallId: "c", tool: "space.save_artifact", outcome: "ok", artifact: { path: "artifacts/harness/r/report.md", title: "Отчёт", mediaType: "text/markdown" } });
    expect(ok.success).toBe(true);
    const written = ServerMessage.safeParse({
      type: "files.written",
      requestId: "r4w",
      file: { path: "docs/plan.md", size: 8, mediaType: "text/markdown", createdAt: "2026-12-10T10:00:00.000Z", author: { user: "user:2" } },
    });
    expect(written.success).toBe(true);
  });
});

describe("client-gateway: Список и переключение диалогов — сообщения", () => {
  it("conversations.* и conversation.switched проходят схему", async () => {
    const { parseClientMessage, ServerMessage, StreamEvent } = await import("./protocol.js");
    for (const m of [
      { type: "conversations.list", requestId: "r1" },
      { type: "conversations.read", requestId: "r2", conversationId: "c-1" },
      { type: "conversations.switch", requestId: "r3", conversationId: "c-1" },
      { type: "conversations.switch", requestId: "r4" },
    ]) {
      expect(parseClientMessage(JSON.stringify(m))).toMatchObject({ ok: true });
    }
    for (const m of [
      { type: "conversations.listing", requestId: "r1", currentId: "c-2", conversations: [{ id: "c-1", title: "Остаток", updatedAt: "2026-12-09T10:00:00.000Z", messageCount: 2 }] },
      { type: "conversations.transcript", requestId: "r2", conversationId: "c-1", messages: [{ role: "user", id: "0", text: "Остаток" }] },
      { type: "conversations.switched", requestId: "r3", conversationId: "c-1", messages: [] },
    ]) {
      expect(ServerMessage.safeParse(m).success, m.type).toBe(true);
    }
    expect(StreamEvent.safeParse({ type: "conversation.switched", cursor: "1-0", conversationId: "c-1" }).success).toBe(true);
  });

  it("toShownMessages и conversationTitle — текст без вложений и служебных сообщений", async () => {
    const { conversationTitle, toShownMessages, withAttachments } = await import("./protocol.js");
    const messages = [
      { role: "user", content: withAttachments("Что в   договоре?", ["inbox/a.pdf"]) },
      { role: "assistant", content: "", toolCalls: [] },
      { role: "tool", toolCallId: "c", tool: "space.read", output: {} },
      { role: "assistant", content: "Срок — 30 дней." },
    ];
    expect(toShownMessages(messages)).toEqual([
      { role: "user", id: "0", text: "Что в   договоре?", attachments: ["inbox/a.pdf"] },
      { role: "assistant", id: "3", text: "Срок — 30 дней." },
    ]);
    expect(conversationTitle(messages)).toBe("Что в договоре?");
    expect(conversationTitle([{ role: "user", content: "x".repeat(100) }])).toHaveLength(80);
    expect(conversationTitle([])).toBe("");
  });
});

describe("collaborative-spaces: Сообщения Space, тредов и атрибуции", () => {
  it("клиентские сообщения space.*, threads.*, artifacts.pin и расширенные user.message/files.* проходят разбор", async () => {
    const { parseClientMessage } = await import("./protocol.js");
    for (const m of [
      { type: "space.subscribe", spaceId: "spc_01", threadId: "thr_01", cursor: "10-0" },
      { type: "space.subscribe", spaceId: "spc_01", threadId: "thr_01" },
      { type: "space.unsubscribe", spaceId: "spc_01", threadId: "thr_01" },
      { type: "threads.list", requestId: "r1", spaceId: "spc_01" },
      { type: "threads.create", requestId: "r2", spaceId: "spc_01", title: "Разбор отчёта" },
      { type: "threads.read", requestId: "r3", spaceId: "spc_01", threadId: "thr_01" },
      { type: "threads.delete", requestId: "r3d", spaceId: "spc_01", threadId: "thr_01" },
      { type: "artifacts.pin", requestId: "r4", spaceId: "spc_01", artifactId: "art-1", pinned: true, tags: ["q4", "finance"] },
      {
        type: "user.message",
        clientMessageId: "cm-1",
        text: "@sales-report проверь остатки",
        spaceId: "spc_01",
        threadId: "thr_01",
        mentions: ["agent:sales-report"],
        attachments: ["docs/q4.pdf"],
      },
      { type: "files.list", requestId: "r5", spaceId: "spc_01", prefix: "docs/" },
      { type: "files.upload", requestId: "r6", spaceId: "spc_01", name: "plan.md", size: 120 },
      { type: "files.upload.confirm", requestId: "r7", spaceId: "spc_01", uploadId: "up-1", size: 120, sha256: "b".repeat(64) },
      { type: "files.download", requestId: "r8", spaceId: "spc_01", path: "docs/plan.md" },
      { type: "files.delete", requestId: "r9", spaceId: "spc_01", path: "inbox/tmp.txt" },
    ]) {
      expect(parseClientMessage(JSON.stringify(m)), m.type).toMatchObject({ ok: true });
    }

    expect(parseClientMessage(JSON.stringify({ type: "threads.create", requestId: "r10", spaceId: "spc_01", title: "   " }))).toMatchObject({
      ok: false,
      error: { code: "invalid_message" },
    });
  });

  it("серверные ответы, thread.message, ShownMessage и StreamEvent с author и контекстом валидны", () => {
    const userAuthor = { kind: "user" as const, id: "user:42", name: "Alice" };
    const agentAuthor = { kind: "agent" as const, id: "sales-report", name: "Sales Report", agentVersion: 3 };
    const msgs = [
      {
        type: "thread.message",
        cursor: "2-0",
        messageId: "m-1",
        spaceId: "spc_01",
        threadId: "thr_01",
        author: userAuthor,
        text: "Коллеги, проверьте файл",
        attachments: ["inbox/data.csv"],
      },
      {
        type: "assistant.message",
        cursor: "2-1",
        responseId: "resp-1",
        spaceId: "spc_01",
        threadId: "thr_01",
        runId: "run-1",
        author: agentAuthor,
        text: "Готово",
      },
      {
        type: "stream.snapshot",
        cursor: "2-1",
        spaceId: "spc_01",
        threadId: "thr_01",
        messages: [
          { role: "user", id: "m-1", text: "Привет", spaceId: "spc_01", threadId: "thr_01", author: userAuthor },
          { role: "assistant", id: "resp-1", text: "Готово", spaceId: "spc_01", threadId: "thr_01", runId: "run-1", author: agentAuthor },
        ],
        pendingApprovals: [],
        tasks: [],
      },
      {
        type: "threads.listing",
        requestId: "r1",
        spaceId: "spc_01",
        threads: [{ id: "thr_01", spaceId: "spc_01", title: "Финансы", updatedAt: "2026-12-10T10:00:00.000Z", messageCount: 2 }],
      },
      {
        type: "thread.created",
        requestId: "r2",
        thread: { id: "thr_02", spaceId: "spc_01", title: "План", updatedAt: "2026-12-10T10:01:00.000Z", messageCount: 0 },
      },
      {
        type: "thread.transcript",
        requestId: "r3",
        spaceId: "spc_01",
        threadId: "thr_01",
        messages: [{ role: "user", id: "m-1", text: "Привет", author: userAuthor }],
      },
      {
        type: "thread.deleted",
        requestId: "r3d",
        spaceId: "spc_01",
        threadId: "thr_01",
      },
      {
        type: "artifact.pinned",
        requestId: "r4",
        spaceId: "spc_01",
        artifactId: "art-1",
        pinned: true,
        pinnedBy: "user:42",
        pinnedAt: "2026-12-10T10:02:00.000Z",
        tags: ["final"],
      },
    ];
    for (const m of msgs) expect(ServerMessage.safeParse(m).success, m.type).toBe(true);
    expect(StreamEvent.safeParse(msgs[0]).success).toBe(true);
    expect(StreamEvent.safeParse(msgs[1]).success).toBe(true);
  });

  it("thread-read-state: новые сообщения уведомлений, счётчиков и прочтения проходят валидацию", () => {
    const clientCmds = [
      JSON.stringify({ type: "spaces.unread.sync", requestId: "u1" }),
      JSON.stringify({ type: "thread.mark_read", requestId: "u2", spaceId: "spc_01", threadId: "thr_01", seq: 42 }),
      JSON.stringify({ type: "thread.readers", requestId: "u3", spaceId: "spc_01", threadId: "thr_01", seq: 10 }),
      JSON.stringify({ type: "thread.notify_mode", requestId: "u4", spaceId: "spc_01", threadId: "thr_01", mode: "mentions" }),
    ];
    for (const raw of clientCmds) expect(parseClientMessage(raw).ok, raw).toBe(true);

    const serverMsgs = [
      {
        type: "spaces.unread.snapshot",
        requestId: "u1",
        spaces: [{ spaceId: "spc_01", unreadCount: 5, unreadMentions: 1, latestMsgAt: "2026-12-10T10:00:00.000Z" }],
      },
      {
        type: "thread.activity",
        spaceId: "spc_01",
        threadId: "thr_01",
        seq: 42,
        messageId: "m-42",
        ts: "2026-12-10T10:01:00.000Z",
        author: { kind: "user", id: "user:2", name: "Bob" },
        preview: "Привет @alice",
        mentionedUserIds: ["user:1"],
      },
      {
        type: "thread.read_watermark",
        spaceId: "spc_01",
        threadId: "thr_01",
        readerUserId: "user:2",
        readerLastReadSeq: 42,
        maxReadSeq: 42,
        maxReadByUser: "user:2",
        secondReadSeq: 40,
      },
      {
        type: "thread.readers.result",
        requestId: "u3",
        spaceId: "spc_01",
        threadId: "thr_01",
        seq: 10,
        readers: [{ userId: "user:2", readAt: "2026-12-10T10:02:00.000Z" }],
      },
      {
        type: "thread.notify_mode.updated",
        requestId: "u4",
        spaceId: "spc_01",
        threadId: "thr_01",
        mode: "mentions",
      },
      {
        type: "threads.listing",
        requestId: "u5",
        spaceId: "spc_01",
        threads: [
          {
            id: "thr_01",
            spaceId: "spc_01",
            title: "Финансы",
            updatedAt: "2026-12-10T10:00:00.000Z",
            messageCount: 10,
            latestSeq: 10,
            unreadCount: 2,
            unreadMentions: 1,
            lastReadSeq: 8,
            otherReadWatermark: 9,
            notifyMode: "all",
            lastPreview: "Готово",
          },
        ],
      },
    ];
    for (const m of serverMsgs) expect(ServerMessage.safeParse(m).success, m.type).toBe(true);
  });
});

describe("page-generation: page.progress и tool.finished.artifact.page", () => {
  const baseProgress = {
    type: "page.progress" as const,
    cursor: "1700000000000-0",
    runId: "run/acme/page-1234",
    parentRunId: "harness/acme/user:42",
    phase: "check" as const,
    iteration: 2,
    maxIterations: 5,
    message: "Проверяем вёрстку на 3 экранах",
    checks: { errors: 0, warnings: 1 },
    review: { overall: 4.5, pass: true },
  };

  it("валидирует page.progress как StreamEvent и ServerMessage с Space-путём и raster data URI", () => {
    expect(StreamEvent.safeParse({ ...baseProgress, thumbnail: "artifacts/page-builder/run-1/thumb.png" }).success).toBe(true);
    expect(ServerMessage.safeParse({ ...baseProgress, thumbnail: "data:image/png;base64,iVBORw0KGgo=" }).success).toBe(true);
    expect(StreamEvent.safeParse({ ...baseProgress, thumbnail: "data:image/webp;base64,UklGRg==" }).success).toBe(true);
  });

  it("отклоняет SVG, http(s) URL, пути вне artifacts/, миниатюру > 512 КБ и review.overall > 5", () => {
    expect(StreamEvent.safeParse({ ...baseProgress, thumbnail: "data:image/svg+xml;base64,PHN2Zz4=" }).success).toBe(false);
    expect(StreamEvent.safeParse({ ...baseProgress, thumbnail: "https://evil.example/a.png" }).success).toBe(false);
    expect(StreamEvent.safeParse({ ...baseProgress, thumbnail: "inbox/secret.png" }).success).toBe(false);
    const over512k = `data:image/png;base64,${"A".repeat(700_004)}`;
    expect(StreamEvent.safeParse({ ...baseProgress, thumbnail: over512k }).success).toBe(false);
    expect(StreamEvent.safeParse({ ...baseProgress, review: { overall: 5.5, pass: true } }).success).toBe(false);
  });

  it("валидирует tool.finished.artifact с опциональным page и сохраняет обратную совместимость", () => {
    const withPage = {
      type: "tool.finished" as const,
      cursor: "1700000000001-0",
      toolCallId: "tc-1",
      tool: "page.create@1",
      outcome: "ok" as const,
      artifact: {
        path: "artifacts/page-builder/run-1/q4-report.html",
        title: "Отчёт Q4",
        mediaType: "text/html",
        page: {
          sha256: "a".repeat(64),
          status: "passed" as const,
          electron: "45.7.0",
          reportPath: "artifacts/page-builder/run-1/q4-report.report.json",
          kind: "report",
        },
      },
    };
    expect(StreamEvent.safeParse(withPage).success).toBe(true);

    const withoutPage = {
      type: "tool.finished" as const,
      cursor: "1700000000002-0",
      toolCallId: "tc-2",
      tool: "space.save_artifact@1",
      outcome: "ok" as const,
      artifact: {
        path: "artifacts/sales-report/run-2/summary.md",
        title: "Сводка",
        mediaType: "text/markdown",
      },
    };
    expect(StreamEvent.safeParse(withoutPage).success).toBe(true);
  });
});

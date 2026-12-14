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

  it("retains scenario results separately from technical diagnostics", () => {
    const progress = { ...baseProgress, maxIterations: 8, phase: "behavior", plan: { title: "Показатели", sections: ["Продажи"] }, behavior: { passed: 3, total: 5 } };
    expect(StreamEvent.parse(progress)).toMatchObject(progress);
    expect(ServerMessage.parse(progress)).toMatchObject(progress);
  });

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

describe("workspace-search: протокол search.query и search.context", () => {
  it("search.query: валидирует все поля и границы (query 1..200, limit 1..50, offset >= 0)", () => {
    const valid = [
      { type: "search.query", requestId: "s-1", query: "договор" },
      {
        type: "search.query",
        requestId: "s-2",
        query: "  INV-2026-042  ",
        types: ["space", "conversation", "personal_message", "thread", "thread_message", "file"],
        spaceId: "spc_01",
        limit: 50,
        offset: 0,
      },
      { type: "search.query", requestId: "s-3", query: "a".repeat(200), spaceId: "personal", limit: 1, offset: 40 },
    ];
    for (const m of valid) {
      const res = parseClientMessage(JSON.stringify(m));
      expect(res.ok, m.requestId).toBe(true);
      if (res.ok && res.message.type === "search.query") {
        expect(res.message.query).toBe(m.query.trim());
      }
    }

    const invalid = [
      { type: "search.query", requestId: "bad-1", query: "" },
      { type: "search.query", requestId: "bad-2", query: "   " },
      { type: "search.query", requestId: "bad-3", query: "x".repeat(201) },
      { type: "search.query", requestId: "bad-4", query: "ok", limit: 0 },
      { type: "search.query", requestId: "bad-5", query: "ok", limit: 51 },
      { type: "search.query", requestId: "bad-6", query: "ok", offset: -1 },
      { type: "search.query", requestId: "bad-7", query: "ok", types: [] },
      { type: "search.query", requestId: "bad-8", query: "ok", types: ["unknown_kind"] },
    ];
    for (const m of invalid) {
      const res = parseClientMessage(JSON.stringify(m));
      expect(res.ok, m.requestId).toBe(false);
      if (!res.ok) expect(res.error.code).toBe("invalid_message");
    }
  });

  it("search.context: валидирует personal/space scope, radius 1..100 и обязательные идентификаторы", () => {
    const valid = [
      { type: "search.context", requestId: "c-1", scope: "personal", conversationId: "conv-1", messageId: "4", radius: 25 },
      { type: "search.context", requestId: "c-2", scope: "space", spaceId: "spc_01", threadId: "thr_01", messageId: "m-10", seq: 10, radius: 100 },
      { type: "search.context", requestId: "c-3", scope: "space", spaceId: "spc_01", threadId: "thr_01", messageId: "m-1", radius: 1 },
    ];
    for (const m of valid) {
      expect(parseClientMessage(JSON.stringify(m)), m.requestId).toMatchObject({ ok: true });
    }

    const invalid = [
      { type: "search.context", requestId: "c-bad-1", scope: "personal", messageId: "1" },
      { type: "search.context", requestId: "c-bad-2", scope: "personal", conversationId: "c1", spaceId: "spc_1", messageId: "1" },
      { type: "search.context", requestId: "c-bad-3", scope: "space", spaceId: "spc_1", messageId: "1" },
      { type: "search.context", requestId: "c-bad-4", scope: "space", threadId: "thr_1", messageId: "1" },
      { type: "search.context", requestId: "c-bad-5", scope: "space", spaceId: "spc_1", threadId: "thr_1", conversationId: "c1", messageId: "1" },
      { type: "search.context", requestId: "c-bad-6", scope: "personal", conversationId: "c1", messageId: "1", radius: 0 },
      { type: "search.context", requestId: "c-bad-7", scope: "personal", conversationId: "c1", messageId: "1", radius: 101 },
      { type: "search.context", requestId: "c-bad-8", scope: "personal", conversationId: "c1", messageId: "1", seq: 0 },
    ];
    for (const m of invalid) {
      const res = parseClientMessage(JSON.stringify(m));
      expect(res.ok, m.requestId).toBe(false);
      if (!res.ok) expect(res.error.code).toBe("invalid_message");
    }
  });

  it("search.results и search.context.result проходят ServerMessage, а .derived/ в filePath отклоняется", () => {
    const results = {
      type: "search.results" as const,
      requestId: "s-1",
      query: "отчёт",
      totalByCategory: { spaces: 1, chats: 1, threads: 0, files: 1 },
      hasMore: false,
      hits: [
        {
          id: "space:spc_01",
          kind: "space" as const,
          scope: "space" as const,
          spaceId: "spc_01",
          spaceTitle: "Финансы",
          spaceRole: "owner" as const,
          title: "Финансы",
          snippet: "Бюджеты и квартальные отчёты",
          titleHighlights: [],
          snippetHighlights: [{ start: 22, end: 28 }],
          updatedAt: "2026-12-11T10:00:00.000Z",
          score: 3.5,
        },
        {
          id: "file:shared:spc_01:artifacts/page-builder/run-1/q4.html",
          kind: "file" as const,
          scope: "space" as const,
          spaceId: "spc_01",
          spaceTitle: "Финансы",
          spaceRole: "owner" as const,
          filePath: "artifacts/page-builder/run-1/q4.html",
          section: "artifacts/" as const,
          mediaType: "text/html",
          reportPath: "artifacts/page-builder/run-1/q4.report.json",
          title: "Отчёт Q4",
          snippet: "Сводка квартального отчёта за Q4",
          titleHighlights: [{ start: 0, end: 5 }],
          snippetHighlights: [{ start: 20, end: 26 }],
          author: { kind: "agent" as const, id: "page-builder", name: "Конструктор страниц" },
          updatedAt: "2026-12-11T10:05:00.000Z",
          score: 2.9,
        },
      ],
    };
    expect(ServerMessage.safeParse(results).success).toBe(true);

    const derivedBad = {
      ...results,
      hits: [{ ...results.hits[1], filePath: ".derived/docs/q4.pdf.txt" }],
    };
    expect(ServerMessage.safeParse(derivedBad).success).toBe(false);

    const ctxResult = {
      type: "search.context.result" as const,
      requestId: "c-2",
      scope: "space" as const,
      spaceId: "spc_01",
      threadId: "thr_01",
      focusMessageId: "m-10",
      messages: [
        { role: "user" as const, id: "m-9", text: "До", seq: 9 },
        { role: "user" as const, id: "m-10", text: "Цель", seq: 10 },
      ],
      hasOlder: true,
      hasNewer: false,
    };
    expect(ServerMessage.safeParse(ctxResult).success).toBe(true);
  });
});

describe("docx-editor: files.write (encoding/expectedSha256), SpaceFile.sha256 и tool.finished.artifact.doc", () => {
  it("files.write поддерживает base64, expectedSha256 и отклоняет битый base64 или > 10 MiB / > 2M utf8", () => {
    const b64 = Buffer.from("docx-bytes").toString("base64");
    const sha = "f".repeat(64);
    const ok = parseClientMessage(
      JSON.stringify({
        type: "files.write",
        requestId: "fw-1",
        path: "docs/proposal.docx",
        content: b64,
        encoding: "base64",
        mediaType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        expectedSha256: sha,
      }),
    );
    expect(ok.ok).toBe(true);

    // Invalid base64
    expect(
      parseClientMessage(
        JSON.stringify({ type: "files.write", requestId: "fw-2", path: "docs/a.docx", content: "not-base64!", encoding: "base64" }),
      ),
    ).toMatchObject({ ok: false, error: { code: "invalid_message" } });

    // Decoded > 10 MiB
    const over10MiB = Buffer.alloc(10_485_761, 0x33).toString("base64");
    expect(
      parseClientMessage(
        JSON.stringify({ type: "files.write", requestId: "fw-3", path: "docs/big.docx", content: over10MiB, encoding: "base64" }),
      ),
    ).toMatchObject({ ok: false, error: { code: "invalid_message" } });

    // Default utf8 > 2_000_000 chars rejected
    expect(
      parseClientMessage(
        JSON.stringify({ type: "files.write", requestId: "fw-4", path: "docs/long.md", content: "a".repeat(2_000_001) }),
      ),
    ).toMatchObject({ ok: false, error: { code: "invalid_message" } });

    // Invalid expectedSha256
    expect(
      parseClientMessage(
        JSON.stringify({ type: "files.write", requestId: "fw-5", path: "docs/a.md", content: "ok", expectedSha256: "short" }),
      ),
    ).toMatchObject({ ok: false, error: { code: "invalid_message" } });
  });

  it("SpaceFile принимает опциональный sha256, а tool.finished принимает artifact.doc и остаётся обратно совместимым", () => {
    const written = {
      type: "files.written" as const,
      requestId: "fw-1",
      file: {
        path: "docs/proposal.docx",
        size: 1234,
        mediaType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        sha256: "0".repeat(64),
        createdAt: "2026-12-12T10:00:00.000Z",
        author: { user: "user:42" },
      },
    };
    expect(ServerMessage.safeParse(written).success).toBe(true);

    const withDoc = {
      type: "tool.finished" as const,
      cursor: "1700000000005-0",
      toolCallId: "tc-doc-1",
      tool: "doc.create@1",
      outcome: "ok" as const,
      artifact: {
        path: "artifacts/harness/run-1/q4-memo.docx",
        title: "Аналитическая записка Q4",
        mediaType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        doc: {
          pageCount: 3,
          wordCount: 840,
          sectionsCount: 4,
          fidelity: "lossless" as const,
          visualStatus: "passed" as const,
        },
      },
    };
    expect(StreamEvent.safeParse(withDoc).success).toBe(true);
    expect(ServerMessage.safeParse(withDoc).success).toBe(true);

    const withWarnings = {
      ...withDoc,
      artifact: {
        ...withDoc.artifact,
        doc: {
          wordCount: 420,
          sectionsCount: 2,
          fidelity: "imported" as const,
          visualStatus: "warnings" as const,
          visualIssues: ["На странице 2 таблица обрезана по правому краю"],
        },
      },
    };
    expect(StreamEvent.safeParse(withWarnings).success).toBe(true);

    // Invalid fidelity rejected
    const badFidelity = {
      ...withDoc,
      artifact: {
        ...withDoc.artifact,
        doc: { wordCount: 10, sectionsCount: 1, fidelity: "raw" },
      },
    };
    expect(StreamEvent.safeParse(badFidelity).success).toBe(false);
  });
});

describe("token-quotas: Валидация события quota.exceeded и ошибки протокола", () => {
  it("принимает error code=quota_exceeded и долговечное событие quota.exceeded, отклоняя невалидные поля", () => {
    const quota = {
      scope: "department" as const,
      window: "weekly" as const,
      limit: 40_000_000,
      used: 40_010_000,
      remaining: 0 as const,
      resetsAt: "2026-12-14T00:00:00.000Z",
      departmentName: "Отдел продаж",
    };
    const errMsg = {
      type: "error" as const,
      code: "quota_exceeded" as const,
      message: "Исчерпан недельный бюджет отдела «Отдел продаж».",
      ref: "msg-1",
      quota,
    };
    expect(ServerMessage.safeParse(errMsg).success).toBe(true);

    const streamEv = {
      type: "quota.exceeded" as const,
      cursor: "1796640000100-0",
      spaceId: "spc_01",
      threadId: "thr_01",
      quota,
      message: "Исчерпан недельный бюджет отдела.",
    };
    expect(StreamEvent.safeParse(streamEv).success).toBe(true);
    expect(ServerMessage.safeParse(streamEv).success).toBe(true);

    expect(StreamEvent.safeParse({ ...streamEv, quota: { ...quota, scope: "org" } }).success).toBe(false);
    expect(StreamEvent.safeParse({ ...streamEv, quota: { ...quota, remaining: -1 } }).success).toBe(false);
  });
});

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { openClient, startTestGateway, type TestGateway } from "./testing.js";

describe("client-gateway: Действительный токен", () => {
  let t: TestGateway;
  beforeAll(async () => {
    t = await startTestGateway();
  });
  afterAll(async () => t?.close());

  it("сообщает о доступе даже до подписки на Space и только адресату", async () => {
    const recipient = await t.connect(await t.sessionToken("user:42", "dev-1"));
    const other = await t.connect(await t.sessionToken("user:7", "dev-2"));
    const event = { tenant: "acme", spaceId: "spc_invite", userId: "user:42" };
    try {
      await t.gateway.revokeSpace({ ...event, tenant: "elsewhere", kind: "member_role_changed", role: "owner" });
      for (const role of ["viewer", "editor"]) {
        await t.gateway.revokeSpace({ ...event, kind: "member_role_changed", role });
        await recipient.waitFor((m) => m.type === "space.member_role_changed" && m.role === role);
      }
      await t.gateway.revokeSpace({ ...event, kind: "member_removed" });
      await recipient.waitFor((m) => m.type === "space.member_removed");
      await t.gateway.revokeSpace({ ...event, userId: "user:7", kind: "member_role_changed", role: "viewer" });
      await other.waitFor((m) => m.type === "space.member_role_changed");
      expect(other.received.filter((m) => m.type.startsWith("space."))).toHaveLength(1);
      expect(recipient.received.some((m) => m.type === "space.member_role_changed" && m.role === "owner")).toBe(false);
    } finally {
      await Promise.all([recipient.close(), other.close()]);
    }
  });

  it("соединение открывается с действительным токеном", async () => {
    const token = await t.sessionToken("user:42", "dev-1");
    const c = await t.connect(token);
    expect(c.ws.readyState).toBe(WebSocket.OPEN);
    await c.close();
  });
});

describe("client-gateway: Недействительный токен", () => {
  let t: TestGateway;
  beforeAll(async () => {
    t = await startTestGateway();
  });
  afterAll(async () => t?.close());

  it("открывание с мусорным токеном отклоняется (HTTP 401)", async () => {
    await expect(openClient(t.gateway.url, "garbage")).rejects.toThrow(/HTTP 401/);
  });

  it("подделанный токен (изменён символ подписи) отклоняется (HTTP 401)", async () => {
    const token = await t.sessionToken("user:42", "dev-1");
    // Not the last character: in base64url it carries unused padding bits, so swapping A↔B does not change the signature.
    const i = token.length - 10;
    const tampered = token.slice(0, i) + (token[i] === "A" ? "B" : "A") + token.slice(i + 1);
    await expect(openClient(t.gateway.url, tampered)).rejects.toThrow(/HTTP 401/);
  });

  it("без токена соединение отклоняется", async () => {
    const ws = new WebSocket(t.gateway.url, ["megabrain.v1"]);
    await expect(
      new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
        ws.once("unexpected-response", (_req, res) => {
          reject(new Error(`HTTP ${res.statusCode}`));
        });
      }),
    ).rejects.toThrow();
  });
});

describe("client-gateway: Неизвестный тип сообщения", () => {
  let t: TestGateway;
  beforeAll(async () => {
    t = await startTestGateway();
  });
  afterAll(async () => t?.close());

  it("неизвестный тип возвращает ошибку unknown_type и соединение остаётся открытым", async () => {
    const c = await t.connect(await t.sessionToken("user:42", "dev-1"));
    c.send({ type: "foo.bar" });
    const err = await c.waitFor((m) => m.type === "error");
    expect(err).toMatchObject({ type: "error", code: "unknown_type", ref: "foo.bar" });
    c.send({ type: "user.message", clientMessageId: "m1", text: "hello" });
    await new Promise((r) => setTimeout(r, 200));
    expect(t.runtime.messages).toEqual([{ tenant: "acme", userId: "user:42", clientMessageId: "m1", text: "hello" }]);
    await c.close();
  });
});

describe("client-gateway: Некорректный конверт", () => {
  let t: TestGateway;
  beforeAll(async () => {
    t = await startTestGateway();
  });
  afterAll(async () => t?.close());

  it("сырой не-json текст даёт invalid_message", async () => {
    const c = await t.connect(await t.sessionToken("user:42", "dev-1"));
    c.send("not json");
    const err = await c.waitFor((m) => m.type === "error");
    expect(err).toMatchObject({ type: "error", code: "invalid_message" });
    await c.close();
  });

  it("user.message без текста даёт invalid_message и не попадает в runtime", async () => {
    const c = await t.connect(await t.sessionToken("user:42", "dev-1"));
    c.send({ type: "user.message" });
    const err = await c.waitFor((m) => m.type === "error");
    expect(err).toMatchObject({ type: "error", code: "invalid_message" });
    expect(t.runtime.messages).toHaveLength(0);
    await c.close();
  });
});

describe("client-gateway: Попытка адресовать чужой harness", () => {
  let t: TestGateway;
  beforeAll(async () => {
    t = await startTestGateway();
  });
  afterAll(async () => t?.close());

  it("лишние поля в user.message игнорируются — адресат из токена", async () => {
    const c = await t.connect(await t.sessionToken("user:42", "dev-1"));
    c.send({ type: "client.hello", protocol: 1, deviceId: "dev-1", capabilities: [], roots: [] });
    c.send({ type: "user.message", clientMessageId: "m1", text: "hi", userId: "user:7", tenant: "globex" });
    await new Promise((r) => setTimeout(r, 200));
    expect(t.runtime.messages).toEqual([{ tenant: "acme", userId: "user:42", clientMessageId: "m1", text: "hi", deviceId: "dev-1" }]);
    await c.close();
  });
});

describe("client-gateway: Переподключение с курсором", () => {
  let t: TestGateway;
  beforeAll(async () => {
    t = await startTestGateway();
  });
  afterAll(async () => t?.close());

  it("клиент получает события по курсору без дубликатов после переподключения", async () => {
    const key = "harness/acme/user:42";
    for (let i = 1; i <= 3; i += 1) {
      await t.stream.publish(key, { type: "assistant.message", responseId: `r${i}`, text: `msg ${i}` });
    }
    const c1 = await t.connect(await t.sessionToken("user:42", "dev-1"));
    c1.send({ type: "stream.resume" });
    await c1.waitFor((m) => m.type === "assistant.message" && m.text === "msg 1");
    await c1.waitFor((m) => m.type === "assistant.message" && m.text === "msg 2");
    const third = await c1.waitFor((m) => m.type === "assistant.message" && m.text === "msg 3");
    const lastCursor = third.cursor as string;
    await c1.close();

    for (let i = 4; i <= 5; i += 1) {
      await t.stream.publish(key, { type: "assistant.message", responseId: `r${i}`, text: `msg ${i}` });
    }

    const c2 = await t.connect(await t.sessionToken("user:42", "dev-1"));
    c2.send({ type: "stream.resume", cursor: lastCursor });
    const n1 = await c2.waitFor((m) => m.type === "assistant.message" && m.text === "msg 4");
    const n2 = await c2.waitFor((m) => m.type === "assistant.message" && m.text === "msg 5");
    expect(n1.cursor).toBeDefined();
    expect(n2.cursor).toBeDefined();
    const texts = c2.received.filter((m) => m.type === "assistant.message").map((m) => (m as { text?: string }).text);
    expect(texts).toEqual(["msg 4", "msg 5"]);
    await c2.close();
  });
});

describe("client-gateway: Курсор за пределами хранимого потока", () => {
  let t: TestGateway;
  beforeAll(async () => {
    t = await startTestGateway();
  });
  afterAll(async () => t?.close());

  it("устаревший курсор возвращает снимок, затем новые события", async () => {
    const key = "harness/acme/user:42";
    const cursors: string[] = [];
    for (let i = 1; i <= 10; i += 1) {
      const r = await t.stream.publish(key, { type: "assistant.message", responseId: `r${i}`, text: `old ${i}` });
      cursors.push(r.cursor);
    }
    const oldCursor = cursors[0];
    await t.redis.xtrim(t.stream.key(key), "MAXLEN", 2);
    t.runtime.snapshotValue = {
      ready: true,
      status: "idle",
      agent: { id: "harness", version: 1 },
      messages: [
        { role: "user", content: "q" },
        { role: "assistant", content: "a" },
      ],
      pendingApprovals: [],
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    };

    const c = await t.connect(await t.sessionToken("user:42", "dev-1"));
    c.send({ type: "stream.resume", cursor: oldCursor });
    const snap = await c.waitFor((m) => m.type === "stream.snapshot");
    expect(snap).toMatchObject({
      type: "stream.snapshot",
      messages: [
        { role: "user", text: "q" },
        { role: "assistant", text: "a" },
      ],
    });

    await t.stream.publish(key, { type: "assistant.message", responseId: "new1", text: "fresh" });
    const fresh = await c.waitFor((m) => m.type === "assistant.message" && m.text === "fresh");
    expect(fresh.text).toBe("fresh");
    await c.close();
  });
});

describe("client-gateway: Устройство объявило локальные инструменты", () => {
  let t: TestGateway;
  beforeAll(async () => {
    t = await startTestGateway();
  });
  afterAll(async () => t?.close());

  it("client.hello регистрирует устройство с возможностями и корнями", async () => {
    const c = await t.connect(await t.sessionToken("user:42", "dev-1"));
    c.send({
      type: "client.hello",
      protocol: 1,
      deviceId: "dev-1",
      capabilities: ["fs.read"],
      roots: [{ id: "r1", name: "Docs", path: "/home/u/Docs" }],
    });
    await new Promise((r) => setTimeout(r, 200));
    const list = await t.presence.list("acme", "user:42");
    const dev = list.find((d) => d.deviceId === "dev-1");
    expect(dev).toBeDefined();
    expect(dev?.capabilities).toEqual(["fs.read"]);
    await c.close();
  });
});

describe("client-gateway: Повторный client.hello", () => {
  let t: TestGateway;
  beforeAll(async () => {
    t = await startTestGateway();
  });
  afterAll(async () => t?.close());

  it("повторное hello заменяет возможности и корни", async () => {
    const c = await t.connect(await t.sessionToken("user:42", "dev-1"));
    c.send({ type: "client.hello", protocol: 1, deviceId: "dev-1", capabilities: ["fs.read"], roots: [{ id: "r1", name: "Docs", path: "/home/u/Docs" }] });
    await new Promise((r) => setTimeout(r, 200));
    c.send({ type: "client.hello", protocol: 1, deviceId: "dev-1", capabilities: ["fs.search"], roots: [] });
    await new Promise((r) => setTimeout(r, 200));
    const list = await t.presence.list("acme", "user:42");
    const dev = list.find((d) => d.deviceId === "dev-1");
    expect(dev?.capabilities).toEqual(["fs.search"]);
    expect(dev?.roots).toEqual([]);
    await c.close();
  });
});

describe("client-gateway: Устройство отключилось", () => {
  let t: TestGateway;
  beforeAll(async () => {
    t = await startTestGateway();
  });
  afterAll(async () => t?.close());

  it("после close() устройство исчезает из присутствия", async () => {
    const c = await t.connect(await t.sessionToken("user:42", "dev-1"));
    c.send({ type: "client.hello", protocol: 1, deviceId: "dev-1", capabilities: ["fs.read"], roots: [] });
    await new Promise((r) => setTimeout(r, 200));
    await c.close();
    const deadline = Date.now() + 2000;
    let present = true;
    while (Date.now() < deadline) {
      const list = await t.presence.list("acme", "user:42");
      present = list.some((d) => d.deviceId === "dev-1");
      if (!present) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(present).toBe(false);
  });
});

describe("client-gateway: deviceId не совпадает с токеном", () => {
  let t: TestGateway;
  beforeAll(async () => {
    t = await startTestGateway();
  });
  afterAll(async () => t?.close());

  it("hello с чужим deviceId даёт device_mismatch и присутствие пусто", async () => {
    const c = await t.connect(await t.sessionToken("user:42", "dev-1"));
    c.send({ type: "client.hello", protocol: 1, deviceId: "dev-2", capabilities: ["fs.read"], roots: [] });
    const err = await c.waitFor((m) => m.type === "error");
    expect(err).toMatchObject({ type: "error", code: "device_mismatch" });
    const list = await t.presence.list("acme", "user:42");
    expect(list).toHaveLength(0);
    await c.close();
  });
});

describe("client-gateway: Токен без устройства", () => {
  let t: TestGateway;
  beforeAll(async () => {
    t = await startTestGateway();
  });
  afterAll(async () => t?.close());

  it("hello с возможностями даёт device_mismatch, но user.message работает", async () => {
    const c = await t.connect(await t.sessionToken("user:42"));
    c.send({ type: "client.hello", protocol: 1, deviceId: "dev-x", capabilities: ["fs.read"], roots: [] });
    const err = await c.waitFor((m) => m.type === "error");
    expect(err).toMatchObject({ type: "error", code: "device_mismatch" });
    c.send({ type: "user.message", clientMessageId: "m1", text: "hi" });
    await new Promise((r) => setTimeout(r, 200));
    expect(t.runtime.messages).toEqual([{ tenant: "acme", userId: "user:42", clientMessageId: "m1", text: "hi" }]);
    await c.close();
  });
});

describe("client-gateway: Устройство отозвано", () => {
  let t: TestGateway;
  beforeAll(async () => {
    t = await startTestGateway();
  });
  afterAll(async () => t?.close());

  it("client-gateway: Отозванное устройство с ещё не истёкшим токеном — отзыв закрывает соединение (4403) и старый токен больше не принимается (403)", async () => {
    const token = await t.sessionToken("user:42", "dev-1");
    const c = await t.connect(token);
    c.send({ type: "client.hello", protocol: 1, deviceId: "dev-1", capabilities: [], roots: [] });
    await new Promise((r) => setTimeout(r, 200));
    const closed = new Promise<number>((resolve) => c.ws.once("close", (code) => resolve(code)));
    await t.gateway.revokeDevice("dev-1", Date.now());
    expect(await closed).toBe(4403);
    expect(c.received.find((m) => m.type === "error")).toMatchObject({ type: "error", code: "forbidden" });
    await expect(openClient(t.gateway.url, token)).rejects.toThrow(/HTTP 403/);
  });
});

describe("client-gateway: Устройство отозвано и сразу восстановлено", () => {
  let t: TestGateway;
  beforeAll(async () => {
    t = await startTestGateway();
  });
  afterAll(async () => t?.close());

  it("новый токен после отзыва подключается, старый всё ещё отклоняется", async () => {
    const oldToken = await t.sessionToken("user:42", "dev-9");
    const T = Date.now();
    await t.gateway.revokeDevice("dev-9", T);
    await new Promise((r) => setTimeout(r, 1100));
    const newToken = await t.sessionToken("user:42", "dev-9");
    const c = await t.connect(newToken);
    expect(c.ws.readyState).toBe(WebSocket.OPEN);
    await c.close();
    await expect(openClient(t.gateway.url, oldToken)).rejects.toThrow(/HTTP 403/);
  });
});

describe("client-gateway: Решение по согласованию", () => {
  let t: TestGateway;
  beforeAll(async () => {
    t = await startTestGateway();
  });
  afterAll(async () => t?.close());

  it("адресат принимает решение, запись попадает в runtime", async () => {
    t.runtime.approvals.set("harness/acme/user:42|c1", "user:42");
    const c = await t.connect(await t.sessionToken("user:42", "dev-1"));
    c.send({ type: "approval.decision", requestId: "harness/acme/user:42|c1", decisionId: "d1", decision: "approve" });
    await new Promise((r) => setTimeout(r, 200));
    expect(t.runtime.decisions).toHaveLength(1);
    expect(t.runtime.decisions[0].workflowId).toBe("harness/acme/user:42");
    expect(t.runtime.decisions[0].input.userId).toBe("user:42");
    const errors = c.received.filter((m) => m.type === "error");
    expect(errors).toHaveLength(0);
    await c.close();
  });
});

describe("client-gateway: Решение от постороннего", () => {
  let t: TestGateway;
  beforeAll(async () => {
    t = await startTestGateway();
  });
  afterAll(async () => t?.close());

  it("чужой пользователь получает conflict", async () => {
    t.runtime.approvals.set("harness/acme/user:42|c1", "user:42");
    const c = await t.connect(await t.sessionToken("user:7", "dev-1"));
    c.send({ type: "approval.decision", requestId: "harness/acme/user:42|c1", decisionId: "d1", decision: "approve" });
    const err = await c.waitFor((m) => m.type === "error");
    expect(err).toMatchObject({ type: "error", code: "conflict" });
    await c.close();
  });
});

describe("client-gateway: Отмена чужой задачи", () => {
  let t: TestGateway;
  beforeAll(async () => {
    t = await startTestGateway();
  });
  afterAll(async () => t?.close());

  it("чужая задача — forbidden, своя — cancel", async () => {
    t.runtime.tasks.set("run/acme/t1", "user:7");
    t.runtime.tasks.set("run/acme/t2", "user:42");
    const c = await t.connect(await t.sessionToken("user:42", "dev-1"));
    c.send({ type: "task.cancel", taskId: "run/acme/t1" });
    const err = await c.waitFor((m) => m.type === "error");
    expect(err).toMatchObject({ type: "error", code: "forbidden" });
    expect(t.runtime.controls).toHaveLength(0);
    c.send({ type: "task.cancel", taskId: "run/acme/t2" });
    await new Promise((r) => setTimeout(r, 200));
    expect(t.runtime.controls).toEqual([{ taskId: "run/acme/t2", command: "cancel", userId: "user:42" }]);
    await c.close();
  });
});

describe("device-tools-bridge: Результат принимается только от адресата", () => {
  let t: TestGateway;
  beforeAll(async () => {
    t = await startTestGateway();
  });
  afterAll(async () => t?.close());

  it("device-tools-bridge: Чужой результат и Результат пришёл дважды — результат от другого устройства не завершает вызов, повторный результат не дублируется", async () => {
    const a = await t.connect(await t.sessionToken("user:42", "dev-1"));
    a.send({ type: "client.hello", protocol: 1, deviceId: "dev-1", capabilities: [], roots: [] });
    await new Promise((r) => setTimeout(r, 200));

    await t.bridge.dispatch({
      callId: "k1",
      workflowId: "harness/acme/user:42",
      activityId: "a1",
      tenant: "acme",
      userId: "user:42",
      deviceId: "dev-1",
      call: {
        type: "device.call",
        callId: "k1",
        tool: "fs.read",
        args: { root: "r1", path: "a.txt" },
        deadline: new Date(Date.now() + 30000).toISOString(),
      },
    });
    const callMsg = await a.waitFor((m) => m.type === "device.call");
    expect(callMsg).toMatchObject({ type: "device.call", callId: "k1", tool: "fs.read" });

    const b = await t.connect(await t.sessionToken("user:42", "dev-2"));
    b.send({ type: "client.hello", protocol: 1, deviceId: "dev-2", capabilities: [], roots: [] });
    await new Promise((r) => setTimeout(r, 200));
    b.send({ type: "device.result", callId: "k1", ok: true, result: {} });
    await new Promise((r) => setTimeout(r, 300));
    expect(t.runtime.completed).toHaveLength(0);

    a.send({ type: "device.result", callId: "k1", ok: true, result: { data: "x" } });
    await new Promise((r) => setTimeout(r, 200));
    expect(t.runtime.completed).toHaveLength(1);
    expect(t.runtime.completed[0].workflowId).toBe("harness/acme/user:42");
    expect(t.runtime.completed[0].activityId).toBe("a1");

    a.send({ type: "device.result", callId: "k1", ok: true, result: { data: "y" } });
    await new Promise((r) => setTimeout(r, 200));
    expect(t.runtime.completed).toHaveLength(1);
    await a.close();
    await b.close();
  });
});

describe("client-gateway: Адресат переподключился", () => {
  let t: TestGateway;
  beforeAll(async () => {
    t = await startTestGateway();
  });
  afterAll(async () => t?.close());

  it("неотвеченный вызов доставляется при переподключении адресата", async () => {
    await t.bridge.dispatch({
      callId: "k2",
      workflowId: "harness/acme/user:42",
      activityId: "a2",
      tenant: "acme",
      userId: "user:42",
      deviceId: "dev-3",
      call: {
        type: "device.call",
        callId: "k2",
        tool: "fs.read",
        args: { root: "r1", path: "b.txt" },
        deadline: new Date(Date.now() + 30000).toISOString(),
      },
    });
    const c = await t.connect(await t.sessionToken("user:42", "dev-3"));
    c.send({ type: "client.hello", protocol: 1, deviceId: "dev-3", capabilities: [], roots: [] });
    const callMsg = await c.waitFor((m) => m.type === "device.call");
    expect(callMsg).toMatchObject({ type: "device.call", callId: "k2" });
    await c.close();
  });
});

describe("client-gateway: Два десктопа", () => {
  let t: TestGateway;
  beforeAll(async () => {
    t = await startTestGateway();
  });
  afterAll(async () => t?.close());

  it("вызов доставляется только адресату", async () => {
    const d1 = await t.connect(await t.sessionToken("user:42", "dev-1"));
    const d2 = await t.connect(await t.sessionToken("user:42", "dev-2"));
    d1.send({ type: "client.hello", protocol: 1, deviceId: "dev-1", capabilities: [], roots: [] });
    d2.send({ type: "client.hello", protocol: 1, deviceId: "dev-2", capabilities: [], roots: [] });
    d1.send({ type: "stream.resume" });
    d2.send({ type: "stream.resume" });
    await new Promise((r) => setTimeout(r, 200));
    await t.bridge.dispatch({
      callId: "k3",
      workflowId: "harness/acme/user:42",
      activityId: "a3",
      tenant: "acme",
      userId: "user:42",
      deviceId: "dev-1",
      call: { type: "device.call", callId: "k3", tool: "fs.read", args: { root: "r1", path: "c.txt" }, deadline: new Date(Date.now() + 30000).toISOString() },
    });
    await d1.waitFor((m) => m.type === "device.call");
    await new Promise((r) => setTimeout(r, 300));
    expect(d2.received.some((m) => m.type === "device.call")).toBe(false);
  });
});

describe("client-gateway: Токен истёк во время сессии", () => {
  let t: TestGateway;
  beforeAll(async () => {
    t = await startTestGateway(undefined, (c) => {
      c.sessionTtlSec = 2;
    });
  });
  afterAll(async () => t?.close());

  it("client-gateway: Токен истёк во время сессии — соединение закрывается с auth_expired (4401), сообщения больше не принимаются", async () => {
    const c = await t.connect(await t.sessionToken("user:42", "dev-1"));
    c.send({ type: "user.message", clientMessageId: "before", text: "до истечения" });
    const closed = new Promise<number>((resolve) => c.ws.once("close", (code) => resolve(code)));
    expect(await closed).toBe(4401);
    expect(c.received.find((m) => m.type === "error")).toMatchObject({ type: "error", code: "auth_expired" });
    expect(t.runtime.messages.map((m) => m.clientMessageId)).toEqual(["before"]);
  }, 10_000);
});

describe("client-gateway: Сообщения до client.hello", () => {
  let t: TestGateway;
  beforeAll(async () => {
    t = await startTestGateway();
  });
  afterAll(async () => t?.close());

  it("client-gateway: Сообщения до client.hello — реплика обрабатывается, устройство без локальных инструментов", async () => {
    const c = await t.connect(await t.sessionToken("user:42", "dev-1"));
    c.send({ type: "user.message", clientMessageId: "m-early", text: "привет" });
    await new Promise((r) => setTimeout(r, 300));
    // Turn reached the harness without a device: local tools are unavailable for it.
    expect(t.runtime.messages).toEqual([{ tenant: "acme", userId: "user:42", clientMessageId: "m-early", text: "привет" }]);
    expect(await t.presence.list("acme", "user:42")).toEqual([]);
    expect(c.received.filter((m) => m.type === "error")).toEqual([]);
    await c.close();
  });
});

describe("collaborative-spaces: Мультиплексирование подписок и Space Presence", () => {
  let t: TestGateway;
  beforeAll(async () => {
    t = await startTestGateway(undefined, (cfg) => {
      cfg.users["user:42"] = { status: "active", roles: ["employee"], email: "u42@acme.test", phone: null, preferredChannel: null, mailbox: null, canRun: [], deniedTools: [] };
      cfg.users["user:viewer"] = { status: "active", roles: ["employee"], email: "viewer@acme.test", phone: null, preferredChannel: null, mailbox: null, canRun: [], deniedTools: [] };
      cfg.users["user:outsider"] = { status: "active", roles: ["employee"], email: "out@acme.test", phone: null, preferredChannel: null, mailbox: null, canRun: [], deniedTools: [] };
      cfg.spaces.spc_team = {
        title: "Команда",
        status: "active",
        quotaBytes: 1024 * 1024 * 1024,
        members: { "user:42": "owner", "user:viewer": "viewer" },
        agents: [],
        connections: [],
      };
    });
  });
  afterAll(async () => t?.close());

  it("одновременная подписка на harness и несколько тредов + избирательный space.unsubscribe и mb:space-presence", async () => {
    const c = await t.connect(await t.sessionToken("user:42", "dev-1"));
    c.send({ type: "stream.resume" });
    c.send({ type: "space.subscribe", spaceId: "spc_team", threadId: "thr_1" });
    c.send({ type: "space.subscribe", spaceId: "spc_team", threadId: "thr_2" });
    await new Promise((r) => setTimeout(r, 250));

    const activePresence = await t.spacePresence.list("acme", "spc_team");
    expect(activePresence.map((p) => p.userId)).toEqual(["user:42"]);

    await t.stream.publish("harness/acme/user:42", { type: "assistant.message", responseId: "h-1", text: "личное сообщение" });
    await t.stream.publish("thread/acme/spc_team/thr_1", {
      type: "thread.message",
      messageId: "m-1",
      spaceId: "spc_team",
      threadId: "thr_1",
      author: { kind: "user", id: "user:viewer", name: "Viewer" },
      text: "в треде 1",
    });
    await t.stream.publish("thread/acme/spc_team/thr_2", {
      type: "thread.message",
      messageId: "m-2",
      spaceId: "spc_team",
      threadId: "thr_2",
      author: { kind: "user", id: "user:42", name: "Owner" },
      text: "в треде 2",
    });

    await c.waitFor((m) => m.type === "assistant.message" && m.text === "личное сообщение");
    await c.waitFor((m) => m.type === "thread.message" && m.threadId === "thr_1");
    await c.waitFor((m) => m.type === "thread.message" && m.threadId === "thr_2");

    // Unsubscribe only from thr_1: thr_2 remains active, and presence is preserved.
    c.send({ type: "space.unsubscribe", spaceId: "spc_team", threadId: "thr_1" });
    await new Promise((r) => setTimeout(r, 150));
    expect((await t.spacePresence.list("acme", "spc_team")).map((p) => p.userId)).toEqual(["user:42"]);

    await t.stream.publish("thread/acme/spc_team/thr_1", {
      type: "thread.message",
      messageId: "m-after-unsub",
      spaceId: "spc_team",
      threadId: "thr_1",
      author: { kind: "user", id: "user:42", name: "Owner" },
      text: "не должно прийти",
    });
    await t.stream.publish("thread/acme/spc_team/thr_2", {
      type: "thread.message",
      messageId: "m-still-live",
      spaceId: "spc_team",
      threadId: "thr_2",
      author: { kind: "user", id: "user:42", name: "Owner" },
      text: "должно прийти",
    });

    await c.waitFor((m) => m.type === "thread.message" && m.messageId === "m-still-live");
    expect(c.received.some((m) => m.type === "thread.message" && m.messageId === "m-after-unsub")).toBe(false);

    // Unsubscribing from the last thread (or closing the connection) removes the entry from mb:space-presence.
    await c.close();
    await new Promise((r) => setTimeout(r, 200));
    expect(await t.spacePresence.list("acme", "spc_team")).toEqual([]);
  });

  it("validates cached page contents after access checks, including same-length edits", async () => {
    const spaceId = "spc_team", threadId = "thr_sqlite";
    const messages = Array.from({length:50}, (_,i) => ({id:"m"+i, role:"user" as const, text:"sample ".repeat(80)+i}));
    t.runtime.spaceSnapshots.set(spaceId+"/"+threadId, {
      ready:true,archived:false,spaceId,threadId,title:"Test",updatedAt:new Date().toISOString(),messageCount:50,messages,activeRuns:[],
    });
    const read = async (historyTag?: string, user = "user:42") => {
      const c = await t.connect(await t.sessionToken(user));
      try {
        c.send({type:"space.subscribe",spaceId,threadId,pageSize:50,historyTag});
        return await c.waitFor(m => m.type === "error" || (m.type === "stream.snapshot" && m.threadId === threadId));
      } finally { await c.close(); }
    };
    const initial = await read("miss");
    if(initial.type!=="stream.snapshot" || !initial.historyTag) throw new Error("expected tag");
    const hit = await read(initial.historyTag);
    expect(hit).toMatchObject({historyUnchanged:true,historyTag:initial.historyTag,messages:[]});
    expect(JSON.stringify(hit).length).toBeLessThan(JSON.stringify(initial).length/10);
    expect(await read(initial.historyTag,"user:outsider")).toMatchObject({type:"error",code:"forbidden"});
    messages[0]!.text = "edited ".repeat(80)+"0";
    const changed = await read(initial.historyTag);
    if (changed.type!=="stream.snapshot") throw new Error("expected page");
    expect(changed.messages[0]?.text).toBe(messages[0]!.text);
    expect(changed.historyTag).not.toBe(initial.historyTag);
    expect(await read()).not.toHaveProperty("historyTag");
  });

  it("loads 50 rows at a time and lets a send pass a slow cold read without dropping the live echo", async () => {
    const spaceId = "spc_team", threadId = "thr_paged";
    const messages = Array.from({length:105}, (_,i) => ({id:"m"+i, role:"user" as const, text:"row "+i}));
    t.runtime.spaceSnapshots.set(spaceId+"/"+threadId, {
      ready:true,archived:false,spaceId,threadId,title:"Test",updatedAt:new Date().toISOString(),messageCount:105,messages,activeRuns:[],
    });
    const c = await t.connect(await t.sessionToken("user:42"));
    const saved = t.runtime.spaceThreadSnapshot.bind(t.runtime);
    const gate = Promise.withResolvers<void>();
    t.runtime.spaceThreadSnapshot = async (...args) => { await gate.promise; return saved(...args); };
    try {
      c.send({type:"space.subscribe",spaceId,threadId,pageSize:50});
      c.send({type:"user.message",spaceId,threadId,clientMessageId:"m-live",text:"live"});
      await expect.poll(()=>t.runtime.spaceMessages.some(m=>m.threadId===threadId)).toBe(true);
      await t.stream.publish("thread/acme/"+spaceId+"/"+threadId,{
        type:"thread.message",messageId:"m-live",spaceId,threadId,seq:106,text:"live",author:{kind:"user",id:"user:42",name:"Owner"}
      });
      gate.resolve();
      const snap = await c.waitFor(m=>m.type==="stream.snapshot" && m.threadId===threadId);
      expect(snap).toMatchObject({hasOlder:true,messages:expect.any(Array)});
      if (snap.type!=="stream.snapshot") throw Error();
      expect(snap.messages).toHaveLength(50);
      expect(snap.messages[0]?.seq).toBe(56);
      const echo = await c.waitFor(m=>m.type==="thread.message" && m.messageId==="m-live");
      expect(c.received.indexOf(echo)).toBeGreaterThan(c.received.indexOf(snap));
      for (const beforeSeq of [56,6]) {
        c.send({type:"threads.read",spaceId,threadId,requestId:"r"+beforeSeq,beforeSeq});
        const page = await c.waitFor(m=>m.type==="thread.transcript" && m.requestId==="r"+beforeSeq);
        if (page.type!=="thread.transcript") throw Error();
        expect(page.hasOlder).toBe(beforeSeq===56);
        expect(page.messages.at(-1)?.seq).toBe(beforeSeq-1);
        expect(page.messages.length).toBe(beforeSeq===56?50:5);
      }
    } finally {
      gate.resolve();
      t.runtime.spaceThreadSnapshot = saved;
      await c.close();
    }
  });

  it("drops an in-flight page and its buffered events on revocation", async () => {
    const spaceId = "spc_team", threadId = "thr_revoked";
    const c = await t.connect(await t.sessionToken("user:42"));
    const saved = t.runtime.spaceThreadSnapshot.bind(t.runtime);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    t.runtime.spaceThreadSnapshot = async () => {
      entered.resolve();
      await release.promise;
      return {
        ready: true, archived: false, spaceId, threadId, title: "Revoked", updatedAt: new Date().toISOString(),
        messageCount: 1, messages: [{ id: "m1", role: "user", text: "private" }], activeRuns: [],
      };
    };
    try {
      c.send({ type: "space.subscribe", spaceId, threadId, pageSize: 50 });
      await entered.promise;
      await t.stream.publish("thread/acme/spc_team/thr_revoked", {
        type: "thread.message", spaceId, threadId, messageId: "m2", text: "live",
        author: { kind: "user", id: "user:7", name: "Other" },
      });
      await t.gateway.revokeSpace({ tenant: "acme", userId: "user:42", kind: "member_removed", spaceId });
      release.resolve();
      await c.waitFor((m) => m.type === "space.member_removed");
      c.send({ type: "threads.list", spaceId, requestId: "barrier" });
      await c.waitFor((m) => m.type === "threads.listing" && m.requestId === "barrier");
      expect(c.received.some((m) => (m.type === "stream.snapshot" || m.type === "thread.message") && m.threadId === threadId)).toBe(false);
    } finally {
      release.resolve();
      t.runtime.spaceThreadSnapshot = saved;
      await c.close();
    }
  });

  it("restores only file cards from runs on the requested page", async () => {
    const spaceId = "spc_team", threadId = "thr_cards";
    const messages = ["old", "new"].map((runId) => ({ id: runId, runId, role: "assistant" as const, text: "Done" }));
    t.runtime.spaceSnapshots.set(spaceId + "/" + threadId, {
      ready: true, archived: false, spaceId, threadId, title: "Cards", updatedAt: new Date().toISOString(),
      messageCount: messages.length, messages, activeRuns: [],
    });
    for (const { runId } of messages) {
      await t.stream.publish("thread/acme/spc_team/thr_cards", {
        type: "tool.finished", runId, toolCallId: "save", tool: "doc.create", outcome: "ok", spaceId, threadId,
        artifact: { path: "artifacts/" + runId + "/result.txt", title: "Result", mediaType: "text/plain" },
      });
    }
    const c = await t.connect(await t.sessionToken("user:42"));
    try {
      c.send({ type: "space.subscribe", spaceId, threadId, pageSize: 1 });
      expect(await c.waitFor((m) => m.type === "stream.snapshot" && m.threadId === threadId))
        .toMatchObject({ hasOlder: true, artifacts: [{ runId: "new" }] });
      c.send({ type: "threads.read", spaceId, threadId, requestId: "old-card", beforeSeq: 2 });
      expect(await c.waitFor((m) => m.type === "thread.transcript" && m.requestId === "old-card"))
        .toMatchObject({ hasOlder: false, artifacts: [{ runId: "old" }] });
    } finally {
      await c.close();
    }
  });

  it("restores an explicit recipient for an older cached message when a viewer opens the thread", async () => {
    const spaceId = "spc_team", threadId = "thr_legacy";
    const row = { spaceId, threadId, author: { kind: "user" as const, id: "user:42", name: "Owner" }, text: "Thanks" };
    await t.stream.publish("thread/acme/spc_team/thr_legacy", { ...row, type: "thread.message", messageId: "m1" });
    t.runtime.spaceSnapshots.set("spc_team/thr_legacy", {
      ready: true, archived: false, spaceId, threadId, title: "Legacy", updatedAt: new Date().toISOString(), messageCount: 1,
      messages: [{ ...row, role: "user", id: "m1", addressedAgentIds: ["harness"] }], activeRuns: [],
    });
    const c = await t.connect(await t.sessionToken("user:viewer"));
    try {
      c.send({ type: "space.subscribe", spaceId, threadId });
      expect(await c.waitFor((m) => m.type === "thread.message" && m.messageId === "m1"))
        .toMatchObject({ text: "Thanks", addressedAgentIds: ["harness"] });
    } finally {
      await c.close();
    }
  });

  it("догон/снимок со stale cursor в space.subscribe возвращает stream.snapshot с spaceId и threadId", async () => {
    const key = "thread/acme/spc_team/thr_stale";
    const cursors: string[] = [];
    for (let i = 1; i <= 6; i += 1) {
      const r = await t.stream.publish(key, {
        type: "thread.message",
        messageId: `old-${i}`,
        spaceId: "spc_team",
        threadId: "thr_stale",
        author: { kind: "user", id: "user:42", name: "Owner" },
        text: `старое-${i}`,
      });
      cursors.push(r.cursor);
    }
    const oldCursor = cursors[0];
    await t.redis.xtrim(t.stream.key(key), "MAXLEN", 2);

    t.runtime.spaceSnapshots.set("spc_team/thr_stale", {
      ready: true,
      archived: false,
      spaceId: "spc_team",
      threadId: "thr_stale",
      title: "Снапшот",
      updatedAt: "2026-12-10T10:00:00.000Z",
      messageCount: 1,
      messages: [
        {
          role: "user",
          id: "trimmed",
          text: "обрезанное",
          spaceId: "spc_team",
          threadId: "thr_stale",
          author: { kind: "user", id: "user:42", name: "Owner" },
        },
      ],
      activeRuns: [],
    });

    const c = await t.connect(await t.sessionToken("user:42"));
    c.send({ type: "space.subscribe", spaceId: "spc_team", threadId: "thr_stale", cursor: oldCursor });
    const snap = await c.waitFor((m) => m.type === "stream.snapshot");
    expect(snap).toMatchObject({
      type: "stream.snapshot",
      spaceId: "spc_team",
      threadId: "thr_stale",
      messages: [{ id: "trimmed", text: "обрезанное" }],
    });
    await c.close();
  });

  it("проверяет роли viewer (read-only) и блокирует посторонних в Space", async () => {
    const viewer = await t.connect(await t.sessionToken("user:viewer"));
    const outsider = await t.connect(await t.sessionToken("user:outsider"));

    viewer.send({ type: "threads.create", requestId: "tc-1", spaceId: "spc_team", title: "Новый тред" });
    viewer.send({ type: "user.message", clientMessageId: "um-1", spaceId: "spc_team", threadId: "thr_1", text: "нельзя" });
    const errCreate = await viewer.waitFor((m) => m.type === "error" && m.ref === "tc-1");
    const errMsg = await viewer.waitFor((m) => m.type === "error" && m.ref === "user.message");
    expect(errCreate).toMatchObject({ type: "error", code: "forbidden", ref: "tc-1" });
    expect(errMsg).toMatchObject({ type: "error", code: "forbidden" });

    viewer.send({ type: "threads.list", requestId: "tl-1", spaceId: "spc_team" });
    await viewer.waitFor((m) => m.type === "threads.listing" && m.requestId === "tl-1");

    outsider.send({ type: "space.subscribe", spaceId: "spc_team", threadId: "thr_1" });
    const errOut = await outsider.waitFor((m) => m.type === "error" && m.ref === "space.subscribe");
    expect(errOut).toMatchObject({ type: "error", code: "forbidden" });

    await viewer.close();
    await outsider.close();
  });

  it("perf-commonize-stage-2: параллельная полоса чтения не блокирует user.message в том же WS-соединении", async () => {
    const c = await t.connect(await t.sessionToken("user:42"));
    c.send({ type: "threads.list", requestId: "tl-fast", spaceId: "spc_team" });
    c.send({ type: "user.message", clientMessageId: "um-nonblock", text: "привет без блокировки" });
    const listing = await c.waitFor((m) => m.type === "threads.listing" && m.requestId === "tl-fast");
    expect(listing.type).toBe("threads.listing");
    expect(t.runtime.messages.some((m) => m.clientMessageId === "um-nonblock")).toBe(true);
    await c.close();
  });
});

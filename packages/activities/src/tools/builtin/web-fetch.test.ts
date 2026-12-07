import { MockAgent } from "undici";
import { afterEach, describe, expect, it } from "vitest";
import { ToolError, type ToolCallContext } from "../types.js";
import { webFetchTool, type WebFetchResult } from "./web-fetch.js";
import { BlockedAddressError, guardedLookup, isInternalAddress } from "./net-guard.js";
import { htmlToText } from "./html-text.js";

const ctx: ToolCallContext = {
  runId: "r",
  workflowId: "w",
  toolCallId: "c",
  idempotencyKey: "w/c",
  tenant: "acme",
  userId: "u",
  agentId: "a",
  signal: new AbortController().signal,
  heartbeat: () => {},
};

afterEach(async () => {
  await fetch("http://localhost:1/", { method: "GET" }).catch(() => {});
});

describe("tool-execution: Загрузка страницы", () => {
  it("успешная загрузка HTML-страницы возвращает текст без скриптов", async () => {
    const agent = new MockAgent();
    agent.disableNetConnect();
    agent.get("https://example.com").intercept({ path: "/prices", method: "GET" }).reply(200, "<html><head><title>Цены</title><script>evil()</script></head><body><p>Цена 10</p></body></html>", { headers: { "content-type": "text/html; charset=utf-8" } });
    const tool = webFetchTool({ dispatcher: agent });
    const result = (await tool.execute("web.fetch@1", { url: "https://example.com/prices" }, ctx)) as WebFetchResult;
    expect(result.status).toBe(200);
    expect(result.title).toBe("Цены");
    expect(result.text).toContain("Цена 10");
    expect(result.text).not.toContain("evil");
    expect(result.url).toBe("https://example.com/prices");
    expect(result.truncated).toBe(false);
  });
});

describe("tool-execution: Внутренний адрес", () => {
  it.each([
    "http://127.0.0.1/",
    "http://10.1.2.3/x",
    "http://192.168.0.1/",
    "http://169.254.169.254/latest/meta-data",
    "http://localhost:8080/",
    "http://[::1]/",
    "http://metadata.internal/",
  ])("запрещённый URL %s отклоняется с blocked_address", async (url) => {
    const agent = new MockAgent();
    agent.disableNetConnect();
    const tool = webFetchTool({ dispatcher: agent });
    await expect(tool.execute("web.fetch@1", { url }, ctx)).rejects.toSatisfy((e: unknown) => e instanceof ToolError && e.code === "blocked_address");
  });

  it.each(["10.0.0.1", "172.16.5.4", "::1", "fd00::1", "::ffff:127.0.0.1", "100.64.1.1"])("isInternalAddress(%s) -> true", (addr) => {
    expect(isInternalAddress(addr)).toBe(true);
  });

  it.each(["93.184.216.34", "2606:4700::1111"])("isInternalAddress(%s) -> false", (addr) => {
    expect(isInternalAddress(addr)).toBe(false);
  });
});

describe("tool-execution: Перенаправление на внутренний адрес", () => {
  it("переход на внутренний IP после редиректа -> blocked_address", async () => {
    const agent = new MockAgent();
    agent.disableNetConnect();
    agent.get("https://example.com").intercept({ path: "/go", method: "GET" }).reply(302, "", { headers: { location: "http://10.0.0.5/admin" } });
    const tool = webFetchTool({ dispatcher: agent });
    await expect(tool.execute("web.fetch@1", { url: "https://example.com/go" }, ctx)).rejects.toSatisfy((e: unknown) => e instanceof ToolError && e.code === "blocked_address");
  });

  it("относительный редирект разрешён и приводит к финальному URL", async () => {
    const agent = new MockAgent();
    agent.disableNetConnect();
    agent.get("https://example.com").intercept({ path: "/a", method: "GET" }).reply(301, "", { headers: { location: "/b" } });
    agent.get("https://example.com").intercept({ path: "/b", method: "GET" }).reply(200, "ok", { headers: { "content-type": "text/plain" } });
    const tool = webFetchTool({ dispatcher: agent });
    const result = (await tool.execute("web.fetch@1", { url: "https://example.com/a" }, ctx)) as WebFetchResult;
    expect(result.url).toBe("https://example.com/b");
    expect(result.text).toBe("ok");
  });

  it("цикл перенаправлений -> too_many_redirects", async () => {
    const agent = new MockAgent();
    agent.disableNetConnect();
    agent.get("https://example.com").intercept({ path: "/loop", method: "GET" }).reply(302, "", { headers: { location: "/loop" } }).persist();
    const tool = webFetchTool({ dispatcher: agent });
    await expect(tool.execute("web.fetch@1", { url: "https://example.com/loop" }, ctx)).rejects.toSatisfy((e: unknown) => e instanceof ToolError && e.code === "too_many_redirects");
  });

  it("редирект на недопустимый протокол -> blocked_scheme", async () => {
    const agent = new MockAgent();
    agent.disableNetConnect();
    agent.get("https://example.com").intercept({ path: "/ftp", method: "GET" }).reply(302, "", { headers: { location: "ftp://example.com/x" } });
    const tool = webFetchTool({ dispatcher: agent });
    await expect(tool.execute("web.fetch@1", { url: "https://example.com/ftp" }, ctx)).rejects.toSatisfy((e: unknown) => e instanceof ToolError && e.code === "blocked_scheme");
  });
});

describe("tool-execution: Крупный ответ обрезается", () => {
  it("тело длиннее maxBytes усекается и помечается truncated", async () => {
    const agent = new MockAgent();
    agent.disableNetConnect();
    agent.get("https://example.com").intercept({ path: "/big", method: "GET" }).reply(200, "x".repeat(100), { headers: { "content-type": "text/plain" } });
    const tool = webFetchTool({ dispatcher: agent, maxBytes: 10 });
    const result = (await tool.execute("web.fetch@1", { url: "https://example.com/big" }, ctx)) as WebFetchResult;
    expect(result.text.length).toBe(10);
    expect(result.truncated).toBe(true);
  });
});

describe("tool-execution: Неверный ввод", () => {
  it.each([{ url: "file:///etc/passwd" }, { url: "nope" }])("недопустимый URL %j -> invalid_input", async (input) => {
    const agent = new MockAgent();
    agent.disableNetConnect();
    const tool = webFetchTool({ dispatcher: agent });
    await expect(tool.execute("web.fetch@1", input, ctx)).rejects.toSatisfy((e: unknown) => e instanceof ToolError && e.code === "invalid_input");
  });
});

describe("tool-execution: guardedLookup", () => {
  it("локальное имя, разрешающееся во внутренний адрес, вызывает BlockedAddressError", async () => {
    await expect(
      new Promise<void>((resolve, reject) => {
        guardedLookup("localhost", {}, (err) => {
          if (err) reject(err);
          else resolve();
        });
      }),
    ).rejects.toBeInstanceOf(BlockedAddressError);
  });
});

describe("tool-execution: htmlToText", () => {
  it("удаляет стили, скрипты и комментарии; декодирует сущности; сохраняет разрывы абзацев", () => {
    const html = `<html><head><style>.a{color:red}</style><script>bad()</script></head><body><!-- comment --><p>Line&nbsp;1 &amp; more</p><div>Block</div></body></html>`;
    const { title, text } = htmlToText(html);
    expect(title).toBe("");
    expect(text).not.toContain("color:red");
    expect(text).not.toContain("bad()");
    expect(text).not.toContain("comment");
    expect(text).toContain("Line 1 & more");
    expect(text).toContain("Block");
    expect(text).toMatch(/Line 1 & more\nBlock/);
  });
});

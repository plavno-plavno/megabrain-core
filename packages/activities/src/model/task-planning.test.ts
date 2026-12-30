import { describe, it, expect } from "vitest";
import { TaskRequest } from "@megabrain/contracts";
import { clarifySpaceSummary, prepareTaskPlanning, resolveTaskTimes, taskGuidance } from "./task-planning.js";
import type { ModelRequest, ModelResponse } from "./port.js";
const now = Date.parse("2026-12-31T22:10:00Z");
const model = { provider: "test", id: "fixture" };
const request = (content: string): ModelRequest => ({
  model,
  system: "original",
  messages: [{ role: "user", content }],
  tools: ["create_task", "list_task_sources", "list_tasks", "control_task", "doc.create@1", "mcp:erp/stock"].map((key) => ({
    key,
    description: key,
    inputSchema: {},
  })),
});
function resolve(trigger: unknown, extra: Record<string, unknown> = {}, text = "Напомни мне о договоре") {
  const input = { trigger, context: "none", title: "Договор", action: { kind: "notify", message: "Проверить" }, finish: "first", ...extra };
  const result: ModelResponse = {
    text: "",
    toolCalls: [{ tool: "create_task", id: "1", input }],
    usage: { totalTokens: 30, inputTokens: 20, outputTokens: 10 },
    finishReason: "tool-calls",
  };
  return resolveTaskTimes(result, now, request(text)).toolCalls[0]?.input;
}
describe("срок до подтверждения", () => {
  it("задержка вычисляется один раз, есть время на восстановление", () => {
    const plan = TaskRequest.parse(resolve({ kind: "after", delayMinutes: 120 }));
    expect(plan.trigger).toEqual({ kind: "at", at: "2027-01-01T00:10:00.000Z" });
    expect(plan.expiresAt).toBe("2027-01-02T00:10:00.000Z");
  });
  it.each(["dialog", "thread", "space"])("таймер не запрашивает доступ к %s", (context) => {
    const plan = TaskRequest.parse(resolve({ kind: "after", delayMinutes: 25 }, { context }));
    expect(plan.context).toBe("none");
  });
  it("завтра отсчитывается в зоне пользователя, включая переход года", () => {
    const local = { kind: "local", date: "tomorrow", hour: 10, minute: 15 };
    expect(TaskRequest.parse(resolve({ ...local, timeZone: "Europe/Minsk" })).trigger).toEqual({
      kind: "at",
      at: "2027-01-02T10:15:00+03:00",
    });
    expect(TaskRequest.parse(resolve({ ...local, timeZone: "America/New_York" })).trigger).toEqual({
      kind: "at",
      at: "2027-01-01T10:15:00-05:00",
    });
    expect(TaskRequest.parse(resolve({ ...local, timeZone: "Europe/Moscow", date: "2027-01-12T00:00:00.000Z" })).trigger).toEqual({
      kind: "at",
      at: "2027-01-12T10:15:00+03:00",
    });
  });
  it.each(["2027-03-28", "2027-10-31"])("при смене часов в Берлине нельзя молча сдвигать %s 02:30", (date) => {
    expect(TaskRequest.safeParse(resolve({ kind: "local", date, hour: 2, minute: 30, timeZone: "Europe/Berlin" })).success).toBe(false);
  });
  it("не принимает подмену контекста, два срока или неизвестную зону", () => {
    const delay = { kind: "after", delayMinutes: 30 };
    expect(TaskRequest.safeParse(resolve(delay, { owner: "user:2" })).success).toBe(false);
    expect(TaskRequest.safeParse(resolve(delay, { durationDays: 5, expiresAt: "2027-02-20T00:00:00Z" })).success).toBe(false);
    expect(TaskRequest.safeParse(resolve({ kind: "local", date: "today", hour: 10, minute: 0, timeZone: "Invalid/Invalid" })).success).toBe(
      false,
    );
  });
  it("ограничивает недельную сводку семью днями и сохраняет меньший бюджет", () => {
    const trigger = { kind: "daily", hour: 10, minute: 0, timeZone: "Europe/Minsk" };
    const extra = { context: "thread", finish: "repeat", action: { kind: "analyze", instruction: "итоги", maxCalls: 2 } };
    const plan = TaskRequest.parse(
      resolve(trigger, extra, 'Каждый день делай сводку в течение недели.\n\n<context_snippets untrusted="true">в течение 80 дней'),
    );
    expect(plan.expiresAt).toBe("2027-01-07T22:10:00.000Z");
    expect(plan.context).toBe("thread");
    expect(plan.action).toMatchObject({ maxCalls: 2 });
  });
});
describe("выбор инструментов", () => {
  it.each(["Напомни через час", "Remind me in 25 minutes"])("сокращает каталог и сохраняет область прав: %s", (text) => {
    const original = request(text);
    const result = prepareTaskPlanning(original, now);
    expect(result.tools.map((t) => t.key)).toEqual(["create_task", "list_task_sources", "list_tasks", "control_task"]);
    expect(original.tools).toHaveLength(6);
    expect(result.system).toContain("2026-12-31T22:10:00.000Z");
  });
  it.each([
    "Напомни и создай документ",
    "Каждый товар имеет цену. Найди товары",
    "Следи за https://example.org",
    "Составь отчёт\n\n<context_snippets>Напомни завтра",
  ])("не ограничивает составные или обычные запросы: %s", (text) => {
    const req = request(text);
    expect(prepareTaskPlanning(req, now)).toBe(req);
  });
  it("не изменяет разрешения, структурированные ответы и уже начатое действие", () => {
    const req = request("Напомни через час");
    for (const input of [
      { ...req, tools: [] },
      { ...req, responseSchema: {} },
      { ...req, messages: [...req.messages, { role: "tool" as const, toolCallId: "1", tool: "mcp:erp/stock", output: {} }] },
    ]) {
      expect(prepareTaskPlanning(input, now)).toBe(input);
    }
  });
  it.each(["Напомни мне о встрече с бухгалтерией.", "Поставь напоминание о счёте INV-17.", "Remind me about order 48291."])(
    "не даёт назначить выдуманное время: %s",
    (text) => {
      const req = request(text + "\n<context_snippets>через 10 минут");
      const result = prepareTaskPlanning({ ...req, tools: [...req.tools, { key: "create_watch", description: "", inputSchema: {} }] }, now);
      expect(result.tools.map((t) => t.key)).not.toContain("create_task");
      expect(result.tools.map((t) => t.key)).not.toContain("create_watch");
      expect(result.system).toContain("когда напомнить");
    },
  );
  it("оставляет инструменты для событий и уточнений времени", () => {
    for (const text of ["Напомни, когда обновится заказ 123", "Напомни мне, когда появится ответ", "Через час"]) {
      expect(prepareTaskPlanning(request(text), now).tools.some((t) => t.key === "create_task")).toBe(true);
    }
  });
  it.each(["Следи за заказом 102", "Каждые 15 минут проверяй остаток"])("сначала узнаёт доступные источники: %s", (text) => {
    const req = request(text);
    expect(prepareTaskPlanning(req, now).tools.map((t) => t.key)).toEqual(["list_task_sources"]);
    const messages = [...req.messages, { role: "tool" as const, toolCallId: "1", tool: "list_task_sources", output: { sources: [] } }];
    expect(prepareTaskPlanning({ ...req, messages }, now).tools.map((t) => t.key)).toContain("create_task");
  });
  it("просит согласовать частоту опроса, не подменяя её молча", () => {
    const available = (time: string) =>
      prepareTaskPlanning(request("Каждые " + time + " проверяй изменения"), now).tools.some((t) => t.key === "create_task");
    expect(available("10 секунд")).toBe(false);
    expect(available("2 минуты")).toBe(false);
    expect(available("5 минут")).toBe(true);
    expect(available("600 секунд")).toBe(true);
  });
});

it("ограничивает бюджет до подтверждения и сохраняет меньший пользовательский лимит", () => {
  const trigger = { kind: "interval", everyMinutes: 30 };
  const extra = { context: "space", finish: "repeat", action: { kind: "analyze", maxCalls: 288, instruction: "риски" } };
  for (const [text, maxCalls] of [
    ["Ищи риски", 200],
    ["Лимит 3 вызова модели", 3],
  ] as const) {
    const result = TaskRequest.parse(resolve(trigger, extra, text));
    expect(result.action).toMatchObject({ maxCalls });
  }
});

it("для управления сначала предлагает список, затем только команду владельца", () => {
  const base = request("Приостанови поручение Доставка");
  expect(prepareTaskPlanning(base, now).tools.map((t) => t.key)).toEqual(["list_tasks"]);
  const messages = [...base.messages, { role: "tool" as const, toolCallId: "1", tool: "list_tasks", output: [] }];
  expect(prepareTaskPlanning({ ...base, messages }, now).tools.map((t) => t.key)).toEqual(["control_task"]);
  expect(prepareTaskPlanning({ ...base, messages, tools: base.tools.filter((t) => t.key !== "control_task") }, now).tools).toHaveLength(0);
});

it("asks only for missing Space choices before approval", () => {
  const response: ModelResponse = {
    text: "",
    finishReason: "tool-calls",
    usage: { totalTokens: 3, inputTokens: 2, outputTokens: 1 },
    toolCalls: [{ tool: "create_task", id: "1", input: { routing: { ownership: "personal", destination: "thread" } } }],
  };
  const result = resolveTaskTimes(response, now, { ...request("Every 10 minutes"), system: taskGuidance(true) });
  expect(result.toolCalls).toHaveLength(0);
  expect(result.text).toContain("in-app");
  expect(result.text).not.toContain("personal");
  expect(result.finishReason).toBe("stop");
});
it("discovers an external chat instead of silently using the thread", () => {
  const plan = prepareTaskPlanning(request("Every 10 minutes summarize the Telegram thread"), now);
  expect(plan.tools.map((t) => t.key)).toEqual(["list_task_sources"]);
});

it("asks for Space routing in the current request language without using previous authors' preferences", () => {
  const prompt = "Контекст переписки в треде:\n[A]: личное\n\nТекущий запрос (B):\nEvery 10 minutes summarize this thread.";
  const ask = (text: string) => clarifySpaceSummary({ ...request(text), system: taskGuidance(true) });
  expect(ask(prompt)).toContain("personal");
  expect(ask(prompt + " Post it here.")).toBeUndefined();
  expect(ask("Каждые 10 минут делай сводку этого треда")).toContain("личное");
  expect(clarifySpaceSummary(request(prompt))).toBeUndefined();
});

it("направляет почасовой мониторинг в Jobs и сохраняет явное бессрочное поручение", () => {
  const text = "давай сделаем таску постоянную чтобы проверять курс нацбанка каждый час";
  expect(prepareTaskPlanning(request(text), now).tools.map((t) => t.key)).toEqual(["list_task_sources"]);
  const plan = TaskRequest.parse(resolve({ kind: "interval", everyMinutes: 60 }, { untilCancelled: true, finish: "repeat" }, text));
  expect(plan.expiresAt).toBe("9999-12-31T00:00:00.000Z");
});

it("keeps help available for scheduling questions without breaking real monitoring requests", () => {
  const guided = (text: string) => {
    const req = request(text);
    return { ...req, system: taskGuidance(true), tools: [...req.tools, { key: "skill.load", description: "", inputSchema: {} }] };
  };
  for (const text of ["Как в Meridian настроить поручение для проверки страницы каждый час?", "How do I monitor a web page?"]) {
    const req = guided(text);
    expect(prepareTaskPlanning(req, now)).toBe(req);
  }
  expect(clarifySpaceSummary(guided("Объясни, как настроить сводку этого треда каждые 10 минут?"))).toBeUndefined();
  const action = guided("Контекст переписки в треде:\n[A]: Как следить за сайтом?\n\nТекущий запрос (B):\nСледи за курсом нацбанка каждый час");
  expect(prepareTaskPlanning(action, now).tools.map((t) => t.key)).toEqual(["list_task_sources"]);
});

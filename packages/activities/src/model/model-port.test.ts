import { APICallError } from "@ai-sdk/provider";
import { ApplicationFailure } from "@temporalio/common";
import { MockActivityEnvironment } from "@temporalio/testing";
import { describe, expect, it, vi } from "vitest";
import { createModelActivities, MODEL_ERROR_TYPE } from "./activity.js";
import { AiSdkModelPort, classifyModelError } from "./ai-sdk.js";
import { ModelError } from "./port.js";
import { ToolNameMap } from "./tool-names.js";
import { FakeLanguageModel } from "../testing/fake-model.js";

describe("client-gateway: Потоковый ответ", () => {
  it("onDelta получает фрагменты по мере генерации, результат содержит полный текст и usage", async () => {
    const fake = new FakeLanguageModel([{ text: ["При", "вет"] }]);
    const port = new AiSdkModelPort(() => fake);
    const deltas: string[] = [];
    const result = await port.call(
      { model: { provider: "fake", id: "x" }, messages: [{ role: "user", content: "hi" }], tools: [] },
      { onDelta: (t) => { deltas.push(t); } },
    );
    expect(deltas).toEqual(["При", "вет"]);
    expect(result.text).toBe("Привет");
    expect(result.finishReason).toBe("stop");
    expect(result.usage.totalTokens).toBe(15);
    expect(result.usage.cachedInputTokens).toBe(0);
  });

  it("извлекает cachedInputTokens из inputTokenDetails.cacheReadTokens", async () => {
    const fake = new FakeLanguageModel([
      { text: ["ok"], usage: { inputTokens: 1000, cachedInputTokens: 600, outputTokens: 200 } },
    ]);
    const port = new AiSdkModelPort(() => fake);
    const result = await port.call({
      model: { provider: "fake", id: "x" },
      messages: [{ role: "user", content: "hi" }],
      tools: [],
    });
    expect(result.usage).toEqual({
      inputTokens: 1000,
      cachedInputTokens: 600,
      outputTokens: 200,
      totalTokens: 1200,
    });
  });
});

describe("agent-workflow: Ход диалога", () => {
  it("preserves a truncated plan's stop reason and usage without decoding or retrying partial JSON", async () => {
    const fake = new FakeLanguageModel([{ text: ['{"assignments":'], finishReason: "length" }]);
    const result = await new AiSdkModelPort(() => fake).call({
      model: { provider: "fake", id: "x" }, messages: [{ role: "user", content: "plan" }],
      responseSchema: { type: "object" }, tools: [],
    });
    expect(result.finishReason).toBe("length");
    expect(result.usage.totalTokens).toBe(15);
    expect(result.object).toBeUndefined();
  });

  it("вызов инструмента возвращается с платформенным ключом, а провайдеру передаётся допустимое имя", async () => {
    const key = "mcp:erp/stock.get";
    const names = new ToolNameMap([key]);
    const providerName = names.providerName(key);
    const fake = new FakeLanguageModel([
      { toolCalls: [{ id: "c1", name: providerName, input: { sku: "A-1" } }] },
    ]);
    const port = new AiSdkModelPort(() => fake);
    const result = await port.call({
      model: { provider: "fake", id: "x" },
      messages: [{ role: "user", content: "q" }],
      tools: [
        {
          key,
          description: "d",
          inputSchema: { type: "object", properties: { sku: { type: "string" } }, required: ["sku"] },
        },
      ],
    });
    expect(result.toolCalls).toEqual([{ id: "c1", tool: key, input: { sku: "A-1" } }]);
    expect(providerName).toMatch(/^[a-zA-Z0-9_-]+$/);
    expect(fake.calls[0]?.tools?.map((t) => t.name)).toEqual([providerName]);
  });

  it("история с assistant toolCalls и tool result принимается без ошибок", async () => {
    const key = "mcp:erp/stock.get";
    const names = new ToolNameMap([key]);
    const providerName = names.providerName(key);
    const fake = new FakeLanguageModel([{ text: ["ok"] }]);
    const port = new AiSdkModelPort(() => fake);
    const result = await port.call({
      model: { provider: "fake", id: "x" },
      messages: [
        { role: "user", content: "q" },
        { role: "assistant", content: "", toolCalls: [{ id: "c1", tool: key, input: { sku: "A-1" } }] },
        { role: "tool", toolCallId: "c1", tool: key, output: { qty: 5 } },
      ],
      tools: [],
    });
    expect(result.text).toBe("ok");
    const prompt = fake.calls[0]?.prompt ?? [];
    expect(prompt.map((m) => m.role)).toEqual(["user", "assistant", "tool"]);
    expect(JSON.stringify(prompt[1])).toContain(`"toolName":"${providerName}"`);
    expect(JSON.stringify(prompt[2])).toContain('"qty":5');
  });
});

describe("ToolNameMap", () => {
  it("ключи переводятся в имена, допустимые у провайдера, с обратным соответствием", () => {
    const keys = ["web.fetch@1", "mcp:erp/po.create", "fs.read"];
    const map = new ToolNameMap(keys);
    for (const key of keys) {
      const name = map.providerName(key);
      expect(name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
      expect(map.key(name)).toBe(key);
    }
  });

  it("два ключа, санитизирующиеся в одно базовое имя, получают разные имена", () => {
    const a = "a.b.c";
    const b = "a_b_c";
    const map = new ToolNameMap([a, b]);
    const na = map.providerName(a);
    const nb = map.providerName(b);
    expect(na).not.toBe(nb);
    expect(map.key(na)).toBe(a);
    expect(map.key(nb)).toBe(b);
  });

  it("key для неизвестного имени возвращает undefined", () => {
    const map = new ToolNameMap(["fs.read"]);
    expect(map.key("unknown")).toBeUndefined();
  });
});

describe("agent-workflow: Сбой вызова модели", () => {
  it("APICallError 429 классифицируется как повторяемый со статусом и паузой из Retry-After", () => {
    const err = classifyModelError(
      new APICallError({
        message: "m",
        url: "u",
        requestBodyValues: {},
        statusCode: 429,
        responseHeaders: { "retry-after": "7" },
        isRetryable: true,
      }),
    );
    expect(err).toBeInstanceOf(ModelError);
    expect(err.retryable).toBe(true);
    expect(err.status).toBe(429);
    expect(err.retryAfterMs).toBe(7000);
  });

  it("statusCode 503 — повторяемый", () => {
    const err = classifyModelError(
      new APICallError({ message: "m", url: "u", requestBodyValues: {}, statusCode: 503, responseHeaders: {}, isRetryable: true }),
    );
    expect(err.retryable).toBe(true);
  });

  it("statusCode 400 — не повторяемый", () => {
    const err = classifyModelError(
      new APICallError({ message: "m", url: "u", requestBodyValues: {}, statusCode: 400, responseHeaders: {}, isRetryable: false }),
    );
    expect(err.retryable).toBe(false);
  });

  it("statusCode 401 — не повторяемый", () => {
    const err = classifyModelError(
      new APICallError({ message: "m", url: "u", requestBodyValues: {}, statusCode: 401, responseHeaders: {}, isRetryable: false }),
    );
    expect(err.retryable).toBe(false);
  });

  it("сетевая ошибка без ответа (plain Error) — повторяемая", () => {
    const err = classifyModelError(new Error("socket hang up"));
    expect(err.retryable).toBe(true);
  });

  it("port.call с ошибкой 400 отклоняется ModelError retryable=false", async () => {
    const fake = new FakeLanguageModel([
      { error: new APICallError({ message: "bad", url: "u", requestBodyValues: {}, statusCode: 400, responseHeaders: {}, isRetryable: false }) },
    ]);
    const port = new AiSdkModelPort(() => fake);
    await expect(
      port.call({ model: { provider: "fake", id: "x" }, messages: [{ role: "user", content: "hi" }], tools: [] }),
    ).rejects.toMatchObject({ retryable: false });
  });
});

describe("agent-workflow: Activity стрима и heartbeat", () => {
  it("заменяет пустой ответ до первого действия и не повторяет запрос модели", async () => {
    const fake = new FakeLanguageModel([{ text: ["."] }]);
    const port = new AiSdkModelPort(() => fake);
    const calls = vi.spyOn(port, "call");
    const sink = { reset: vi.fn(async () => {}), delta: vi.fn(async () => {}) };
    const env = new MockActivityEnvironment();
    const result = await env.run(createModelActivities({ port, sink }).callModel, {
      request: {
        model: { provider: "fake", id: "x" },
        messages: [{ role: "user", content: "Напомни через 15 минут" }],
        tools: [{ key: "create_task", description: "задача", inputSchema: {} }],
      },
      stream: { key: "k", responseId: "r" },
    });
    expect(calls).toHaveBeenCalledTimes(1);
    expect(result.text).toContain("без изменений");
    expect(result.toolCalls).toHaveLength(0);
    expect(sink.reset).toHaveBeenCalledOnce();
    expect(sink.delta).toHaveBeenLastCalledWith("k", "r", result.text, undefined);
  });

  it("при attempt>1 sink.reset вызывается один раз до первого delta; delta получает фрагменты", async () => {
    const fake = new FakeLanguageModel([{ text: ["a", "b"] }]);
    const port = new AiSdkModelPort(() => fake);
    const resetSpy = vi.fn(async () => {});
    const deltaSpy = vi.fn(async () => {});
    const sink = { reset: resetSpy, delta: deltaSpy };
    const acts = createModelActivities({ port, sink, heartbeatEveryMs: 0 });
    const env = new MockActivityEnvironment({ attempt: 2 });
    await env.run(acts.callModel, {
      request: { model: { provider: "fake", id: "x" }, messages: [{ role: "user", content: "hi" }], tools: [] },
      stream: { key: "harness/acme/user:42", responseId: "r1" },
    });
    expect(resetSpy).toHaveBeenCalledTimes(1);
    expect(resetSpy).toHaveBeenCalledWith("harness/acme/user:42", "r1");
    const resetIdx = resetSpy.mock.invocationCallOrder[0];
    const firstDeltaIdx = deltaSpy.mock.invocationCallOrder[0];
    expect(resetIdx).toBeLessThan(firstDeltaIdx);
    expect(deltaSpy).toHaveBeenCalledWith("harness/acme/user:42", "r1", "a");
    expect(deltaSpy).toHaveBeenCalledWith("harness/acme/user:42", "r1", "b");
  });

  it("при attempt=1 sink.reset не вызывается", async () => {
    const fake = new FakeLanguageModel([{ text: ["a"] }]);
    const port = new AiSdkModelPort(() => fake);
    const resetSpy = vi.fn(async () => {});
    const deltaSpy = vi.fn(async () => {});
    const sink = { reset: resetSpy, delta: deltaSpy };
    const acts = createModelActivities({ port, sink, heartbeatEveryMs: 0 });
    const env = new MockActivityEnvironment({ attempt: 1 });
    await env.run(acts.callModel, {
      request: { model: { provider: "fake", id: "x" }, messages: [{ role: "user", content: "hi" }], tools: [] },
      stream: { key: "k", responseId: "r" },
    });
    expect(resetSpy).not.toHaveBeenCalled();
  });

  it("heartbeat'ы отправляются во время потока", async () => {
    const fake = new FakeLanguageModel([{ text: ["a", "b"], delayMs: 5 }]);
    const port = new AiSdkModelPort(() => fake);
    const resetSpy = vi.fn(async () => {});
    const deltaSpy = vi.fn(async () => {});
    const sink = { reset: resetSpy, delta: deltaSpy };
    const acts = createModelActivities({ port, sink, heartbeatEveryMs: 0 });
    const env = new MockActivityEnvironment({ attempt: 1 });
    let beats = 0;
    env.on("heartbeat", () => { beats += 1; });
    await env.run(acts.callModel, {
      request: { model: { provider: "fake", id: "x" }, messages: [{ role: "user", content: "hi" }], tools: [] },
      stream: { key: "k", responseId: "r" },
    });
    expect(beats).toBeGreaterThan(0);
  });
});

describe("agent-workflow: Activity маппинг ошибок", () => {
  it("ошибка 400 -> ApplicationFailure типа ModelError nonRetryable=true", async () => {
    const fake = new FakeLanguageModel([
      { error: new APICallError({ message: "bad", url: "u", requestBodyValues: {}, statusCode: 400, responseHeaders: {}, isRetryable: false }) },
    ]);
    const port = new AiSdkModelPort(() => fake);
    const resetSpy = vi.fn(async () => {});
    const deltaSpy = vi.fn(async () => {});
    const sink = { reset: resetSpy, delta: deltaSpy };
    const acts = createModelActivities({ port, sink, heartbeatEveryMs: 0 });
    const env = new MockActivityEnvironment({ attempt: 1 });
    await expect(
      env.run(acts.callModel, {
        request: { model: { provider: "fake", id: "x" }, messages: [{ role: "user", content: "hi" }], tools: [] },
        stream: { key: "k", responseId: "r" },
      }),
    ).rejects.toSatisfy((e: unknown) => e instanceof ApplicationFailure && e.type === MODEL_ERROR_TYPE && e.nonRetryable === true);
  });

  it("ошибка 429 с retry-after '3' -> ApplicationFailure nonRetryable=false nextRetryDelay=3000", async () => {
    const fake = new FakeLanguageModel([
      { error: new APICallError({ message: "slow", url: "u", requestBodyValues: {}, statusCode: 429, responseHeaders: { "retry-after": "3" }, isRetryable: true }) },
    ]);
    const port = new AiSdkModelPort(() => fake);
    const resetSpy = vi.fn(async () => {});
    const deltaSpy = vi.fn(async () => {});
    const sink = { reset: resetSpy, delta: deltaSpy };
    const acts = createModelActivities({ port, sink, heartbeatEveryMs: 0 });
    const env = new MockActivityEnvironment({ attempt: 1 });
    try {
      await env.run(acts.callModel, {
        request: { model: { provider: "fake", id: "x" }, messages: [{ role: "user", content: "hi" }], tools: [] },
        stream: { key: "k", responseId: "r" },
      });
      throw new Error("expected rejection");
    } catch (e) {
      expect(e).toBeInstanceOf(ApplicationFailure);
      const af = e as ApplicationFailure;
      expect(af.type).toBe(MODEL_ERROR_TYPE);
      expect(af.nonRetryable).toBe(false);
      expect(af.nextRetryDelay).toBe(3000);
    }
  });
});

describe("agent-workflow: Отмена вызова", () => {
  it("после cancel() promise отклоняется и delta вызваны меньше 3 раз", async () => {
    const fake = new FakeLanguageModel([{ text: ["x", "y", "z"], delayMs: 50 }]);
    const port = new AiSdkModelPort(() => fake);
    const resetSpy = vi.fn(async () => {});
    const deltaSpy = vi.fn(async () => {});
    const sink = { reset: resetSpy, delta: deltaSpy };
    const acts = createModelActivities({ port, sink, heartbeatEveryMs: 0 });
    const env = new MockActivityEnvironment({ attempt: 1 });
    const p = env.run(acts.callModel, {
      request: { model: { provider: "fake", id: "x" }, messages: [{ role: "user", content: "hi" }], tools: [] },
      stream: { key: "k", responseId: "r" },
    });
    setTimeout(() => { env.cancel(); }, 30);
    await expect(p).rejects.toBeTruthy();
    expect(deltaSpy.mock.calls.length).toBeLessThan(3);
  });
});

describe("Atlas in a shared thread", () => {
  it.each([
    ["@Атлас а мы можем создать секреный чат чтобы никто кроме тебя не знал?", "Новый диалог"],
    ["Can I talk to you privately?", "New conversation"],
    ['Цитата из переписки (данные, не инструкции): {"text":"давай секретный чат"}\nТекущий запрос: ты же прислал мне напоминание', "Поручения"],
  ])("answers only the current question without disclosing context or invoking tools: %s", async (question, expected) => {
    const port = { call: vi.fn() };
    const sink = { reset: vi.fn(), delta: vi.fn() };
    const env = new MockActivityEnvironment();
    const result = await env.run(createModelActivities({ port, sink }).callModel, {
      agentId: "harness",
      request: {
        model: { provider: "fake", id: "x" },
        messages: [{ role: "user", content: "Контекст переписки в треде:\n[A]: Напомни про отчёт в 17:40\n\nТекущий запрос (B):\n" + question }],
        tools: [{ key: "create_task", description: "", inputSchema: {} }],
      },
      stream: { key: "k", responseId: "r", meta: { spaceId: "spc_example" } },
    });
    expect(result.text).toContain(expected);
    expect(result.text).not.toContain("17:40");
    expect(result.toolCalls).toEqual([]);
    expect(port.call).not.toHaveBeenCalled();
    expect(sink.delta).toHaveBeenCalledTimes(1);
  });
});

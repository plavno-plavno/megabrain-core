import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import type { LlmConnectionInfo } from "@megabrain/contracts/cortex";
import { describe, expect, it, vi } from "vitest";
import { MemorySecretReader } from "../secrets/vault.js";
import { FakeLanguageModel } from "../testing/fake-model.js";
import { AiSdkModelPort } from "./ai-sdk.js";
import { createLlmResolver } from "./llm-resolver.js";
import { ModelError } from "./port.js";

const KEY = "sk-test-not-logged";
const conn = (over: Partial<LlmConnectionInfo> = {}): LlmConnectionInfo => ({
  id: "local",
  kind: "openai-compatible",
  baseUrl: "http://127.0.0.1:1/v1",
  auth: { mode: "api_key", secretRef: "megabrain/llm/local#apiKey" },
  models: [{ id: "qwen3-32b" }],
  isDefault: true,
  defaultModel: "qwen3-32b",
  status: "open",
  ...over,
});
const secrets = new MemorySecretReader({ "megabrain/llm/local#apiKey": KEY, "megabrain/llm/ds#apiKey": KEY });
const modelOf = (m: unknown) => m as { provider: string; modelId: string };
const rejectsWith = async (p: Promise<unknown>, retryable: boolean, text: RegExp) => {
  const e = await p.then(
    () => null,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(ModelError);
  expect((e as ModelError).retryable).toBe(retryable);
  expect((e as ModelError).message).toMatch(text);
};

describe("модель агента из подключений LLM в настройках cortex", () => {
  it.each([
    ["deepseek", "https://api.deepseek.com/v1", "deepseek-chat", "deepseek.chat"],
    ["openai", "https://api.openai.com/v1", "gpt-5", "openai.chat"],
    ["anthropic", "https://api.anthropic.com/v1", "claude-sonnet-5-5", "anthropic.messages"],
    ["openai-compatible", "http://127.0.0.1:1/v1", "qwen3-32b", "ds.chat"],
  ] as const)("%s: клиент нужного провайдера, ключ — по ссылке из vault", async (kind, baseUrl, model, provider) => {
    const read = vi.spyOn(secrets, "read");
    const resolve = createLlmResolver({
      connections: async () => [conn({ id: "ds", kind, baseUrl, models: [{ id: model }], auth: { mode: "api_key", secretRef: "megabrain/llm/ds#apiKey" } })],
      secrets,
    });
    const m = modelOf(await resolve({ provider: "ds", id: model }));
    expect(m).toMatchObject({ provider, modelId: model });
    expect(read).toHaveBeenCalledWith("megabrain/llm/ds#apiKey");
    read.mockRestore();
  });

  it("провайдера нет в настройках: запасная модель; без запасной — ошибка без повтора", async () => {
    const fake = new FakeLanguageModel([]);
    const withFallback = createLlmResolver({ connections: async () => [conn()], secrets, fallback: () => fake });
    expect(await withFallback({ provider: "deepseek", id: "deepseek-chat" })).toBe(fake);
    const strict = createLlmResolver({ connections: async () => [conn()], secrets });
    await rejectsWith(Promise.resolve(strict({ provider: "deepseek", id: "x" })), false, /not configured/);
  });

  it("закрытое подключение и модель не из списка — ошибка без повтора; пустой список моделей — любая модель", async () => {
    const closed = createLlmResolver({ connections: async () => [conn({ status: "closed" })], secrets, fallback: () => new FakeLanguageModel([]) });
    await rejectsWith(Promise.resolve(closed({ provider: "local", id: "qwen3-32b" })), false, /closed/);
    const r = createLlmResolver({ connections: async () => [conn()], secrets });
    await rejectsWith(Promise.resolve(r({ provider: "local", id: "llama" })), false, /not enabled/);
    const any = createLlmResolver({ connections: async () => [conn({ models: [] })], secrets });
    expect(modelOf(await any({ provider: "local", id: "llama" })).modelId).toBe("llama");
  });

  it("список подключений кэшируется на ttl; cortex недоступен — последний список, без него — запасная модель", async () => {
    let t = 0;
    let up = true;
    const fetchList = vi.fn(async () => {
      if (!up) throw new Error("ECONNREFUSED");
      return [conn()];
    });
    const fake = new FakeLanguageModel([]);
    const r = createLlmResolver({ connections: fetchList, secrets, ttlMs: 1000, now: () => t, fallback: () => fake });
    await r({ provider: "local", id: "qwen3-32b" });
    await r({ provider: "local", id: "qwen3-32b" });
    expect(fetchList).toHaveBeenCalledTimes(1);
    t = 1500;
    up = false;
    expect(modelOf(await r({ provider: "local", id: "qwen3-32b" })).provider).toBe("local.chat");
    expect(fetchList).toHaveBeenCalledTimes(2);

    const cold = createLlmResolver({ connections: fetchList, secrets, fallback: () => fake });
    expect(await cold({ provider: "local", id: "qwen3-32b" })).toBe(fake);
    const coldStrict = createLlmResolver({ connections: fetchList, secrets });
    await rejectsWith(Promise.resolve(coldStrict({ provider: "local", id: "qwen3-32b" })), true, /unavailable/);
  });

  it("вызов через порт модели: OpenAI-совместимый сервер получает ключ в Authorization и модель; ошибка подключения — ModelError", async () => {
    const seen: { url?: string; headers: IncomingHttpHeaders; body: { model?: string; stream?: boolean; stream_options?: unknown } }[] = [];
    const srv = createServer((req, res) => {
      let raw = "";
      req.on("data", (c: Buffer) => (raw += c.toString()));
      req.on("end", () => {
        seen.push({ url: req.url, headers: req.headers, body: JSON.parse(raw || "{}") });
        const chunk = (o: object) => `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 0, model: "qwen3-32b", ...o })}\n\n`;
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          chunk({ choices: [{ index: 0, delta: { role: "assistant", content: "Готово" }, finish_reason: null }] }) +
            chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } }) +
            "data: [DONE]\n\n",
        );
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const baseUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1`;
    try {
      const port = new AiSdkModelPort(createLlmResolver({ connections: async () => [conn({ baseUrl })], secrets }));
      const out = await port.call({ model: { provider: "local", id: "qwen3-32b" }, messages: [{ role: "user", content: "сверь" }], tools: [] });
      expect(out.text).toBe("Готово");
      expect(seen).toHaveLength(1);
      expect(seen[0]!.url).toBe("/v1/chat/completions");
      expect(seen[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
      expect(seen[0]!.body).toMatchObject({ model: "qwen3-32b", stream: true, stream_options: { include_usage: true } });
      expect(out.usage.totalTokens).toBe(4);

      const bad = new AiSdkModelPort(createLlmResolver({ connections: async () => [conn({ baseUrl, status: "closed" })], secrets }));
      await rejectsWith(bad.call({ model: { provider: "local", id: "qwen3-32b" }, messages: [{ role: "user", content: "x" }], tools: [] }), false, /closed/);
      expect(seen).toHaveLength(1);
    } finally {
      await new Promise((r) => srv.close(r));
    }
  });
});

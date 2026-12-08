import { createHash } from "node:crypto";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createDeepSeek } from "@ai-sdk/deepseek";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import type { LlmConnectionInfo } from "@megabrain/contracts/cortex";
import type { SecretReader } from "../secrets/vault.js";
import type { LanguageModelResolver } from "./ai-sdk.js";
import { ModelError, type ModelRequest } from "./port.js";

export interface LlmResolverOptions {
  /** Подключения из настроек системы cortex (`GET /internal/v1/llm-connections`). */
  connections: () => Promise<LlmConnectionInfo[]>;
  secrets: SecretReader;
  /**
   * Модель для провайдера, которого нет в настройках (DeepSeek из env воркера) — пока в cortex не задано
   * ни одного подключения, агенты работают как раньше.
   */
  fallback?: LanguageModelResolver;
  /** Сколько держать список подключений, мс. Изменения в консоли доходят до runtime за это время. */
  ttlMs?: number;
  now?: () => number;
}

type Client = (modelId: string) => LanguageModelV4;

/** Клиент AI SDK для вида провайдера; ключ передаётся только сюда и нигде не хранится в открытом виде. */
export function providerClient(c: Pick<LlmConnectionInfo, "id" | "kind" | "baseUrl">, apiKey: string | undefined): Client {
  switch (c.kind) {
    case "deepseek": {
      const p = createDeepSeek({ apiKey: apiKey ?? "", baseURL: c.baseUrl });
      return (id) => p(id);
    }
    case "openai": {
      const p = createOpenAI({ apiKey: apiKey ?? "", baseURL: c.baseUrl });
      return (id) => p.chat(id);
    }
    case "anthropic": {
      const p = createAnthropic({ apiKey: apiKey ?? "", baseURL: c.baseUrl });
      return (id) => p(id);
    }
    case "openai-compatible": {
      // includeUsage: без него многие совместимые серверы не присылают расход токенов в потоке, и лимит токенов агента не считается.
      const p = createOpenAICompatible({ name: c.id, baseURL: c.baseUrl, includeUsage: true, ...(apiKey ? { apiKey } : {}) });
      return (id) => p.chatModel(id);
    }
  }
}

const fingerprint = (key: string | undefined) => (key ? createHash("sha256").update(key).digest("hex").slice(0, 16) : "-");

/**
 * Выбор модели по ссылке из спеки: `model.provider` — идентификатор подключения LLM в настройках cortex,
 * `model.id` — модель в нём. Нет подключения — запасная модель (если задана), иначе ошибка без повтора;
 * закрытое подключение и модель не из списка — тоже без повтора: повтор не поможет, нужна правка в консоли.
 */
export function createLlmResolver(o: LlmResolverOptions): LanguageModelResolver {
  const ttl = o.ttlMs ?? 30_000;
  const now = o.now ?? Date.now;
  let cache: { at: number; list: LlmConnectionInfo[] } | null = null;
  let loading: Promise<LlmConnectionInfo[]> | null = null;
  const clients = new Map<string, Client>();

  const list = async () => {
    if (cache && now() - cache.at < ttl) return cache.list;
    loading ??= o
      .connections()
      .then((l) => {
        cache = { at: now(), list: l };
        return l;
      })
      .finally(() => {
        loading = null;
      });
    try {
      return await loading;
    } catch (e) {
      // Cortex недоступен: работаем по последнему известному списку, если он был.
      if (cache) return cache.list;
      throw new ModelError(`LLM connections are unavailable: ${e instanceof Error ? e.message : String(e)}`, true);
    }
  };

  return async (ref: ModelRequest["model"]) => {
    let connections: LlmConnectionInfo[];
    try {
      connections = await list();
    } catch (e) {
      if (o.fallback) return o.fallback(ref);
      throw e;
    }
    const c = connections.find((x) => x.id === ref.provider);
    if (!c) {
      if (o.fallback) return o.fallback(ref);
      throw new ModelError(`LLM connection "${ref.provider}" is not configured`, false);
    }
    if (c.status !== "open") throw new ModelError(`LLM connection "${c.id}" is closed`, false);
    if (c.models.length && !c.models.some((m) => m.id === ref.id))
      throw new ModelError(`model "${ref.id}" is not enabled in LLM connection "${c.id}"`, false);
    const key = c.auth.mode === "api_key" ? await o.secrets.read(c.auth.secretRef) : undefined;
    // Ключ меняется в консоли — меняется отпечаток, создаётся новый клиент.
    const cacheKey = `${c.id}|${c.kind}|${c.baseUrl}|${fingerprint(key)}`;
    let client = clients.get(cacheKey);
    if (!client) {
      for (const k of clients.keys()) if (k.startsWith(`${c.id}|`)) clients.delete(k);
      client = providerClient(c, key);
      clients.set(cacheKey, client);
    }
    return client(ref.id);
  };
}

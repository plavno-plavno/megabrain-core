import { DatabaseSync } from "node:sqlite";
import { isIP } from "node:net";
import { lookup } from "node:dns/promises";
import { Agent, ProxyAgent, fetch, type Dispatcher } from "undici";
import { z } from "zod";
import { ToolError, type ToolCallContext, type ToolHandler } from "../types.js";
import { checkHost, readLimited, webFetchTool, type WebFetchResult } from "./web-fetch.js";
import { isInternalAddress } from "./net-guard.js";
import { htmlToText } from "./html-text.js";

type Provider = "native" | "deepseek" | "tavily";
export type WebConfig = {
  indexPath?: string;
  provider?: Provider;
  proxyUrl?: string;
  deepseekKey?: () => Promise<string | undefined>;
  tavilyKey?: () => Promise<string | undefined>;
  dispatcher?: Dispatcher;
};
type Hit = { title: string; url: string; snippet: string };
const args = z.object({
  query: z.string().trim().min(1).max(500),
  scope: z.enum(["local", "internet"]).default("local"),
  limit: z.number().int().min(1).max(10).default(5),
});
const pageArgs = z.object({
  url: z.string().max(4096),
  offset: z.number().int().nonnegative().max(2_000_000).default(0),
  maxChars: z.number().int().min(300).max(12000).default(6000),
});
const owner = (ctx: ToolCallContext) => JSON.stringify([ctx.tenant, ctx.userId, ctx.spaceId ?? null, ctx.threadId ?? null, ctx.agentId]);
const TTL = 7 * 86400000;
const text = (s: unknown, n: number) => (typeof s === "string" ? s.trim().slice(0, n) : "");

function publicURL(value: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ToolError("invalid_input", "Invalid public URL");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.port)
    throw new ToolError("blocked_address", "Use a public HTTP(S) URL without credentials or custom ports");
  checkHost(url);
  if (!url.hostname.includes(".") && !url.hostname.includes(":")) throw new ToolError("blocked_address", "Public hosts only");
  url.hash = "";
  return url;
}

// No history, prompts or private documents are sent to a search service.
async function publicTarget(url: URL) {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) return;
  const found = await lookup(host, { all: true }).catch(() => []);
  if (!found.length || found.some((a) => isInternalAddress(a.address)))
    throw new ToolError("blocked_address", "Cannot verify public destination");
}

function result(title: unknown, url: unknown, snippet: unknown): Hit[] {
  if (typeof url !== "string" || url.length > 2048) return [];
  try {
    const link = publicURL(url);
    return [
      {
        title: htmlToText(text(title, 500)).text.slice(0, 180) || link.hostname,
        url: link.href,
        snippet: htmlToText(text(snippet, 2000)).text.slice(0, 550),
      },
    ];
  } catch {
    return [];
  }
}

function index(path: string) {
  const db = new DatabaseSync(path);
  db.exec(
    "PRAGMA busy_timeout=1500; CREATE VIRTUAL TABLE IF NOT EXISTS pages USING fts5(owner UNINDEXED, url UNINDEXED, title, body, stamp UNINDEXED, tokenize='unicode61');",
  );
  const expire = db.prepare("DELETE FROM pages WHERE stamp < ?");
  const remove = db.prepare("DELETE FROM pages WHERE owner=? AND url=?");
  const insert = db.prepare("INSERT INTO pages(owner,url,title,body,stamp) VALUES(?,?,?,?,?)");
  const trim = db.prepare("DELETE FROM pages WHERE rowid IN (SELECT rowid FROM pages ORDER BY rowid DESC LIMIT -1 OFFSET 500)");
  const search = db.prepare(
    "SELECT title,url,snippet(pages,3,'','','…',34) AS snippet FROM pages WHERE owner=? AND pages MATCH ? ORDER BY rank LIMIT ?",
  );
  return {
    store(ctx: ToolCallContext, page: WebFetchResult) {
      const scope = owner(ctx);
      expire.run(Date.now() - TTL);
      remove.run(scope, page.url);
      if (
        page.status !== 200 ||
        page.cacheable === false ||
        !page.text ||
        new URL(page.url).search ||
        !/^text\/(html|plain|markdown)\b/i.test(page.contentType)
      )
        return;
      insert.run(scope, page.url, page.title.slice(0, 220), page.text.slice(0, 80000), Date.now());
      trim.run();
    },
    find(ctx: ToolCallContext, q: string, n: number) {
      expire.run(Date.now() - TTL);
      const terms = q.match(/[\p{L}\p{N}]+/gu)?.slice(0, 12);
      if (!terms?.length) return [];
      const match = terms.map((s) => '"' + s + '"*').join(" AND ");
      return search.all(owner(ctx), match, n).map((r) => ({ title: r.title, url: r.url, snippet: text(r.snippet, 600) }));
    },
    close: () => db.close(),
  };
}

export function createWebTools(cfg: WebConfig = {}, native?: ToolHandler) {
  const provider = cfg.provider ?? "native";
  if (!["native", "deepseek", "tavily"].includes(provider)) throw Error("Unknown web provider");
  const local = index(cfg.indexPath ?? ":memory:");
  const dispatcher = cfg.dispatcher ?? (cfg.proxyUrl ? new ProxyAgent(cfg.proxyUrl) : new Agent());
  const direct = native ?? webFetchTool({ proxyUrl: cfg.proxyUrl, maxBytes: 2_000_000, timeoutMs: 15000 });
  const rss = webFetchTool({ proxyUrl: cfg.proxyUrl, dispatcher: cfg.dispatcher, maxBytes: 200000, timeoutMs: 12000, maxRedirects: 0 });
  async function call(op: "search" | "fetch", payload: object, ctx: ToolCallContext) {
    const ds = provider === "deepseek";
    const key = await (ds ? cfg.deepseekKey : cfg.tavilyKey)?.();
    if (!key) throw new ToolError("provider_unavailable", provider + " is not configured");
    const target = ds ? "https://api.deepseek.com/v1/tools/" + op : "https://api.tavily.com/" + (op === "fetch" ? "extract" : "search");
    try {
      const res = await fetch(target, {
        method: "POST",
        redirect: "error",
        dispatcher,
        headers: { "content-type": "application/json", authorization: "Bearer " + key },
        body: JSON.stringify(payload),
        signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(16000)]),
      });
      if (!res.ok) {
        await res.body?.cancel();
        throw new ToolError("provider_error", provider + " " + op + " HTTP " + res.status);
      }
      const body = await readLimited(res, 4 * 1024 * 1024);
      if (body.truncated) throw new ToolError("too_large", "Web provider response exceeds 4 MiB");
      return z
        .object({
          results: z
            .array(
              z.object({
                title: z.string().nullish(),
                url: z.string(),
                content: z.string().nullish(),
                summary: z.string().nullish(),
                raw_content: z.string().nullish(),
              }),
            )
            .optional(),
          title: z.string().optional(),
          content: z.string().optional(),
        })
        .parse(JSON.parse(body.text));
    } catch (e) {
      if (e instanceof ToolError) throw e;
      throw new ToolError("provider_error", provider + " " + op + " failed");
    }
  }
  async function online(query: string, limit: number, ctx: ToolCallContext) {
    if (provider === "native") {
      const url = new URL("https://www.bing.com/search");
      url.search = new URLSearchParams({ format: "rss", q: query, mkt: /[а-яё]/i.test(query) ? "ru-RU" : "en-US", adlt: "strict" }).toString();
      const page = (await rss.execute("web.fetch@1", { url: url.href }, ctx)) as WebFetchResult;
      if (page.status !== 200 || !/<rss\b/i.test(page.text)) throw new ToolError("provider_error", "Web RSS unavailable");
      const items = page.text.match(/<item>[\s\S]*?<\/item>/gi) ?? [];
      return items
        .flatMap((item) =>
          result(
            /<title>([\s\S]*?)<\/title>/i.exec(item)?.[1],
            /<link>([^<]+)<\/link>/i.exec(item)?.[1]?.replace(/&amp;/g, "&"),
            /<description>([\s\S]*?)<\/description>/i.exec(item)?.[1],
          ),
        )
        .slice(0, limit);
    }
    const data = await call(
      "search",
      provider === "deepseek"
        ? { query, count: limit, need_content: false }
        : { query, max_results: limit, search_depth: "basic", include_answer: false, include_raw_content: false },
      ctx,
    );
    if (!data.results) throw new ToolError("provider_error", "Missing search results");
    return data.results.flatMap((item) => result(item.title, item.url, provider === "deepseek" ? item.summary : item.content)).slice(0, limit);
  }
  const search: ToolHandler = {
    name: "web.search",
    async execute(_key, input, ctx) {
      const parsed = args.safeParse(input);
      if (!parsed.success) throw new ToolError("invalid_input", "Expected query, optional limit and scope local or internet");
      const { scope, query, limit } = parsed.data;
      if (scope === "local") return { scope, provider: "local", results: local.find(ctx, query, limit), untrusted: true };
      if (!cfg.provider) throw new ToolError("provider_unavailable", "Internet search is disabled");
      return { scope, provider, results: await online(query, limit, ctx), untrusted: true };
    },
  };
  const page: ToolHandler = {
    name: "web.fetch",
    async execute(key, input, ctx) {
      const parsed = pageArgs.safeParse(input);
      if (!parsed.success) throw new ToolError("invalid_input", "Expected a public URL, optional offset and maxChars");
      const { url, offset, maxChars } = parsed.data;
      const target = publicURL(url);
      let data: WebFetchResult;
      if (provider === "native") {
        data = (await direct.execute(key, { url: target.href }, ctx)) as WebFetchResult;
      } else {
        await publicTarget(target);
        const ds = provider === "deepseek";
        const reply = await call("fetch", ds ? { url: target.href } : { urls: [target.href], extract_depth: "basic", format: "markdown" }, ctx);
        const content = ds ? reply.content : reply.results?.[0]?.raw_content;
        if (!content) throw new ToolError("fetch_failed", "No usable page text");
        data = {
          url: target.href,
          status: 200,
          contentType: "text/markdown",
          title: reply.title ?? reply.results?.[0]?.title ?? target.hostname,
          text: content,
          truncated: false,
        };
      }
      if (!target.search) local.store(ctx, data);
      const end = offset + maxChars;
      return {
        provider,
        url: data.url,
        title: data.title.slice(0, 300),
        status: data.status,
        contentType: data.contentType,
        text: data.text.slice(offset, end),
        offset,
        truncated: data.truncated || end < data.text.length,
        ...(end < data.text.length ? { next: end } : {}),
        untrusted: true,
      };
    },
  };
  return {
    page,
    search,
    async close() {
      local.close();
      if (!cfg.dispatcher) await dispatcher.close();
    },
  };
}

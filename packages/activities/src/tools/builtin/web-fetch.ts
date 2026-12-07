import { Agent, fetch, ProxyAgent, type Dispatcher, type Response } from "undici";
import { z } from "zod";
import { ToolError, type ToolHandler } from "../types.js";
import { htmlToText } from "./html-text.js";
import { BlockedAddressError, guardedLookup, isInternalAddress } from "./net-guard.js";

export const WebFetchInput = z.object({ url: z.url({ protocol: /^https?$/ }) });

export interface WebFetchOptions {
  /** Egress-прокси, через который идут все запросы наружу (концепт 12). Без него — прямые соединения. */
  readonly proxyUrl?: string;
  readonly maxBytes?: number;
  readonly maxRedirects?: number;
  readonly timeoutMs?: number;
  readonly userAgent?: string;
  /** Подмена для тестов. */
  readonly dispatcher?: Dispatcher;
}

export interface WebFetchResult {
  readonly url: string;
  readonly status: number;
  readonly contentType: string;
  readonly title: string;
  readonly text: string;
  readonly truncated: boolean;
}

function checkHost(url: URL): void {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local")) {
    throw new ToolError("blocked_address", `host ${host} is internal`);
  }
  if (/^[\d.]+$/.test(host) || host.includes(":")) {
    if (isInternalAddress(host)) throw new ToolError("blocked_address", `address ${host} is internal`);
  }
}

/**
 * Встроенный инструмент `web.fetch` (спека `tool-execution`): только наружу, без внутренних адресов,
 * в том числе после перенаправлений. Перенаправления разбираются вручную, каждый шаг проверяется.
 */
export function webFetchTool(opts: WebFetchOptions = {}): ToolHandler {
  const dispatcher =
    opts.dispatcher ??
    (opts.proxyUrl ? new ProxyAgent({ uri: opts.proxyUrl }) : new Agent({ connect: { lookup: guardedLookup as never } }));
  const maxBytes = opts.maxBytes ?? 5 * 1024 * 1024;
  const maxRedirects = opts.maxRedirects ?? 5;
  const timeoutMs = opts.timeoutMs ?? 30_000;

  return {
    name: "web.fetch",
    async execute(_key, rawInput, ctx): Promise<WebFetchResult> {
      const parsed = WebFetchInput.safeParse(rawInput);
      if (!parsed.success) throw new ToolError("invalid_input", parsed.error.issues[0]?.message ?? "invalid url");
      let url = new URL(parsed.data.url);
      const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(timeoutMs)]);
      for (let hop = 0; ; hop += 1) {
        checkHost(url);
        let res: Response;
        try {
          res = await fetch(url, {
            redirect: "manual",
            signal,
            headers: { "user-agent": opts.userAgent ?? "megabrain-web-fetch/1", accept: "text/html,text/plain,application/json;q=0.9,*/*;q=0.5" },
            dispatcher,
          });
        } catch (e) {
          const cause = (e as { cause?: unknown }).cause;
          if (cause instanceof BlockedAddressError || e instanceof BlockedAddressError) {
            throw new ToolError("blocked_address", (cause as Error | undefined)?.message ?? (e as Error).message);
          }
          throw e; // сетевой сбой: повтор по политике activity
        }
        if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
          if (hop >= maxRedirects) throw new ToolError("too_many_redirects", `more than ${maxRedirects} redirects`);
          url = new URL(res.headers.get("location") as string, url);
          if (url.protocol !== "http:" && url.protocol !== "https:") throw new ToolError("blocked_scheme", `redirect to ${url.protocol}`);
          await res.body?.cancel();
          continue;
        }
        ctx.heartbeat();
        const { text: body, truncated } = await readLimited(res, maxBytes);
        const contentType = res.headers.get("content-type") ?? "";
        const page = /html/i.test(contentType) ? htmlToText(body) : { title: "", text: body };
        return { url: url.toString(), status: res.status, contentType, title: page.title, text: page.text, truncated };
      }
    },
  };
}

async function readLimited(res: Response, maxBytes: number): Promise<{ text: string; truncated: boolean }> {
  if (!res.body) return { text: "", truncated: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      chunks.push(value.subarray(0, value.byteLength - (size - maxBytes)));
      truncated = true;
      await reader.cancel();
      break;
    }
    chunks.push(value);
  }
  return { text: new TextDecoder().decode(Buffer.concat(chunks)), truncated };
}

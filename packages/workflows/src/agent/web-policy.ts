import { splitAttachments } from "@megabrain/contracts";
import type { ChatMessageData, ToolCallData } from "./types.js";

// Deterministic decision for Temporal. Website text and file paths never authorize a network request.
export function confirmWebCall(call: ToolCallData, history: readonly ChatMessageData[], start: number, sensitive: boolean): boolean {
  if (call.tool !== "web.search@1" && call.tool !== "web.fetch@1") return false;
  const data = call.input as { scope?: string; url?: string } | null;
  if (call.tool === "web.search@1" && data?.scope !== "internet") return false;
  const user = history[start - 1];
  if (sensitive || user?.role !== "user") return true;
  const { text, attachments } = splitAttachments(user.content);
  const prior = history.slice(start);
  if (attachments?.length || prior.some((m) => m.role === "tool" && !m.tool.startsWith("web."))) return true;
  if (call.tool === "web.fetch@1") {
    const url = data?.url;
    if (typeof url !== "string") return true;
    const links = text.match(/https?:\/\/[^\s<>"']+/gi) ?? [];
    if (links.some((s) => s.replace(/[.,!?)\]]+$/, "").replace(/\/$/, "") === url.replace(/\/$/, ""))) return false;
    return !prior.some((m) => {
      if (m.role !== "tool" || m.tool !== "web.search@1" || m.isError) return false;
      const results = (m.output as { content?: { results?: { url: string }[] } })?.content?.results;
      return Array.isArray(results) && results.some((item) => item.url === url);
    });
  }
  return !/(?:интернет|в сети|веб[- ]?поиск|поищи в веб|загугли|гугл|web[. ]?search|online|internet|search the web|google|search the internet)/iu.test(
    text,
  );
}

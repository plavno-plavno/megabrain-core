import { ContextSearchHit, type ContextSearchResponse } from "@megabrain/contracts";

export function externalChatEnabled() {
  return !!process.env.MB_CONNECTORS_INDEX_TOKEN && !!process.env.MB_CONNECTORS_PORT;
}
/** Private sidecar transport. The public Gateway route cannot forward index operations. */
export async function externalChatCall(payload: object): Promise<unknown> {
  const port = Number(process.env.MB_CONNECTORS_PORT);
  const token = process.env.MB_CONNECTORS_INDEX_TOKEN;
  if (!Number.isInteger(port) || !port || !token || token.length < 32) throw new Error("connector_unavailable");
  const r = await fetch("http://127.0.0.1:" + port + "/internal/chat-index", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify(payload),
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) throw new Error("connector_unavailable");
  return r.json();
}
export async function mergeExternalChat(
  base: ContextSearchResponse,
  payload: object,
  limit: number,
): Promise<ContextSearchResponse> {
  try {
    const extra = ContextSearchHit.array().parse(await externalChatCall(payload));
    if (!extra.length) return base;
    const hits = [...base.hits, ...extra]
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((h, i) => ({ ...h, citationId: "S" + (i + 1) }));
    return { ...base, hits, containsSharedContext: true };
  } catch {
    return { ...base, degraded: true, degradedReason: "external_chat_unavailable" };
  }
}

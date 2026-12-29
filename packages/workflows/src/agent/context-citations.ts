/**
 * Cache-safe ambient context formatting & deterministic citation extraction (`space-context-stage-1`, Task 4.3).
 *
 * Pure deterministic helpers safe for Temporal workflow replay.
 */
import type { CitationRef, ContextAnchor, ContextSearchHit } from "@megabrain/contracts";
import type { ChatMessageData } from "./types.js";

function formatAnchorTag(anchor: ContextAnchor): string {
  switch (anchor.kind) {
    case "pdf":
      return `Стр. ${anchor.page}`;
    case "doc":
      return anchor.heading ? `Раздел: ${anchor.heading}` : "";
    case "code":
      return anchor.lineEnd && anchor.lineEnd !== anchor.lineStart
        ? `Строки ${anchor.lineStart}–${anchor.lineEnd}`
        : `Строка ${anchor.lineStart}`;
    case "message":
      return anchor.threadId
        ? anchor.seq
          ? `Тред ${anchor.threadId} · #${anchor.seq}`
          : `Тред ${anchor.threadId}`
        : "Сообщение";
    case "table":
      return anchor.rowStart !== undefined
        ? anchor.rowEnd !== undefined && anchor.rowEnd !== anchor.rowStart
          ? `Лист ${anchor.sheet}, стр. ${anchor.rowStart}–${anchor.rowEnd}`
          : `Лист ${anchor.sheet}, стр. ${anchor.rowStart}`
        : `Лист ${anchor.sheet}`;
    case "db":
      return `БД ${anchor.connectionId}.${anchor.table}`;
    case "image":
      return anchor.page
        ? `Скан стр. ${anchor.page}`
        : anchor.bbox
          ? "Область на изображении"
          : "Изображение";
    case "audio":
      return `Аудио ${Math.floor(anchor.startMs / 1000)}с`;
  }
}

/**
 * Formats ambient retrieved hits into a transient untrusted XML block for the current user turn.
 * Never persisted into workflow history and never alters `systemPrompt`.
 */
export function formatAmbientSnippetsBlock(hits: readonly ContextSearchHit[]): string {
  if (hits.length === 0) return "";
  const lines: string[] = ['<context_snippets untrusted="true">'];
  for (const h of hits) {
    const metaParts = [h.filePath ?? h.sourceId];
    if (h.sectionPath) metaParts.push(h.sectionPath);
    const aTag = formatAnchorTag(h.anchor);
    if (aTag && aTag !== h.sectionPath) metaParts.push(aTag);
    if (h.level === "company" || h.scope.startsWith("company:")) {
      metaParts.push("Компания");
    } else if (h.level === "department" || h.scope.startsWith("dept:")) {
      metaParts.push(h.departmentName ? `Департамент: ${h.departmentName}` : "Департамент");
    }
    const statusTags: string[] = [];
    if (h.expired) {
      statusTags.push("[Устарело]");
    } else if (h.verified) {
      statusTags.push("[Verified]");
    }
    const tagPrefix = statusTags.length ? `${statusTags.join(" ")} ` : "";
    const safeSnippet = h.snippet.replace(/<\/context_snippets>/gi, "");
    lines.push(`[${h.citationId}] ${tagPrefix}(${metaParts.join(" | ")})\n${safeSnippet}`);
  }
  lines.push("</context_snippets>");
  return lines.join("\n\n");
}

/**
 * Returns a transient copy of `messages` with `ambientBlock` appended ONLY to the latest user turn,
 * leaving persisted `messages` completely untouched (prompt-cache friendly, bounded workflow history).
 */
export function withTransientContext(messages: readonly ChatMessageData[], ambientBlock: string | undefined): readonly ChatMessageData[] {
  if (!ambientBlock) return messages;
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === "user") {
      lastUserIdx = i;
      break;
    }
  }
  if (lastUserIdx < 0) return messages;
  const target = messages[lastUserIdx]!;
  if (target.role !== "user") return messages;
  const copy = [...messages];
  copy[lastUserIdx] = {
    role: "user",
    content: `${target.content}\n\n${ambientBlock}`,
  };
  return copy;
}

/**
 * Merges new hits (e.g. from `context.search@1`) into the turn's candidate pool, preserving existing IDs
 * and assigning fresh sequential `S{n}` IDs when collisions occur across different sources/chunks.
 */
export function mergeContextHits(
  existing: readonly ContextSearchHit[],
  incoming: readonly ContextSearchHit[],
): ContextSearchHit[] {
  const out = [...existing];
  const usedIds = new Set(out.map((h) => h.citationId.toUpperCase()));
  let nextNum = out.length + 1;
  for (const hit of incoming) {
    const dup = out.find(
      (h) =>
        h.sourceId === hit.sourceId &&
        h.scope === hit.scope &&
        JSON.stringify(h.anchor) === JSON.stringify(hit.anchor),
    );
    if (dup) continue;
    let cid = hit.citationId.toUpperCase();
    if (usedIds.has(cid)) {
      while (usedIds.has(`S${nextNum}`)) nextNum += 1;
      cid = `S${nextNum}`;
      nextNum += 1;
    }
    usedIds.add(cid);
    out.push(cid === hit.citationId ? hit : { ...hit, citationId: cid });
  }
  return out;
}

/**
 * Extracts `[S1]`, `[S2]` (and multi-citation `[S1, S2]`) markers from model output, renumbers them
 * sequentially `[1]`, `[2]`, … in order of first appearance, and builds structured `CitationRef[]`.
 */
export function buildCitationsFromAnswer(
  text: string,
  candidates: readonly ContextSearchHit[],
): { readonly text: string; readonly citations: CitationRef[] } {
  if (!text || candidates.length === 0) {
    return { text, citations: [] };
  }
  const byId = new Map<string, ContextSearchHit>();
  for (const c of candidates) {
    byId.set(c.citationId.toUpperCase(), c);
  }

  const assigned = new Map<string, number>();
  const citations: CitationRef[] = [];

  const getIndex = (idUpper: string): number | undefined => {
    const hit = byId.get(idUpper);
    if (!hit) return undefined;
    const prev = assigned.get(idUpper);
    if (prev !== undefined) return prev;
    const idx = citations.length + 1;
    assigned.set(idUpper, idx);
    citations.push({
      index: idx,
      citationId: hit.citationId,
      sourceId: hit.filePath ?? hit.sourceId,
      scope: hit.scope,
      ...(hit.spaceId ? { spaceId: hit.spaceId } : {}),
      ...(hit.filePath ? { filePath: hit.filePath } : {}),
      ...(hit.sectionPath ? { sectionPath: hit.sectionPath } : {}),
      title: hit.title || hit.sourceId,
      anchor: hit.anchor,
      // Telegram content can be revoked. Resolve it on click under the current grant.
      snippet: hit.sourceKind === "external_chat" ? hit.sectionPath.slice(0, 400) : hit.snippet.slice(0, 400),
      ...(hit.verified !== undefined ? { verified: hit.verified } : {}),
      ...(hit.level ? { level: hit.level } : {}),
      ...(hit.sensitivity ? { sensitivity: hit.sensitivity } : {}),
      ...(hit.expiresAt ? { expiresAt: hit.expiresAt } : {}),
      ...(hit.expired !== undefined ? { expired: hit.expired } : {}),
      ...(hit.departmentName ? { departmentName: hit.departmentName } : {}),
      ...(hit.versionId ? { versionId: hit.versionId } : {}),
      ...(hit.contextId ? { contextId: hit.contextId } : {}),
    });
    return idx;
  };

  // Match `[S1]` or `[S1, S2]` (case-insensitive)
  const rewritten = text.replace(/\[(S\d+(?:\s*,\s*S\d+)*)\]/gi, (full, inner: string) => {
    const parts = inner.split(",").map((s) => s.trim().toUpperCase());
    const mapped: number[] = [];
    for (const p of parts) {
      const idx = getIndex(p);
      if (idx === undefined) return full;
      mapped.push(idx);
    }
    return mapped.map((n) => `[${n}]`).join("");
  });

  return { text: rewritten, citations };
}

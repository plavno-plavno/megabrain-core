import { createHash } from "node:crypto";
import {
  splitAttachments,
  type SearchAuthor,
  type SearchEntityKind,
  type SearchFileSection,
  type SearchHighlightSpan,
  type SearchHit,
  type SearchTotalByCategory,
} from "@megabrain/contracts";

export const INDEXED_ENTITY_TYPES = ["conversation", "personal_message", "thread", "thread_message", "file"] as const;
export type IndexedEntityType = (typeof INDEXED_ENTITY_TYPES)[number];

export interface SearchDocumentInput {
  readonly tenant: string;
  /** `"personal:${userId}"` or `"shared:${spaceId}"`. */
  readonly scope: string;
  readonly entityType: IndexedEntityType;
  readonly entityId: string;
  readonly spaceId?: string | null;
  readonly conversationId?: string | null;
  readonly threadId?: string | null;
  readonly messageId?: string | null;
  readonly messageSeq?: number | null;
  readonly filePath?: string | null;
  readonly mediaType?: string | null;
  readonly reportPath?: string | null;
  readonly title: string;
  readonly body: string;
  readonly authorKind?: "user" | "agent" | null;
  readonly authorId?: string | null;
  readonly authorName?: string | null;
  readonly updatedAt?: string | Date;
}

export interface SearchDocumentRow {
  readonly tenant: string;
  readonly scope: string;
  readonly entityType: IndexedEntityType;
  readonly entityId: string;
  readonly spaceId: string | null;
  readonly conversationId: string | null;
  readonly threadId: string | null;
  readonly messageId: string | null;
  readonly messageSeq: number | null;
  readonly filePath: string | null;
  readonly mediaType: string | null;
  readonly reportPath: string | null;
  readonly title: string;
  readonly body: string;
  readonly authorKind: "user" | "agent" | null;
  readonly authorId: string | null;
  readonly authorName: string | null;
  readonly updatedAt: string;
}

export interface SearchStoreQuery {
  readonly tenant: string;
  readonly allowedScopes: readonly string[];
  readonly query: string;
  readonly types?: readonly IndexedEntityType[];
  readonly limit: number;
  readonly offset: number;
}

export interface SearchStoreResult {
  readonly hits: SearchHit[];
  readonly totalByCategory: SearchTotalByCategory;
  readonly filteredTotal: number;
  readonly hasMore: boolean;
}

/**
 * Abstract search backend (`workspace-search` design, decision 2).
 * Allows plugging Postgres FTS+trigram today and hybrid/vector or external engines later without changing gateway/client protocol.
 */
export interface WorkspaceSearchStore {
  upsert(doc: SearchDocumentInput): Promise<void>;
  upsertMany(docs: readonly SearchDocumentInput[]): Promise<void>;
  deleteDocument(tenant: string, scope: string, entityType: IndexedEntityType, entityId: string): Promise<void>;
  deleteThread(tenant: string, spaceId: string, threadId: string): Promise<void>;
  deleteScope(tenant: string, scope: string): Promise<void>;
  search(query: SearchStoreQuery): Promise<SearchStoreResult>;
  close?(): Promise<void>;
}

/** Maximum target length of plain-text snippets returned in `SearchHit.snippet`. */
export const DEFAULT_SNIPPET_LENGTH = 160;

/** Normalizes user query: strips ASCII control chars, collapses whitespace, trims, caps at 200 chars. */
export function normalizeSearchQuery(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const c = raw.charCodeAt(i);
    out += c <= 0x1f || c === 0x7f ? " " : raw[i]!;
  }
  return out.replace(/\s+/g, " ").trim().slice(0, 200);
}

/** Strips raw HTML blocks/tags and collapses whitespace so returned titles and snippets never contain raw HTML tags. */
export function sanitizeSearchText(raw: string): string {
  if (!raw) return "";
  let text = raw
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|template|svg|iframe|head)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<\/?[a-zA-Z][a-zA-Z0-9:-]*(?:\s[^<>]*)?\/?>/g, " ");
  // Remove any leftover ASCII control characters.
  let cleaned = "";
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    cleaned += code <= 0x1f || code === 0x7f ? " " : text[i]!;
  }
  text = cleaned.replace(/[\s\u00a0]+/g, " ").trim();
  return text;
}

/** Formats message body + attachment file names without `<attachments>` markup or model instructions. */
export function formatMessageBodyForSearch(text: string, attachments?: readonly string[]): string {
  const base = text.trim();
  if (!attachments?.length) return base;
  const names = attachments
    .map((p) => {
      const idx = p.lastIndexOf("/");
      return (idx >= 0 ? p.slice(idx + 1) : p).trim();
    })
    .filter(Boolean);
  if (!names.length) return base;
  return base ? `${base}\n${names.join(" ")}` : names.join(" ");
}

/** Strips `<attachments>...</attachments>` from a raw harness user message while keeping attachment file names searchable. */
export function stripAttachmentsForSearch(rawContent: string): string {
  const { text, attachments } = splitAttachments(rawContent);
  return formatMessageBodyForSearch(text, attachments);
}

/** Extracts normalized search tokens from a query (preserving code-like tokens such as `INV-2026-042`). */
export function extractSearchTokens(query: string): string[] {
  const norm = normalizeSearchQuery(query);
  if (!norm) return [];
  const seen = new Set<string>();
  const tokens: string[] = [];
  const add = (t: string): void => {
    const low = t.toLowerCase();
    if (!low || seen.has(low)) return;
    seen.add(low);
    tokens.push(low);
  };
  // Preserve compound code/identifier tokens first (e.g. INV-2026-042, foo_bar.ts).
  for (const m of norm.matchAll(/[\p{L}\p{N}]+(?:[-_./][\p{L}\p{N}]+)+/gu)) {
    add(m[0]);
  }
  for (const m of norm.matchAll(/[\p{L}\p{N}]+/gu)) {
    if (m[0].length >= 2 || norm.length <= 2) add(m[0]);
  }
  if (!tokens.length) add(norm);
  // Longest tokens first so compound spans win before shorter fragments.
  return tokens.sort((a, b) => b.length - a.length);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function trigrams(s: string): Set<string> {
  const padded = `  ${s.toLowerCase()} `;
  const set = new Set<string>();
  for (let i = 0; i <= padded.length - 3; i += 1) {
    set.add(padded.slice(i, i + 3));
  }
  return set;
}

/** Computes pg_trgm-style trigram similarity in [0, 1]. */
export function trigramSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  const ta = trigrams(a);
  const tb = trigrams(b);
  if (!ta.size || !tb.size) return 0;
  let inter = 0;
  for (const g of ta) {
    if (tb.has(g)) inter += 1;
  }
  const union = ta.size + tb.size - inter;
  return union > 0 ? inter / union : 0;
}

/** Computes pg_trgm-style word similarity of query `q` against `text` in [0, 1]. */
export function wordTrigramSimilarity(query: string, text: string): number {
  const q = query.trim().toLowerCase();
  if (!q || !text) return 0;
  const lowText = text.toLowerCase();
  if (lowText.includes(q)) return 1;
  let best = trigramSimilarity(q, lowText);
  for (const m of lowText.matchAll(/[\p{L}\p{N}]+(?:[-_./][\p{L}\p{N}]+)*/gu)) {
    const word = m[0];
    if (Math.abs(word.length - q.length) > Math.max(4, q.length)) continue;
    const sim = trigramSimilarity(q, word);
    if (sim > best) best = sim;
    if (best >= 0.99) break;
  }
  return best;
}

/** Normalizes, clamps, sorts and merges overlapping or adjacent highlight spans within `[0, maxLen]`. */
export function mergeHighlightSpans(spans: readonly SearchHighlightSpan[], maxLen: number, maxSpans = 100): SearchHighlightSpan[] {
  if (!spans.length || maxLen <= 0) return [];
  const valid = spans
    .map((s) => ({
      start: Math.max(0, Math.min(maxLen, Math.trunc(s.start))),
      end: Math.max(0, Math.min(maxLen, Math.trunc(s.end))),
    }))
    .filter((s) => s.end > s.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  if (!valid.length) return [];
  const merged: SearchHighlightSpan[] = [valid[0]!];
  for (let i = 1; i < valid.length; i += 1) {
    const cur = valid[i]!;
    const prev = merged[merged.length - 1]!;
    if (cur.start <= prev.end) {
      merged[merged.length - 1] = { start: prev.start, end: Math.max(prev.end, cur.end) };
    } else {
      merged.push(cur);
      if (merged.length >= maxSpans) break;
    }
  }
  return merged;
}

function stemPrefix(token: string): string | null {
  if (token.length < 4) return null;
  if (token.length >= 7) return token.slice(0, token.length - 2);
  if (token.length >= 5) return token.slice(0, token.length - 1);
  return token.slice(0, 3);
}

/** Finds non-overlapping UTF-16 highlight spans for `query` inside plain-text `text`. */
export function findHighlightSpans(text: string, query: string): SearchHighlightSpan[] {
  if (!text) return [];
  const norm = normalizeSearchQuery(query);
  if (!norm) return [];
  const spans: SearchHighlightSpan[] = [];

  // 1. Exact phrase match (case-insensitive).
  if (norm.length >= 2) {
    const phraseRe = new RegExp(escapeRegExp(norm), "giu");
    for (const m of text.matchAll(phraseRe)) {
      if (m.index !== undefined && m[0].length > 0) {
        spans.push({ start: m.index, end: m.index + m[0].length });
      }
      if (spans.length >= 100) break;
    }
  }

  // 2. Per-token matches, with morphological stem and fuzzy trigram fallback when a token has no literal hit.
  const tokens = extractSearchTokens(norm);
  for (const tok of tokens) {
    const tokRe = new RegExp(escapeRegExp(tok), "giu");
    let matched = false;
    for (const m of text.matchAll(tokRe)) {
      if (m.index !== undefined && m[0].length > 0) {
        spans.push({ start: m.index, end: m.index + m[0].length });
        matched = true;
      }
      if (spans.length >= 200) break;
    }
    if (!matched) {
      const stem = stemPrefix(tok);
      if (stem) {
        const stemRe = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(stem)}[\\p{L}\\p{N}]*`, "giu");
        for (const m of text.matchAll(stemRe)) {
          if (m.index !== undefined && m[0].length > 0) {
            spans.push({ start: m.index, end: m.index + m[0].length });
            matched = true;
          }
          if (spans.length >= 200) break;
        }
      }
    }
    if (!matched && tok.length >= 4) {
      let best: { start: number; end: number; sim: number } | undefined;
      for (const m of text.matchAll(/[\p{L}\p{N}]+(?:[-_./][\p{L}\p{N}]+)*/gu)) {
        if (m.index === undefined) continue;
        const sim = trigramSimilarity(tok, m[0]);
        if (sim >= 0.35 && (!best || sim > best.sim)) {
          best = { start: m.index, end: m.index + m[0].length, sim };
        }
      }
      if (best) spans.push({ start: best.start, end: best.end });
    }
  }

  return mergeHighlightSpans(spans, text.length, 100);
}

/**
 * Extracts a plain-text snippet (~160 chars) centered around the best match in `rawBody`,
 * guaranteed to contain zero raw HTML tags and exact UTF-16 `snippetHighlights` within `[0, snippet.length]`.
 */
export function buildSearchSnippet(
  rawBody: string,
  query: string,
  maxLen = DEFAULT_SNIPPET_LENGTH,
): { readonly snippet: string; readonly snippetHighlights: SearchHighlightSpan[] } {
  const clean = sanitizeSearchText(rawBody);
  if (!clean) return { snippet: "", snippetHighlights: [] };
  if (clean.length <= maxLen) {
    return { snippet: clean, snippetHighlights: findHighlightSpans(clean, query) };
  }

  // Scan up to 64 KiB of body to locate the best window without wasting time on huge documents.
  const scanSlice = clean.length > 65_536 ? clean.slice(0, 65_536) : clean;
  const allSpans = findHighlightSpans(scanSlice, query);
  let anchorStart = 0;
  let anchorEnd = 0;

  if (allSpans.length > 0) {
    // Choose the span whose window covers the highest number of matches.
    let bestCount = -1;
    let bestSpan = allSpans[0]!;
    for (let i = 0; i < allSpans.length; i += 1) {
      const s = allSpans[i]!;
      const winEnd = s.start + maxLen;
      let count = 0;
      for (let j = i; j < allSpans.length && allSpans[j]!.start < winEnd; j += 1) {
        count += 1;
      }
      if (count > bestCount) {
        bestCount = count;
        bestSpan = s;
      }
    }
    anchorStart = bestSpan.start;
    anchorEnd = bestSpan.end;
  }

  let winStart = anchorStart > 0 ? Math.max(0, anchorStart - Math.floor(maxLen * 0.3)) : 0;
  let winEnd = Math.min(clean.length, winStart + maxLen);
  if (anchorEnd > winEnd) {
    winEnd = Math.min(clean.length, anchorEnd + 20);
    winStart = Math.max(0, winEnd - maxLen);
  }

  // Snap window start forward to a word boundary without cutting the anchor match.
  if (winStart > 0) {
    const nextSpace = clean.indexOf(" ", winStart);
    if (nextSpace > winStart && nextSpace + 1 <= anchorStart && nextSpace - winStart <= 24) {
      winStart = nextSpace + 1;
    }
  }
  // Snap window end backward to a word boundary without cutting the anchor match.
  if (winEnd < clean.length) {
    const prevSpace = clean.lastIndexOf(" ", winEnd);
    if (prevSpace > winStart && prevSpace >= anchorEnd && winEnd - prevSpace <= 24) {
      winEnd = prevSpace;
    }
  }

  const prefix = winStart > 0 ? "…" : "";
  const suffix = winEnd < clean.length ? "…" : "";
  const rawWindow = clean.slice(winStart, winEnd);
  const leadingTrim = rawWindow.length - rawWindow.trimStart().length;
  const trimmedWindow = rawWindow.trim();
  const effectiveStart = winStart + leadingTrim;
  const effectiveEnd = effectiveStart + trimmedWindow.length;
  const snippet = `${prefix}${trimmedWindow}${suffix}`;
  const prefixOffset = prefix.length;

  // Project precomputed `allSpans` onto `[effectiveStart, effectiveEnd)` instead of re-scanning with regex.
  const projected: SearchHighlightSpan[] = [];
  for (const s of allSpans) {
    if (s.end <= effectiveStart) continue;
    if (s.start >= effectiveEnd) break;
    const start = Math.max(s.start, effectiveStart) - effectiveStart + prefixOffset;
    const end = Math.min(s.end, effectiveEnd) - effectiveStart + prefixOffset;
    if (end > start) projected.push({ start, end });
  }
  return { snippet, snippetHighlights: mergeHighlightSpans(projected, snippet.length, 100) };
}

export function inferFileSection(filePath: string | null | undefined): SearchFileSection | undefined {
  if (!filePath) return undefined;
  if (filePath.startsWith("inbox/")) return "inbox/";
  if (filePath.startsWith("docs/")) return "docs/";
  if (filePath.startsWith("artifacts/")) return "artifacts/";
  return undefined;
}

function compactHitId(kind: string, scope: string, entityId: string): string {
  const raw = `${kind}:${scope}:${entityId}`;
  if (raw.length <= 290) return raw;
  const hash = createHash("sha256").update(raw).digest("hex").slice(0, 32);
  return `${kind}:${scope.slice(0, 80)}:${hash}`;
}

function clampString(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

/** Converts a stored search row + score into a canonical protocol `SearchHit` with safe plain-text title/snippet and highlights. */
export function buildSearchHit(row: SearchDocumentRow, query: string, score: number): SearchHit {
  const cleanTitle = clampString(sanitizeSearchText(row.title), 500);
  const titleHighlights = findHighlightSpans(cleanTitle, query);
  const { snippet, snippetHighlights } = buildSearchSnippet(row.body, query, DEFAULT_SNIPPET_LENGTH);
  const isSpace = row.scope.startsWith("shared:");
  const spaceId = isSpace ? (row.spaceId ?? row.scope.slice("shared:".length)) : undefined;
  const author: SearchAuthor | undefined =
    row.authorKind && row.authorId
      ? {
          kind: row.authorKind,
          id: clampString(row.authorId, 200),
          ...(row.authorName ? { name: clampString(sanitizeSearchText(row.authorName), 200) } : {}),
        }
      : undefined;

  const base: SearchHit = {
    id: compactHitId(row.entityType, row.scope, row.entityId),
    kind: row.entityType,
    scope: isSpace ? "space" : "personal",
    ...(spaceId ? { spaceId } : {}),
    title: cleanTitle,
    snippet: clampString(snippet, 1000),
    titleHighlights,
    snippetHighlights,
    ...(author ? { author } : {}),
    updatedAt: row.updatedAt.slice(0, 40),
    score: Number.isFinite(score) ? Math.round(score * 10_000) / 10_000 : 0,
  };

  switch (row.entityType) {
    case "conversation":
      return {
        ...base,
        conversationId: (row.conversationId ?? row.entityId).slice(0, 100),
        ...(cleanTitle ? { conversationTitle: clampString(cleanTitle, 200) } : {}),
      };
    case "personal_message":
      return {
        ...base,
        ...(row.conversationId ? { conversationId: row.conversationId.slice(0, 100) } : {}),
        ...(cleanTitle ? { conversationTitle: clampString(cleanTitle, 200) } : {}),
        ...(row.messageId ? { messageId: row.messageId.slice(0, 200) } : {}),
        ...(row.messageSeq && row.messageSeq > 0 ? { seq: row.messageSeq } : {}),
      };
    case "thread":
      return {
        ...base,
        threadId: (row.threadId ?? row.entityId).slice(0, 200),
        ...(cleanTitle ? { threadTitle: clampString(cleanTitle, 200) } : {}),
      };
    case "thread_message":
      return {
        ...base,
        ...(row.threadId ? { threadId: row.threadId.slice(0, 200) } : {}),
        ...(cleanTitle ? { threadTitle: clampString(cleanTitle, 200) } : {}),
        ...(row.messageId ? { messageId: row.messageId.slice(0, 200) } : {}),
        ...(row.messageSeq && row.messageSeq > 0 ? { seq: row.messageSeq } : {}),
      };
    case "file": {
      const filePath = row.filePath ?? row.entityId;
      const section = inferFileSection(filePath);
      return {
        ...base,
        ...(filePath && !filePath.startsWith(".derived/") ? { filePath } : {}),
        ...(section ? { section } : {}),
        ...(row.mediaType ? { mediaType: clampString(row.mediaType, 200) } : {}),
        ...(row.reportPath && !row.reportPath.startsWith(".derived/") ? { reportPath: row.reportPath } : {}),
      };
    }
  }
}

export function categoryOfEntityType(entityType: SearchEntityKind): keyof SearchTotalByCategory {
  switch (entityType) {
    case "space":
      return "spaces";
    case "conversation":
    case "personal_message":
      return "chats";
    case "thread":
    case "thread_message":
      return "threads";
    case "file":
      return "files";
  }
}

export function emptyCategoryTotals(): SearchTotalByCategory {
  return { spaces: 0, chats: 0, threads: 0, files: 0 };
}

/** Scores a plain-text `(title, body)` pair for in-memory matching (`MemoryWorkspaceSearchStore` and Space matching). */
export function scorePlainTextMatch(title: string, body: string, query: string, updatedAtIso?: string): number {
  const norm = normalizeSearchQuery(query);
  if (!norm) return 0;
  const cleanTitle = sanitizeSearchText(title);
  const cleanBody = sanitizeSearchText(body);
  const lowTitle = cleanTitle.toLowerCase();
  const lowBody = cleanBody.toLowerCase();
  const lowQ = norm.toLowerCase();
  const tokens = extractSearchTokens(norm);

  let titleHits = 0;
  let bodyHits = 0;
  for (const tok of tokens) {
    const stem = stemPrefix(tok);
    if (lowTitle.includes(tok) || (stem && new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(stem)}`, "iu").test(lowTitle))) {
      titleHits += 1;
    }
    if (lowBody.includes(tok) || (stem && new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(stem)}`, "iu").test(lowBody))) {
      bodyHits += 1;
    }
  }

  const titleExact = lowTitle.includes(lowQ);
  const bodyExact = lowBody.includes(lowQ);
  const titleSim = norm.length >= 3 ? wordTrigramSimilarity(lowQ, cleanTitle) : 0;
  const bodySim = norm.length >= 3 ? wordTrigramSimilarity(lowQ, cleanBody) : 0;

  const matched =
    titleExact ||
    bodyExact ||
    titleHits > 0 ||
    bodyHits > 0 ||
    (norm.length >= 3 && (titleSim >= 0.35 || bodySim >= 0.35));
  if (!matched) return 0;

  const tokenRatio = tokens.length > 0 ? (titleHits * 2 + bodyHits) / tokens.length : 0;
  let score = tokenRatio * 1.5;
  if (titleExact) score += 2.5;
  if (bodyExact) score += 1.0;
  if (titleHits > 0) score += 1.2;
  score += Math.max(titleSim * 1.5, bodySim);

  if (updatedAtIso) {
    const ageDays = Math.max(0, (Date.now() - Date.parse(updatedAtIso)) / 86_400_000);
    if (Number.isFinite(ageDays)) {
      score += 0.15 / (1 + ageDays / 30);
    }
  }
  return score;
}

export interface SearchableSpaceSummary {
  readonly id: string;
  readonly title: string;
  readonly role: "owner" | "editor" | "viewer";
  readonly status: "active" | "archived";
  readonly slug?: string;
  readonly description?: string;
}

/** Matches active Spaces in gateway memory by `title`, `slug`, and `description`. */
export function matchSpacesInMemory(spaces: readonly SearchableSpaceSummary[], query: string, nowIso = new Date().toISOString()): SearchHit[] {
  const norm = normalizeSearchQuery(query);
  if (!norm) return [];
  const hits: SearchHit[] = [];
  for (const sp of spaces) {
    if (sp.status !== "active") continue;
    const descParts = [sp.slug ?? "", sp.description ?? ""].filter(Boolean);
    const body = descParts.join(" — ");
    const score = scorePlainTextMatch(sp.title, body, norm);
    if (score <= 0) continue;
    const cleanTitle = clampString(sanitizeSearchText(sp.title), 500);
    const titleHighlights = findHighlightSpans(cleanTitle, norm);
    const snippetSource = sp.description?.trim() ? sp.description : sp.slug ?? "";
    const { snippet, snippetHighlights } = buildSearchSnippet(snippetSource, norm, DEFAULT_SNIPPET_LENGTH);
    hits.push({
      id: `space:${sp.id}`,
      kind: "space",
      scope: "space",
      spaceId: sp.id,
      spaceTitle: clampString(cleanTitle, 200),
      spaceRole: sp.role,
      title: cleanTitle,
      snippet: clampString(snippet, 1000),
      titleHighlights,
      snippetHighlights,
      updatedAt: nowIso.slice(0, 40),
      score: Math.round(score * 10_000) / 10_000,
    });
  }
  return hits.sort((a, b) => b.score - a.score || b.updatedAt.localeCompare(a.updatedAt));
}

function docKey(tenant: string, scope: string, entityType: IndexedEntityType, entityId: string): string {
  return `${tenant}\0${scope}\0${entityType}\0${entityId}`;
}

/** In-memory `WorkspaceSearchStore` for fast unit tests without PostgreSQL. */
export class MemoryWorkspaceSearchStore implements WorkspaceSearchStore {
  private readonly docs = new Map<string, SearchDocumentRow>();

  async upsert(doc: SearchDocumentInput): Promise<void> {
    if (doc.entityType === "file" && (doc.filePath?.startsWith(".derived/") || doc.entityId.startsWith(".derived/"))) {
      return;
    }
    const updatedAt =
      doc.updatedAt instanceof Date
        ? doc.updatedAt.toISOString()
        : typeof doc.updatedAt === "string"
          ? doc.updatedAt
          : new Date().toISOString();
    const row: SearchDocumentRow = {
      tenant: doc.tenant,
      scope: doc.scope,
      entityType: doc.entityType,
      entityId: doc.entityId,
      spaceId: doc.spaceId ?? (doc.scope.startsWith("shared:") ? doc.scope.slice("shared:".length) : null),
      conversationId: doc.conversationId ?? null,
      threadId: doc.threadId ?? null,
      messageId: doc.messageId ?? null,
      messageSeq: doc.messageSeq ?? null,
      filePath: doc.filePath ?? null,
      mediaType: doc.mediaType ?? null,
      reportPath: doc.reportPath ?? null,
      title: doc.title,
      body: doc.body,
      authorKind: doc.authorKind ?? null,
      authorId: doc.authorId ?? null,
      authorName: doc.authorName ?? null,
      updatedAt,
    };
    this.docs.set(docKey(row.tenant, row.scope, row.entityType, row.entityId), row);
  }

  async upsertMany(docs: readonly SearchDocumentInput[]): Promise<void> {
    for (const d of docs) await this.upsert(d);
  }

  async deleteDocument(tenant: string, scope: string, entityType: IndexedEntityType, entityId: string): Promise<void> {
    this.docs.delete(docKey(tenant, scope, entityType, entityId));
  }

  async deleteThread(tenant: string, spaceId: string, threadId: string): Promise<void> {
    const scope = `shared:${spaceId}`;
    for (const [k, row] of this.docs) {
      if (row.tenant === tenant && row.scope === scope && (row.threadId === threadId || (row.entityType === "thread" && row.entityId === threadId))) {
        this.docs.delete(k);
      }
    }
  }

  async deleteScope(tenant: string, scope: string): Promise<void> {
    for (const [k, row] of this.docs) {
      if (row.tenant === tenant && row.scope === scope) {
        this.docs.delete(k);
      }
    }
  }

  async search(q: SearchStoreQuery): Promise<SearchStoreResult> {
    const norm = normalizeSearchQuery(q.query);
    if (!norm || q.allowedScopes.length === 0) {
      return { hits: [], totalByCategory: emptyCategoryTotals(), filteredTotal: 0, hasMore: false };
    }
    const scopeSet = new Set(q.allowedScopes);
    const typeSet = q.types?.length ? new Set<IndexedEntityType>(q.types) : null;
    const totals = { spaces: 0, chats: 0, threads: 0, files: 0 };
    const matched: Array<{ readonly row: SearchDocumentRow; readonly score: number }> = [];

    for (const row of this.docs.values()) {
      if (row.tenant !== q.tenant || !scopeSet.has(row.scope)) continue;
      if (row.entityType === "file" && (row.filePath?.startsWith(".derived/") || row.entityId.startsWith(".derived/"))) continue;
      const score = scorePlainTextMatch(row.title, row.body, norm, row.updatedAt);
      if (score <= 0) continue;
      const cat = categoryOfEntityType(row.entityType);
      totals[cat] += 1;
      if (!typeSet || typeSet.has(row.entityType)) {
        matched.push({ row, score });
      }
    }

    matched.sort((a, b) => b.score - a.score || b.row.updatedAt.localeCompare(a.row.updatedAt));
    const filteredTotal = matched.length;
    const offset = Math.max(0, q.offset);
    const limit = Math.max(1, q.limit);
    const slice = matched.slice(offset, offset + limit);
    const hits = slice.map((m) => buildSearchHit(m.row, norm, m.score));

    return {
      hits,
      totalByCategory: totals,
      filteredTotal,
      hasMore: offset + hits.length < filteredTotal,
    };
  }

  /** Test helper returning current document count. */
  size(): number {
    return this.docs.size;
  }

  /** Test helper returning stored rows. */
  all(): SearchDocumentRow[] {
    return [...this.docs.values()];
  }
}

/**
 * Pure domain helpers for Named Contexts & Live/Snapshot Sharing (`space-context-stage-3`, concept §§6, 7, 10).
 */
import { randomUUID } from "node:crypto";
import type {
  ContextLevel,
  ContextShareTargetType,
  ContextSourceKind,
} from "@megabrain/contracts";

export const MAX_CONTEXT_NESTING_DEPTH = 3;
export const SHARED_CONTEXT_WEIGHT = 1.15;

export interface ShareTargetPair {
  readonly targetType: ContextShareTargetType;
  readonly targetId: string;
}

export interface ResolvedSourceGrant {
  readonly contextId: string;
  /** Present when accessed via an active `context_shares` entry rather than native scope ownership. */
  readonly shareId?: string;
  readonly refType: "file" | "prefix" | "thread" | "dataset";
  readonly refScope: string;
  readonly refId: string;
  /** Pinned `version_id` for `snapshot` shares or pinned `context_members`; undefined means live (`is_current = true`). */
  readonly versionId?: string;
}

export function newNamedContextId(): string {
  return `ctx_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

export function newContextShareId(): string {
  return `csh_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

export function newContextSnapshotId(): string {
  return `csn_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

export function newDatasetId(): string {
  return `ds_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

export function newDatasetVersionId(): string {
  return `dsv_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

export function normalizeConnectionId(id: string): string {
  const trimmed = id.trim();
  if (!trimmed) return "";
  return trimmed.startsWith("mcp:") ? trimmed : `mcp:${trimmed}`;
}

export function connectionIdFromSourceId(sourceId: string): string {
  const slash = sourceId.indexOf("/");
  const head = slash >= 0 ? sourceId.slice(0, slash) : sourceId;
  return normalizeConnectionId(head);
}

/**
 * Extracts unique `mcp:<connectionId>` prefixes from a list of granted tool keys
 * (e.g. `["mcp:erp/erp_sql", "mcp:erp/erp_tables", "context.query@1"]` -> `["mcp:erp"]`).
 */
export function extractAllowedConnectionsFromTools(toolKeys: readonly string[] | undefined): string[] {
  if (!toolKeys?.length) return [];
  const out = new Set<string>();
  for (const key of toolKeys) {
    if (!key.startsWith("mcp:")) continue;
    const slash = key.indexOf("/");
    const conn = slash > 4 ? key.slice(0, slash) : key;
    if (conn.length > 4) out.add(conn);
  }
  return Array.from(out);
}

export function levelForScope(scopeId: string, threadId?: string): ContextLevel {
  if (scopeId.startsWith("company:")) return "company";
  if (scopeId.startsWith("dept:")) return "department";
  if (scopeId.startsWith("shared:")) return threadId ? "thread" : "space";
  return "personal";
}

export function rawSpaceIdFromScope(scopeId: string): string | undefined {
  return scopeId.startsWith("shared:") ? scopeId.slice("shared:".length) : undefined;
}

/**
 * Computes the server-authoritative `(target_type, target_id)` pairs eligible to receive shared contexts
 * for the caller's current chat/Space context.
 *
 * Security invariant: inside a shared Space (`isSharedSpace = true`), `target_type = 'user'` is STRICTLY excluded
 * so personal shares never leak into collaborative threads.
 */
export function buildCallerShareTargets(input: {
  readonly userId: string;
  readonly primaryScope: string;
  readonly isSharedSpace: boolean;
  readonly threadId?: string;
  readonly conversationId?: string;
  readonly deptAncestors?: readonly number[];
}): ShareTargetPair[] {
  const out: ShareTargetPair[] = [];
  const deptIds = (input.deptAncestors ?? []).filter((id) => Number.isInteger(id) && id > 0);
  if (input.isSharedSpace) {
    const rawSpace = rawSpaceIdFromScope(input.primaryScope);
    if (rawSpace) {
      out.push({ targetType: "space", targetId: rawSpace });
      if (input.threadId) {
        out.push({ targetType: "thread", targetId: `${rawSpace}/${input.threadId}` });
      }
    }
    for (const d of deptIds) {
      out.push({ targetType: "department", targetId: String(d) });
    }
    return out;
  }

  out.push({ targetType: "user", targetId: input.userId });
  if (input.conversationId) {
    out.push({ targetType: "conversation", targetId: input.conversationId });
  }
  for (const d of deptIds) {
    out.push({ targetType: "department", targetId: String(d) });
  }
  return out;
}

export function isShareActive(
  share: { readonly revokedAt?: string | null; readonly expiresAt?: string | null },
  nowMs = Date.now(),
): boolean {
  if (share.revokedAt) return false;
  if (share.expiresAt) {
    const expMs = Date.parse(share.expiresAt);
    if (!Number.isNaN(expMs) && expMs <= nowMs) return false;
  }
  return true;
}

export function chunkMatchesGrant(
  chunk: {
    readonly scope: string;
    readonly sourceKind: ContextSourceKind;
    readonly sourceId: string;
    readonly originThreadId: string | null;
    readonly versionId: string;
    readonly isCurrent: boolean;
  },
  grant: ResolvedSourceGrant,
): boolean {
  if (chunk.scope !== grant.refScope) return false;
  if (grant.versionId) {
    if (chunk.versionId !== grant.versionId) return false;
  } else if (!chunk.isCurrent) {
    return false;
  }
  if (grant.refType === "file") {
    return chunk.sourceId === grant.refId;
  }
  if (grant.refType === "prefix") {
    return chunk.sourceId.startsWith(grant.refId);
  }
  if (grant.refType === "thread") {
    return chunk.sourceId === `thread:${grant.refId}` || chunk.originThreadId === grant.refId;
  }
  if (grant.refType === "dataset") {
    return chunk.sourceId === `dataset:${grant.refId}` || chunk.sourceId === grant.refId;
  }
  return false;
}

export function sourceMatchesGrant(
  source: {
    readonly scope: string;
    readonly sourceId: string;
    readonly originThreadId?: string | null;
    readonly versionId?: string;
  },
  grant: ResolvedSourceGrant,
): boolean {
  if (source.scope !== grant.refScope) return false;
  if (grant.refType === "file") {
    return source.sourceId === grant.refId;
  }
  if (grant.refType === "prefix") {
    return source.sourceId.startsWith(grant.refId);
  }
  if (grant.refType === "thread") {
    return source.sourceId === `thread:${grant.refId}` || source.originThreadId === grant.refId;
  }
  if (grant.refType === "dataset") {
    return source.sourceId === `dataset:${grant.refId}` || source.sourceId === grant.refId;
  }
  return false;
}

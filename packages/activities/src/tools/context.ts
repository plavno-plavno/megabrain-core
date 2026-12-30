/**
 * Platform context tools (`context.search@1`, `context.read@1`, `context.list@1`) and
 * ambient retrieval activity (`retrieveContext`) (`space-context-stage-1`, Tasks 4.2 & 4.3).
 */
import {
  ContextAnchor,
  ContextReadRequest,
  ContextMemberInput,
  ContextModality,
  ContextShareMode,
  ContextShareTargetType,
  type ContextListResponse,
  type ContextMember,
  type ContextReadResponse,
  type ContextSearchHit,
  type ContextSearchResponse,
  type ContextShareRecord,
  type NamedContextDetail,
} from "@megabrain/contracts";
import type { PermissionCache } from "@megabrain/auth";
import { extractAllowedConnectionsFromTools } from "@megabrain/space";
import { z } from "zod";
import type { SpaceClient } from "./space.js";
import { ToolError, type ToolHandler } from "./types.js";

const ContextSearchArgs = z.object({
  query: z.string().trim().min(1).max(1000),
  contextIds: z.array(z.string().min(1).max(200)).min(1).max(20).optional(),
  modalities: z.array(ContextModality).min(1).max(7).optional(),
  limit: z.number().int().min(1).max(20).optional(),
});

const ContextReadArgs = z.object({
  file: ContextReadRequest.shape.file,
  sourceId: z.string().min(1).max(1024),
  scope: z.string().min(1).max(256).optional(),
  versionId: z.string().min(1).max(200).optional(),
  anchor: ContextAnchor.optional(),
  expandSiblings: z.boolean().optional(),
  maxChars: z.number().int().min(200).max(40_000).optional(),
});

const ContextListArgs = z.object({
  limit: z.number().int().min(1).max(200).optional(),
});

const ContextSaveArgs = z
  .object({
    contextId: z.string().min(1).max(200).optional(),
    name: z.string().trim().min(1).max(200).optional(),
    description: z.string().max(2000).optional(),
    members: z.array(ContextMemberInput).min(1).max(100).optional(),
  })
  .refine((v) => Boolean(v.contextId || v.name), {
    message: "either contextId or name is required",
  });

const ContextShareArgs = z.object({
  contextId: z.string().min(1).max(200),
  mode: ContextShareMode,
  targetType: ContextShareTargetType,
  targetId: z.string().min(1).max(300),
  expiresAt: z.iso.datetime().optional(),
});

/**
 * Built-in platform context tools (`tools-space` queue).
 * Scope enforcement is strictly server-side inside `@megabrain/space` using the run's capability token.
 */
export function contextTools(space: SpaceClient): ToolHandler[] {
  return [
    {
      name: "context.search",
      async execute(_key, input, ctx) {
        const parsed = ContextSearchArgs.safeParse(input);
        if (!parsed.success) throw new ToolError("invalid_input", "expected { query, contextIds?, modalities?, limit? }");
        const res = await space.call<ContextSearchResponse>(ctx.runId, "POST", "/v1/context/search", {
          query: parsed.data.query,
          ...(parsed.data.contextIds ? { contextIds: parsed.data.contextIds } : {}),
          ...(parsed.data.modalities ? { modalities: parsed.data.modalities } : {}),
          ...(parsed.data.limit !== undefined ? { limit: parsed.data.limit } : {}),
          ...(ctx.threadId ? { threadId: ctx.threadId } : {}),
          ...(ctx.allowedConnections ? { allowedConnections: ctx.allowedConnections } : {}),
          mode: "tool",
        });
        return {
          ...res,
          untrusted: true as const,
        };
      },
    },
    {
      name: "context.read",
      async execute(_key, input, ctx) {
        const parsed = ContextReadArgs.safeParse(input);
        if (!parsed.success) throw new ToolError("invalid_input", "expected { sourceId, scope?, versionId?, anchor?, expandSiblings?, maxChars? }");
        const res = await space.call<ContextReadResponse>(ctx.runId, "POST", "/v1/context/read", {
          ...parsed.data,
          maxChars: Math.min(parsed.data.maxChars ?? 4000, 8000),
          ...(ctx.threadId ? { threadId: ctx.threadId } : {}),
        });
        // Space also serves rich clients. Sending duplicate block bodies defeats maxChars.
        const { blocks, ...fragment } = res;
        return { ...fragment, ...(blocks?.length ? { blockCount: blocks.length } : {}), untrusted: true as const };
      },
    },
    {
      name: "context.list",
      async execute(_key, input, ctx) {
        const parsed = ContextListArgs.safeParse(input ?? {});
        if (!parsed.success) throw new ToolError("invalid_input", "expected { limit? }");
        const res = await space.call<ContextListResponse>(ctx.runId, "POST", "/v1/context/list", {
          ...parsed.data,
          ...(ctx.threadId ? { threadId: ctx.threadId } : {}),
        });
        return {
          ...res,
          untrusted: true as const,
        };
      },
    },
    {
      name: "context.save",
      async execute(_key, input, ctx) {
        const parsed = ContextSaveArgs.safeParse(input);
        if (!parsed.success) throw new ToolError("invalid_input", "expected { contextId? | name, description?, members? }");
        if (parsed.data.contextId) {
          if (!parsed.data.members?.length) {
            throw new ToolError("invalid_input", "members is required when adding to an existing contextId");
          }
          const res = await space.call<{ contextId: string; members: ContextMember[] }>(
            ctx.runId,
            "POST",
            `/v1/contexts/${encodeURIComponent(parsed.data.contextId)}/members`,
            { members: parsed.data.members },
          );
          return {
            contextId: res.contextId,
            created: false,
            memberCount: res.members.length,
            members: res.members,
          };
        }
        const res = await space.call<{ context: NamedContextDetail }>(ctx.runId, "POST", "/v1/contexts", {
          name: parsed.data.name,
          ...(parsed.data.description !== undefined ? { description: parsed.data.description } : {}),
          ...(ctx.threadId ? { threadId: ctx.threadId } : {}),
          ...(parsed.data.members ? { members: parsed.data.members } : {}),
        });
        return {
          contextId: res.context.id,
          name: res.context.name,
          created: true,
          memberCount: res.context.members.length,
          members: res.context.members,
        };
      },
    },
    {
      name: "context.share",
      async execute(_key, input, ctx) {
        const parsed = ContextShareArgs.safeParse(input);
        if (!parsed.success) throw new ToolError("invalid_input", "expected { contextId, mode, targetType, targetId, expiresAt? }");
        const res = await space.call<{ share: ContextShareRecord }>(
          ctx.runId,
          "POST",
          `/v1/contexts/${encodeURIComponent(parsed.data.contextId)}/shares`,
          {
            mode: parsed.data.mode,
            targetType: parsed.data.targetType,
            targetId: parsed.data.targetId,
            ...(parsed.data.expiresAt ? { expiresAt: parsed.data.expiresAt } : {}),
          },
        );
        return {
          shareId: res.share.id,
          contextId: res.share.contextId,
          mode: res.share.mode,
          ...(res.share.snapshotId ? { snapshotId: res.share.snapshotId } : {}),
          targetType: res.share.targetType,
          targetId: res.share.targetId,
          canReshare: res.share.canReshare,
        };
      },
    },
  ];
}

export interface RetrieveContextInput {
  readonly runId: string;
  readonly query: string;
  readonly threadId?: string;
  readonly conversationId?: string;
  readonly turnSeq?: number;
  readonly limit?: number;
  /** Approximate character budget for ambient snippets (~3000 tokens ≈ 10_000 chars). */
  readonly maxChars?: number;
}

export interface RetrieveContextOutput {
  readonly hits: ContextSearchHit[];
  readonly degraded: boolean;
  readonly degradedReason?: string;
  readonly containsSharedContext: boolean;
}

const DEFAULT_AMBIENT_MAX_CHARS = 10_000;

/**
 * Temporal activity for cache-safe ambient retrieval (`space-context-stage-1`, Task 4.3).
 * Never throws on transient Context DB/Space errors — degrades cleanly to empty snippets so chat never fails.
 */
export function createContextRetrievalActivity(space?: SpaceClient, permissions?: Pick<PermissionCache, "get">) {
  return {
    async retrieveContext(input: RetrieveContextInput): Promise<RetrieveContextOutput> {
      const q = input.query.trim();
      if (!space || !q) {
        return { hits: [], degraded: !space, containsSharedContext: false };
      }
      try {
        let allowedConnections: string[] | undefined;
        if (permissions) {
          const grant = await permissions.get(input.runId).catch(() => undefined);
          if (grant?.tools) {
            allowedConnections = extractAllowedConnectionsFromTools(Array.from(grant.tools.keys()));
          }
        }
        const res = await space.call<ContextSearchResponse>(input.runId, "POST", "/v1/context/search", {
          query: q.slice(0, 1000),
          ...(input.threadId ? { threadId: input.threadId } : {}),
          ...(input.conversationId ? { conversationId: input.conversationId } : {}),
          ...(input.turnSeq !== undefined ? { turnSeq: input.turnSeq } : {}),
          ...(allowedConnections ? { allowedConnections } : {}),
          limit: Math.min(6, Math.max(1, input.limit ?? 6)),
          mode: "ambient",
        });
        const maxChars = Math.max(500, input.maxChars ?? DEFAULT_AMBIENT_MAX_CHARS);
        let used = 0;
        const budgeted: ContextSearchHit[] = [];
        for (const h of res.hits) {
          const piece = h.snippet.length + h.title.length + h.sectionPath.length + 80;
          if (budgeted.length > 0 && used + piece > maxChars) break;
          used += piece;
          budgeted.push(h);
        }
        return {
          hits: budgeted,
          degraded: res.degraded,
          ...(res.degradedReason ? { degradedReason: res.degradedReason } : {}),
          containsSharedContext:
            res.containsSharedContext || budgeted.some((h) => Boolean(h.shareId) || !h.scope.startsWith("personal:")),
        };
      } catch {
        return {
          hits: [],
          degraded: true,
          degradedReason: "retrieval_unavailable",
          containsSharedContext: false,
        };
      }
    },
  };
}

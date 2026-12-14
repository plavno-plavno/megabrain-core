/**
 * Platform context tools (`context.search@1`, `context.read@1`, `context.list@1`) and
 * ambient retrieval activity (`retrieveContext`) (`space-context-stage-1`, Tasks 4.2 & 4.3).
 */
import {
  ContextAnchor,
  ContextModality,
  type ContextListResponse,
  type ContextReadResponse,
  type ContextSearchHit,
  type ContextSearchResponse,
} from "@megabrain/contracts";
import { z } from "zod";
import type { SpaceClient } from "./space.js";
import { ToolError, type ToolHandler } from "./types.js";

const ContextSearchArgs = z.object({
  query: z.string().trim().min(1).max(1000),
  modalities: z.array(ContextModality).min(1).max(6).optional(),
  limit: z.number().int().min(1).max(20).optional(),
});

const ContextReadArgs = z.object({
  sourceId: z.string().min(1).max(1024),
  scope: z.string().min(1).max(256).optional(),
  anchor: ContextAnchor.optional(),
  expandSiblings: z.boolean().optional(),
  maxChars: z.number().int().min(200).max(40_000).optional(),
});

const ContextListArgs = z.object({
  limit: z.number().int().min(1).max(200).optional(),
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
        if (!parsed.success) throw new ToolError("invalid_input", "expected { query, modalities?, limit? }");
        const res = await space.call<ContextSearchResponse>(ctx.runId, "POST", "/v1/context/search", {
          query: parsed.data.query,
          ...(parsed.data.modalities ? { modalities: parsed.data.modalities } : {}),
          ...(parsed.data.limit !== undefined ? { limit: parsed.data.limit } : {}),
          ...(ctx.threadId ? { threadId: ctx.threadId } : {}),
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
        if (!parsed.success) throw new ToolError("invalid_input", "expected { sourceId, anchor?, expandSiblings?, maxChars? }");
        const res = await space.call<ContextReadResponse>(ctx.runId, "POST", "/v1/context/read", parsed.data);
        return {
          ...res,
          untrusted: true as const,
        };
      },
    },
    {
      name: "context.list",
      async execute(_key, input, ctx) {
        const parsed = ContextListArgs.safeParse(input ?? {});
        if (!parsed.success) throw new ToolError("invalid_input", "expected { limit? }");
        const res = await space.call<ContextListResponse>(ctx.runId, "POST", "/v1/context/list", parsed.data);
        return {
          ...res,
          untrusted: true as const,
        };
      },
    },
  ];
}

export interface RetrieveContextInput {
  readonly runId: string;
  readonly query: string;
  readonly threadId?: string;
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
export function createContextRetrievalActivity(space?: SpaceClient) {
  return {
    async retrieveContext(input: RetrieveContextInput): Promise<RetrieveContextOutput> {
      const q = input.query.trim();
      if (!space || !q) {
        return { hits: [], degraded: !space, containsSharedContext: false };
      }
      try {
        const res = await space.call<ContextSearchResponse>(input.runId, "POST", "/v1/context/search", {
          query: q.slice(0, 1000),
          ...(input.threadId ? { threadId: input.threadId } : {}),
          ...(input.turnSeq !== undefined ? { turnSeq: input.turnSeq } : {}),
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
          containsSharedContext: budgeted.some((h) => !h.scope.startsWith("personal:")),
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

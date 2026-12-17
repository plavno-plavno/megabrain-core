/**
 * Built-in `context.query@1` tool (`space-context-stage-4`, concept §§8, 9.2, 13.6).
 *
 * Runs on the `tools-docs` worker queue so Excel/CSV parsing and DuckDB execution stay
 * isolated from the Space API process.
 *
 * Security invariants:
 * - Never executes live SQL against external databases (`sourceType: "db"` queries catalog metadata only).
 * - Filters `db_catalog` strictly by verified `allowedConnections` extracted from the run's capability token.
 * - Marks every response `untrusted: true` and propagates `containsSharedContext` so the agent workflow
 *   raises `untrustedContextReadInTurn` against prompt injection from table cells.
 */
import {
  ContextQueryRequest,
  isTabularPath,
  type ContextQueryResponse,
} from "@megabrain/contracts";
import {
  executeTabularQuery,
  MAX_TABULAR_BYTES,
  normalizeConnectionId,
  parseTabularFile,
  TabularParseError,
  TabularQueryError,
  type ExecCommandRunner,
} from "@megabrain/space";
import type { SpaceClient } from "./space.js";
import { ToolError, type ToolHandler } from "./types.js";

export interface ContextQueryToolOptions {
  readonly space: SpaceClient;
  /** Optional custom `fetch` (for tests or mTLS download proxies). */
  readonly fetchFn?: typeof fetch;
  /** Optional explicit DuckDB binary path override (defaults to `process.env.MB_DUCKDB_BIN` / `"duckdb"`). */
  readonly duckdbBin?: string;
  /** Optional injectable process runner for DuckDB unit tests. */
  readonly execRunner?: ExecCommandRunner;
}

interface AuthorizedFileDownloadResponse {
  readonly url: string;
  readonly path: string;
  readonly scope: string;
  readonly versionId?: string;
  readonly containsSharedContext: boolean;
}

async function fetchBoundedBytes(
  fetchFn: typeof fetch,
  url: string,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const res = await fetchFn(url, { signal });
  if (!res.ok) {
    throw new ToolError("download_failed", `failed to download tabular file: HTTP ${res.status}`);
  }
  const contentLength = Number(res.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new ToolError("too_large", `tabular file exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit`);
  }
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.byteLength > maxBytes) {
    throw new ToolError("too_large", `tabular file exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit`);
  }
  return buf;
}

export function contextQueryTool(opts: ContextQueryToolOptions): ToolHandler {
  const fetchFn = opts.fetchFn ?? globalThis.fetch;

  return {
    name: "context.query",
    async execute(_key, input, ctx): Promise<ContextQueryResponse> {
      const parsed = ContextQueryRequest.safeParse(input);
      if (!parsed.success) {
        throw new ToolError(
          "invalid_input",
          "expected { sourceType: 'file' | 'dataset' | 'db', path?, sheet?, datasetId?, connectionId?, query?, sql?, select?, filters?, groupBy?, aggregates?, orderBy?, limit?, offset? }",
        );
      }
      const req = parsed.data;

      if (req.sourceType === "file") {
        if (!req.path) {
          throw new ToolError("invalid_input", "path is required when sourceType is 'file'");
        }
        if (!isTabularPath(req.path)) {
          throw new ToolError("invalid_input", "context.query(file) supports .xlsx, .csv, and .tsv files only");
        }
        const dl = await opts.space.call<AuthorizedFileDownloadResponse>(
          ctx.runId,
          "POST",
          "/v1/context/file-download-url",
          {
            path: req.path,
            ...(req.sourceScope ? { sourceScope: req.sourceScope } : {}),
            ...(req.versionId ? { versionId: req.versionId } : {}),
            ...(ctx.threadId ? { threadId: ctx.threadId } : {}),
            ...(req.conversationId ? { conversationId: req.conversationId } : {}),
          },
        );
        const bytes = await fetchBoundedBytes(fetchFn, dl.url, MAX_TABULAR_BYTES, ctx.signal);
        try {
          const workbook = await parseTabularFile(req.path, bytes);
          const queryRes = await executeTabularQuery(
            workbook.sheets,
            {
              ...(req.sheet ? { sheet: req.sheet } : {}),
              ...(req.sql ? { sql: req.sql } : {}),
              ...(req.select ? { select: req.select } : {}),
              ...(req.filters ? { filters: req.filters } : {}),
              ...(req.groupBy ? { groupBy: req.groupBy } : {}),
              ...(req.aggregates ? { aggregates: req.aggregates } : {}),
              ...(req.orderBy ? { orderBy: req.orderBy } : {}),
              limit: req.limit,
              offset: req.offset,
            },
            {
              ...(opts.duckdbBin ? { duckdbBin: opts.duckdbBin } : {}),
              ...(opts.execRunner ? { execRunner: opts.execRunner } : {}),
            },
          );
          return {
            sourceType: "file",
            engine: queryRes.engine,
            sheet: queryRes.sheet,
            columns: queryRes.columns,
            rows: queryRes.rows,
            totalMatched: queryRes.totalMatched,
            truncated: queryRes.truncated,
            ...(queryRes.anchor ? { anchor: queryRes.anchor } : {}),
            containsSharedContext: dl.containsSharedContext,
            untrusted: true,
          };
        } catch (err) {
          if (err instanceof TabularParseError) {
            throw new ToolError(err.code, err.message);
          }
          if (err instanceof TabularQueryError) {
            throw new ToolError(err.code, err.message);
          }
          throw err;
        }
      }

      if (req.sourceType === "dataset") {
        if (!req.datasetId) {
          throw new ToolError("invalid_input", "datasetId is required when sourceType is 'dataset'");
        }
        const res = await opts.space.call<ContextQueryResponse>(
          ctx.runId,
          "POST",
          `/v1/context/datasets/${encodeURIComponent(req.datasetId)}/query`,
          {
            ...(req.sql ? { sql: req.sql } : {}),
            ...(req.select ? { select: req.select } : {}),
            ...(req.filters ? { filters: req.filters } : {}),
            ...(req.groupBy ? { groupBy: req.groupBy } : {}),
            ...(req.aggregates ? { aggregates: req.aggregates } : {}),
            ...(req.orderBy ? { orderBy: req.orderBy } : {}),
            limit: req.limit,
            offset: req.offset,
            ...(ctx.threadId ? { threadId: ctx.threadId } : {}),
            ...(req.conversationId ? { conversationId: req.conversationId } : {}),
          },
        );
        return {
          ...res,
          untrusted: true,
        };
      }

      // sourceType === "db": semantic DB catalog discovery ONLY (never executes live SQL against external DBs)
      if (req.sql?.trim()) {
        throw new ToolError(
          "forbidden",
          "context.query(db) searches DB catalog metadata only; execute live SQL via the connection's MCP sql tool",
        );
      }

      // Intersect any requested connection filter with verified capability-token allowedConnections
      const tokenConns = ctx.allowedConnections?.map(normalizeConnectionId).filter(Boolean);
      let effectiveAllowed: string[] | undefined = tokenConns;
      if (req.allowedConnections?.length) {
        const reqNorm = req.allowedConnections.map(normalizeConnectionId).filter(Boolean);
        effectiveAllowed = tokenConns ? reqNorm.filter((id) => tokenConns.includes(id)) : reqNorm;
      }
      if (effectiveAllowed && effectiveAllowed.length === 0) {
        return {
          sourceType: "db",
          engine: "db_catalog",
          columns: [],
          rows: [],
          totalMatched: 0,
          truncated: false,
          dbMatches: [],
          containsSharedContext: false,
          untrusted: true,
        };
      }

      const res = await opts.space.call<ContextQueryResponse>(ctx.runId, "POST", "/v1/context/db-catalog/query", {
        ...(req.query !== undefined ? { query: req.query } : {}),
        ...(req.connectionId ? { connectionId: req.connectionId } : {}),
        limit: Math.min(req.limit, 100),
        ...(ctx.threadId ? { threadId: ctx.threadId } : {}),
        ...(req.conversationId ? { conversationId: req.conversationId } : {}),
        ...(effectiveAllowed ? { allowedConnections: effectiveAllowed } : {}),
      });
      return {
        ...res,
        untrusted: true,
      };
    },
  };
}

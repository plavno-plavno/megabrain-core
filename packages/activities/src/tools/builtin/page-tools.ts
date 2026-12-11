import fs from "node:fs/promises";
import path from "node:path";
import type { ArtifactCard } from "@megabrain/contracts";
import type { PageKind } from "@megabrain/page-skills";
import ExcelJS from "exceljs";
import { z } from "zod";
import type { BlobStore } from "../../blob/store.js";
import type { SpaceClient } from "../space.js";
import { ToolError, type ToolCallContext, type ToolHandler } from "../types.js";
import {
  SandboxTransportError,
  type SandboxConnection,
  type SandboxManager,
} from "./page-sandbox-manager.js";
import {
  publishPageProgress,
  type PageScreenshotRef,
  type PageSessionState,
  type PageSessionStore,
  type ProgressStreamPublisher,
} from "./page-session.js";

const DEFAULT_MAX_INPUT_BYTES = 5 * 1024 * 1024;
const MAX_THUMBNAIL_BYTES = 512 * 1024;

const PageKindSchema = z.enum(["report", "presentation", "dashboard", "diagram", "timeline", "comparison", "spec"]);

export const PagePlanSchema = z.object({
  kind: PageKindSchema,
  title: z.string().min(1).max(300),
  tldr: z.string().min(1).max(1000),
  locale: z.enum(["ru", "en"]).optional(),
  skillsUsed: z.array(z.string().min(1).max(100)).max(10).optional(),
  sections: z
    .array(
      z.object({
        id: z.string().min(1).max(100),
        title: z.string().min(1).max(300),
        components: z.array(z.string().min(1).max(80)).max(30).optional(),
        notes: z.string().max(1000).optional(),
      }),
    )
    .min(1)
    .max(50),
  dataBindings: z.array(z.string().max(400)).max(50).optional(),
  scenarios: z.array(z.string().max(400)).max(20).optional(),
  viewports: z.array(z.string().max(60)).max(10).optional(),
});

const LoadDataInput = z.object({
  sources: z
    .array(
      z
        .object({
          name: z.string().min(1).max(120).optional(),
          path: z.string().min(1).max(1024).optional(),
          artifactRef: z.string().min(1).max(1024).optional(),
          inline: z.unknown().optional(),
          format: z.enum(["csv", "xlsx", "json", "text", "html"]).optional(),
        })
        .refine((s) => Boolean(s.path || s.artifactRef || s.inline !== undefined), {
          message: "each source must provide path, artifactRef, or inline",
        }),
    )
    .min(1)
    .max(20),
});

const WriteFilesInput = z
  .object({
    files: z.record(z.string(), z.union([z.string(), z.object({ base64: z.string() })])).optional(),
    delete: z.array(z.string()).optional(),
    reset: z.boolean().optional(),
    plan: PagePlanSchema.optional(),
  })
  .refine((v) => Boolean(v.files || v.delete?.length || v.reset || v.plan), {
    message: "expected files, delete, reset, or plan",
  });

const BehaveInput = z.object({
  kind: PageKindSchema.optional(),
  scenarios: z
    .array(
      z.object({
        name: z.string().min(1).max(120),
        viewport: z
          .object({
            name: z.string().min(1).max(40),
            width: z.number().int().min(240).max(3840),
            height: z.number().int().min(240).max(2160),
            mobile: z.boolean().optional(),
          })
          .optional(),
        steps: z.array(z.record(z.string(), z.unknown())).min(1).max(30),
      }),
    )
    .min(1)
    .max(12),
});

const CheckInput = z.object({
  kind: PageKindSchema.optional(),
  viewports: z
    .array(
      z.object({
        name: z.string().min(1).max(40),
        width: z.number().int().min(240).max(3840),
        height: z.number().int().min(240).max(2160),
        deviceScaleFactor: z.number().min(1).max(3).optional(),
        mobile: z.boolean().optional(),
      }),
    )
    .max(8)
    .optional(),
});

const SnapshotInput = z.object({
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,80}$/, "slug must be lowercase alphanumeric with hyphens"),
  title: z.string().min(1).max(300),
  kind: PageKindSchema.optional(),
  skillsUsed: z.array(z.string().min(1).max(100)).max(10).optional(),
  sources: z.array(z.string().min(1).max(1024)).max(100).optional(),
  force: z.boolean().optional(),
});

export interface PageSandboxToolsDeps {
  readonly sandbox: SandboxManager;
  readonly sessions: PageSessionStore;
  readonly blobs: BlobStore;
  readonly space: SpaceClient;
  readonly stream?: ProgressStreamPublisher;
  readonly maxInputBytes?: number;
  readonly fetch?: typeof fetch;
  /** Override for reading local files produced by sandbox (screenshots & snapshot HTML) in unit tests. */
  readonly readLocalFile?: (filePath: string) => Promise<Buffer>;
}

function safeDataFilename(raw: string, fallbackIdx: number): string {
  const base = path
    .basename(raw)
    .replace(/\.[a-z0-9]+$/i, "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return base || `dataset-${fallbackIdx + 1}`;
}

function parseCsvRows(text: string): { columns: string[]; rows: Record<string, string>[] } {
  const lines: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      row.push(cell);
      if (row.some((c) => c.trim().length > 0)) lines.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  row.push(cell);
  if (row.some((c) => c.trim().length > 0)) lines.push(row);
  if (lines.length === 0) return { columns: [], rows: [] };
  const headers = lines[0]!.map((h, i) => h.trim() || `col_${i + 1}`);
  const rows = lines.slice(1).map((vals) => {
    const rec: Record<string, string> = {};
    headers.forEach((h, idx) => {
      rec[h] = (vals[idx] ?? "").trim();
    });
    return rec;
  });
  return { columns: headers, rows };
}

async function parseXlsxBytes(bytes: Uint8Array): Promise<Record<string, { columns: string[]; rows: Record<string, unknown>[] }>> {
  const wb = new ExcelJS.Workbook();
  const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  await wb.xlsx.load(ab);
  const sheets: Record<string, { columns: string[]; rows: Record<string, unknown>[] }> = {};
  wb.eachSheet((ws) => {
    const columns: string[] = [];
    const rows: Record<string, unknown>[] = [];
    ws.eachRow((r, rowNumber) => {
      const vals = (r.values as unknown[]).slice(1);
      if (rowNumber === 1) {
        vals.forEach((v, i) => columns.push(String(v ?? "").trim() || `col_${i + 1}`));
        return;
      }
      const rec: Record<string, unknown> = {};
      columns.forEach((col, i) => {
        const cellVal = vals[i];
        rec[col] = cellVal && typeof cellVal === "object" && "result" in cellVal ? (cellVal as { result: unknown }).result : cellVal ?? null;
      });
      rows.push(rec);
    });
    sheets[ws.name] = { columns, rows };
  });
  return sheets;
}

function isPngBytes(buf: Uint8Array): boolean {
  return (
    buf.byteLength >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  );
}

async function acquireAndBind(deps: PageSandboxToolsDeps, ctx: ToolCallContext): Promise<{ conn: SandboxConnection; session: PageSessionState | undefined }> {
  const session = await deps.sessions.get(ctx.runId);
  const conn = await deps.sandbox.acquire(ctx.runId, {
    ...(session?.maxIterations ? { maxIterations: session.maxIterations } : {}),
  });
  if (session && JSON.stringify(session.endpoint) !== JSON.stringify(conn.endpoint)) {
    const updated = await deps.sessions.update(ctx.runId, (cur) => ({ ...cur, endpoint: conn.endpoint }));
    return { conn, session: updated };
  }
  return { conn, session };
}

function mapSandboxError(e: unknown): never {
  if (e instanceof SandboxTransportError) {
    throw new ToolError(e.code, e.message);
  }
  throw e;
}

/** Built-in tools executed on the `tools-sandbox` worker queue (`systemOnly: true`). */
export function pageSandboxTools(deps: PageSandboxToolsDeps): ToolHandler[] {
  const maxInputBytes = deps.maxInputBytes ?? DEFAULT_MAX_INPUT_BYTES;
  const doFetch = deps.fetch ?? fetch;
  const readLocal = deps.readLocalFile ?? ((p: string) => fs.readFile(p));

  const readSpaceText = async (runId: string, spacePath: string, budgetLeft: number): Promise<string> => {
    const first = await deps.space.call<{ text: string; total: number; truncated: boolean }>(runId, "POST", "/v1/files/read", {
      path: spacePath,
      offset: 0,
      length: Math.min(262_144, Math.max(1, budgetLeft)),
    });
    if (first.total > budgetLeft) {
      throw new ToolError("too_large", `input ${spacePath} (${first.total} bytes) exceeds session data limit (${maxInputBytes} bytes)`);
    }
    if (!first.truncated) return first.text;
    let out = first.text;
    let offset = out.length;
    while (offset < first.total) {
      const chunk = await deps.space.call<{ text: string; truncated: boolean }>(runId, "POST", "/v1/files/read", {
        path: spacePath,
        offset,
        length: Math.min(262_144, first.total - offset),
      });
      if (!chunk.text) break;
      out += chunk.text;
      offset += chunk.text.length;
    }
    return out;
  };

  const readSpaceBinary = async (runId: string, spacePath: string, budgetLeft: number, signal: AbortSignal): Promise<Uint8Array> => {
    const { url } = await deps.space.call<{ url: string }>(runId, "POST", "/v1/files/download-url", { path: spacePath });
    const res = await doFetch(url, { signal });
    if (!res.ok) throw new ToolError("download_failed", `failed to download ${spacePath} (HTTP ${res.status})`);
    const contentLen = Number(res.headers.get("content-length") ?? 0);
    if (Number.isFinite(contentLen) && contentLen > budgetLeft) {
      throw new ToolError("too_large", `input ${spacePath} (${contentLen} bytes) exceeds session data limit (${maxInputBytes} bytes)`);
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength > budgetLeft) {
      throw new ToolError("too_large", `input ${spacePath} (${bytes.byteLength} bytes) exceeds session data limit (${maxInputBytes} bytes)`);
    }
    return bytes;
  };

  return [
    // 1. page.load_data@1
    {
      name: "page.load_data",
      async execute(_key, raw, ctx) {
        const parsed = LoadDataInput.safeParse(raw);
        if (!parsed.success) throw new ToolError("invalid_input", parsed.error.issues[0]?.message ?? "invalid load_data input");

        const filesToWrite: Record<string, string> = {};
        const loaded: Record<string, unknown>[] = [];
        let totalBytes = 0;

        for (let i = 0; i < parsed.data.sources.length; i += 1) {
          const src = parsed.data.sources[i]!;
          const refPath = src.path ?? src.artifactRef;
          const budgetLeft = maxInputBytes - totalBytes;
          if (budgetLeft <= 0) {
            throw new ToolError("too_large", `cumulative input data exceeds session limit (${maxInputBytes} bytes)`);
          }

          const inferredFmt =
            src.format ??
            (refPath?.endsWith(".xlsx")
              ? "xlsx"
              : refPath?.endsWith(".csv")
                ? "csv"
                : refPath?.endsWith(".json")
                  ? "json"
                  : refPath?.endsWith(".html")
                    ? "html"
                    : "text");
          const safeName = safeDataFilename(src.name ?? refPath ?? `inline-${i + 1}`, i);

          if (refPath) {
            ctx.heartbeat({ loading: refPath });
            if (inferredFmt === "xlsx") {
              const bytes = await readSpaceBinary(ctx.runId, refPath, budgetLeft, ctx.signal);
              totalBytes += bytes.byteLength;
              const sheets = await parseXlsxBytes(bytes);
              const json = JSON.stringify(sheets, null, 2);
              if (Buffer.byteLength(json, "utf8") > maxInputBytes) {
                throw new ToolError("too_large", `parsed XLSX ${refPath} exceeds session data limit (${maxInputBytes} bytes)`);
              }
              const sandboxPath = `src/data/${safeName}.json`;
              filesToWrite[sandboxPath] = json;
              const sheetSummaries = Object.entries(sheets).map(([sheet, d]) => ({
                sheet,
                columns: d.columns,
                rowCount: d.rows.length,
                sample: d.rows.slice(0, 3),
              }));
              loaded.push({ source: refPath, sandboxPath, format: "xlsx", bytes: bytes.byteLength, sheets: sheetSummaries });
            } else {
              const text = await readSpaceText(ctx.runId, refPath, budgetLeft);
              const size = Buffer.byteLength(text, "utf8");
              totalBytes += size;
              if (totalBytes > maxInputBytes) {
                throw new ToolError("too_large", `cumulative input data exceeds session limit (${maxInputBytes} bytes)`);
              }
              if (inferredFmt === "csv") {
                const table = parseCsvRows(text);
                const sandboxPath = `src/data/${safeName}.json`;
                filesToWrite[sandboxPath] = JSON.stringify(table.rows, null, 2);
                loaded.push({
                  source: refPath,
                  sandboxPath,
                  format: "csv",
                  bytes: size,
                  columns: table.columns,
                  rowCount: table.rows.length,
                  sample: table.rows.slice(0, 3),
                });
              } else if (inferredFmt === "json") {
                let obj: unknown;
                try {
                  obj = JSON.parse(text);
                } catch {
                  throw new ToolError("invalid_data", `${refPath} is not valid JSON`);
                }
                const sandboxPath = `src/data/${safeName}.json`;
                filesToWrite[sandboxPath] = JSON.stringify(obj, null, 2);
                const rowCount = Array.isArray(obj) ? obj.length : undefined;
                loaded.push({
                  source: refPath,
                  sandboxPath,
                  format: "json",
                  bytes: size,
                  ...(rowCount !== undefined ? { rowCount, sample: (obj as unknown[]).slice(0, 3) } : { keys: obj && typeof obj === "object" ? Object.keys(obj as object).slice(0, 30) : [] }),
                });
              } else {
                // HTML (e.g., revise.artifactRef) or plain text — store as JSON string module so Vite bundles cleanly.
                const sandboxPath = `src/data/${safeName}.json`;
                filesToWrite[sandboxPath] = JSON.stringify({ source: refPath, format: inferredFmt, text });
                loaded.push({
                  source: refPath,
                  sandboxPath,
                  format: inferredFmt,
                  bytes: size,
                  preview: text.slice(0, 800),
                });
              }
            }
          } else {
            // Inline payload.
            const serialized = typeof src.inline === "string" ? src.inline : JSON.stringify(src.inline ?? null, null, 2);
            const size = Buffer.byteLength(serialized, "utf8");
            totalBytes += size;
            if (totalBytes > maxInputBytes) {
              throw new ToolError("too_large", `inline input data (${totalBytes} bytes) exceeds session limit (${maxInputBytes} bytes)`);
            }
            const sandboxPath = `src/data/${safeName}.json`;
            if (inferredFmt === "csv" && typeof src.inline === "string") {
              const table = parseCsvRows(src.inline);
              filesToWrite[sandboxPath] = JSON.stringify(table.rows, null, 2);
              loaded.push({ source: "inline", sandboxPath, format: "csv", bytes: size, columns: table.columns, rowCount: table.rows.length, sample: table.rows.slice(0, 3) });
            } else {
              filesToWrite[sandboxPath] = typeof src.inline === "string" ? JSON.stringify({ text: src.inline }) : serialized;
              loaded.push({
                source: "inline",
                sandboxPath,
                format: "json",
                bytes: size,
                ...(Array.isArray(src.inline) ? { rowCount: src.inline.length, sample: src.inline.slice(0, 3) } : {}),
              });
            }
          }
        }

        const { conn } = await acquireAndBind(deps, ctx);
        try {
          await conn.request("POST", "/files", { files: filesToWrite });
        } catch (e) {
          mapSandboxError(e);
        }

        return { untrusted: true as const, totalBytes, loaded };
      },
    },

    // 2. page.write_files@1
    {
      name: "page.write_files",
      async execute(_key, raw, ctx) {
        const parsed = WriteFilesInput.safeParse(raw);
        if (!parsed.success) throw new ToolError("invalid_input", parsed.error.issues[0]?.message ?? "invalid write_files input");

        let planPath: string | undefined;
        let session = await deps.sessions.get(ctx.runId);

        if (parsed.data.plan) {
          const plan = parsed.data.plan;
          const saved = await deps.space.call<ArtifactCard>(ctx.runId, "POST", "/v1/artifacts", {
            name: "plan.json",
            title: `План страницы: ${plan.title}`,
            mediaType: "application/json",
            content: JSON.stringify(plan, null, 2),
            sources: session?.dataSources ?? [],
            ...(session?.threadId ? { threadId: session.threadId } : {}),
          });
          planPath = saved.path;
          session =
            (await deps.sessions.update(ctx.runId, (cur) => ({
              ...cur,
              kind: plan.kind,
              title: plan.title,
              planPath: saved.path,
              ...(plan.skillsUsed ? { skillsUsed: plan.skillsUsed } : {}),
            }))) ?? session;
          await publishPageProgress(deps.stream, session, {
            phase: "plan",
            message: `План страницы «${plan.title}» сохранён (${plan.sections.length} секц.)`,
          });
        }

        let written: string[] = [];
        let deleted: string[] = [];
        if (parsed.data.files || parsed.data.delete?.length || parsed.data.reset) {
          const acquired = await acquireAndBind(deps, ctx);
          session = acquired.session ?? session;
          try {
            const res = await acquired.conn.request<{ ok: true; written: string[]; deleted: string[] }>("POST", "/files", {
              ...(parsed.data.files ? { files: parsed.data.files } : {}),
              ...(parsed.data.delete ? { delete: parsed.data.delete } : {}),
              ...(parsed.data.reset ? { reset: parsed.data.reset } : {}),
            });
            written = res.written;
            deleted = res.deleted;
          } catch (e) {
            mapSandboxError(e);
          }
          await publishPageProgress(deps.stream, session, {
            phase: "generate",
            message: `Записано файлов: ${written.length}`,
          });
        }

        return { ok: true, written, deleted, ...(planPath ? { planPath } : {}) };
      },
    },

    // 3. page.build@1
    {
      name: "page.build",
      async execute(_key, _raw, ctx) {
        ctx.heartbeat({ phase: "build" });
        const { conn, session } = await acquireAndBind(deps, ctx);
        let res: {
          ok: boolean;
          code?: string;
          durationMs: number;
          iterations: number;
          maxIterations: number;
          hash?: string;
          files?: string[];
          bytes?: number;
          maxBytes?: number;
          typeErrors: string[];
          log?: string;
          warnings?: string;
        };
        try {
          res = await conn.request("POST", "/build", {});
        } catch (e) {
          mapSandboxError(e);
        }

        if (res.code === "BUNDLE_TOO_LARGE") {
          throw new ToolError("BUNDLE_TOO_LARGE", res.log ?? `bundle size ${res.bytes} exceeds 10 MiB limit`);
        }

        const updated = await deps.sessions.update(ctx.runId, (cur) => ({
          ...cur,
          iterations: res.iterations,
          ...(res.ok && res.hash
            ? {
                lastBuild: {
                  hash: res.hash,
                  bytes: res.bytes ?? 0,
                  durationMs: res.durationMs,
                  typeErrors: res.typeErrors,
                  ...(res.warnings ? { warnings: res.warnings } : {}),
                },
                ...(cur.lastCheck?.hash !== res.hash ? { lastCheck: undefined } : {}),
                ...(cur.lastBehave?.hash !== res.hash ? { lastBehave: undefined } : {}),
                ...(cur.lastReview?.buildHash !== res.hash ? { lastReview: undefined } : {}),
              }
            : {}),
        }));

        await publishPageProgress(deps.stream, updated ?? session, {
          phase: "generate",
          iteration: res.iterations,
          message: res.ok
            ? `Сборка #${res.iterations} завершена (${Math.round((res.bytes ?? 0) / 1024)} КБ)`
            : `Ошибка сборки #${res.iterations}`,
        });

        return {
          ok: res.ok,
          ...(res.code ? { code: res.code } : {}),
          durationMs: res.durationMs,
          iterations: res.iterations,
          maxIterations: res.maxIterations,
          ...(res.hash ? { hash: res.hash } : {}),
          ...(res.bytes !== undefined ? { bytes: res.bytes } : {}),
          typeErrors: res.typeErrors,
          ...(res.log ? { log: res.log } : {}),
          ...(res.warnings ? { warnings: res.warnings } : {}),
        };
      },
    },

    // 4. page.behave@1
    {
      name: "page.behave",
      async execute(_key, raw, ctx) {
        const parsed = BehaveInput.safeParse(raw);
        if (!parsed.success) throw new ToolError("invalid_input", parsed.error.issues[0]?.message ?? "invalid behave input");
        ctx.heartbeat({ phase: "behave" });

        const { conn, session } = await acquireAndBind(deps, ctx);
        const effectiveKind = parsed.data.kind ?? session?.kind;
        await publishPageProgress(deps.stream, session, {
          phase: "behavior",
          message: `Проверка сценариев взаимодействия (${parsed.data.scenarios.length})`,
        });

        let res: {
          hash: string;
          pass: boolean;
          totalDurationMs: number;
          scenarios: {
            name: string;
            pass: boolean;
            stepsCompleted: number;
            totalSteps: number;
            durationMs: number;
            error?: string;
            failedStepIndex?: number;
            issues: unknown[];
            consoleErrors: unknown[];
            runtime: unknown[];
            screenshot?: string;
          }[];
        };
        try {
          res = await conn.request("POST", "/behave", {
            ...(effectiveKind ? { kind: effectiveKind } : {}),
            scenarios: parsed.data.scenarios,
          });
        } catch (e) {
          mapSandboxError(e);
        }

        const scenariosOut = [];
        for (let i = 0; i < res.scenarios.length; i += 1) {
          const sc = res.scenarios[i]!;
          let screenshotRef: string | undefined;
          if (sc.screenshot) {
            try {
              const bytes = await readLocal(sc.screenshot);
              screenshotRef = `blob://page-sessions/${encodeURIComponent(ctx.runId)}/${res.hash.slice(0, 16)}/behave-${i + 1}.png`;
              await deps.blobs.putBytes(screenshotRef, bytes, "image/png");
            } catch {
              // ignore if screenshot file couldn't be read
            }
          }
          scenariosOut.push({
            name: sc.name,
            pass: sc.pass,
            stepsCompleted: sc.stepsCompleted,
            totalSteps: sc.totalSteps,
            durationMs: sc.durationMs,
            ...(sc.error ? { error: sc.error } : {}),
            ...(sc.failedStepIndex !== undefined ? { failedStepIndex: sc.failedStepIndex } : {}),
            issues: sc.issues.slice(0, 20),
            consoleErrors: sc.consoleErrors.slice(0, 10),
            runtime: sc.runtime.slice(0, 10),
            ...(screenshotRef ? { screenshotRef } : {}),
          });
        }

        const failed = scenariosOut.filter((s) => !s.pass).length;
        const summary = { hash: res.hash, pass: res.pass, totalDurationMs: res.totalDurationMs, scenarios: scenariosOut };
        await deps.sessions.update(ctx.runId, (cur) => ({
          ...cur,
          lastBehave: {
            hash: res.hash,
            pass: res.pass,
            scenarios: scenariosOut.length,
            failed,
            summary,
          },
        }));

        return summary;
      },
    },

    // 5. page.check@1
    {
      name: "page.check",
      async execute(_key, raw, ctx) {
        const parsed = CheckInput.safeParse(raw ?? {});
        if (!parsed.success) throw new ToolError("invalid_input", parsed.error.issues[0]?.message ?? "invalid check input");
        ctx.heartbeat({ phase: "check" });

        const { conn, session } = await acquireAndBind(deps, ctx);
        const effectiveKind = parsed.data.kind ?? session?.kind;

        let res: {
          hash: string;
          pass: boolean;
          errors: number;
          warnings: number;
          interactiveControls: number;
          staticIssues: unknown[];
          print: { pass: boolean; issues: unknown[] };
          results: {
            viewport: string;
            width: number;
            height: number;
            pass: boolean;
            errors: number;
            warnings: number;
            interactiveControls: number;
            issues: unknown[];
            consoleErrors: unknown[];
            runtime: unknown[];
            axe: unknown[];
            screenshot?: string;
            annotated?: string;
            fatal?: string;
            skipped?: string;
          }[];
        };
        try {
          res = await conn.request("POST", "/check", {
            ...(effectiveKind ? { kind: effectiveKind } : {}),
            ...(parsed.data.viewports ? { viewports: parsed.data.viewports } : {}),
          });
        } catch (e) {
          mapSandboxError(e);
        }

        const screenshots: PageScreenshotRef[] = [];
        const viewportsOut = [];
        let thumbnailDataUri: string | undefined;

        for (const r of res.results) {
          let blobRef: string | undefined;
          let annotatedBlobRef: string | undefined;
          if (r.screenshot) {
            try {
              const bytes = await readLocal(r.screenshot);
              blobRef = `blob://page-sessions/${encodeURIComponent(ctx.runId)}/${res.hash.slice(0, 16)}/${r.viewport}.png`;
              await deps.blobs.putBytes(blobRef, bytes, "image/png");
              // Use a compact raster thumbnail (<= 512 KB PNG data URI) for durable page.progress.
              if (
                !thumbnailDataUri &&
                (r.viewport === "desktop" || r.viewport === "deck" || r.viewport === "mobile") &&
                bytes.byteLength <= MAX_THUMBNAIL_BYTES &&
                isPngBytes(bytes)
              ) {
                thumbnailDataUri = `data:image/png;base64,${Buffer.from(bytes).toString("base64")}`;
              }
            } catch {
              // ignore unreadable screenshot
            }
          }
          if (r.annotated) {
            try {
              const bytes = await readLocal(r.annotated);
              annotatedBlobRef = `blob://page-sessions/${encodeURIComponent(ctx.runId)}/${res.hash.slice(0, 16)}/${r.viewport}.annotated.png`;
              await deps.blobs.putBytes(annotatedBlobRef, bytes, "image/png");
            } catch {
              // ignore unreadable annotated screenshot
            }
          }
          if (blobRef) {
            screenshots.push({ viewport: r.viewport, blobRef, ...(annotatedBlobRef ? { annotatedBlobRef } : {}) });
          }
          viewportsOut.push({
            viewport: r.viewport,
            width: r.width,
            height: r.height,
            pass: r.pass,
            errors: r.errors,
            warnings: r.warnings,
            issues: r.issues.slice(0, 30),
            consoleErrors: r.consoleErrors.slice(0, 10),
            runtime: r.runtime.slice(0, 10),
            axe: r.axe.slice(0, 15),
            ...(blobRef ? { screenshotRef: blobRef } : {}),
            ...(annotatedBlobRef ? { annotatedRef: annotatedBlobRef } : {}),
            ...(r.fatal ? { fatal: r.fatal } : {}),
            ...(r.skipped ? { skipped: r.skipped } : {}),
          });
        }

        const summary = {
          hash: res.hash,
          pass: res.pass,
          errors: res.errors,
          warnings: res.warnings,
          interactiveControls: res.interactiveControls,
          staticIssues: res.staticIssues,
          print: res.print,
          screenshots,
          results: viewportsOut,
        };

        const updated = await deps.sessions.update(ctx.runId, (cur) => ({
          ...cur,
          ...(effectiveKind ? { kind: effectiveKind } : {}),
          lastCheck: {
            hash: res.hash,
            pass: res.pass,
            errors: res.errors,
            warnings: res.warnings,
            interactiveControls: res.interactiveControls,
            screenshots,
            summary,
          },
        }));

        await publishPageProgress(deps.stream, updated ?? session, {
          phase: "check",
          checks: { errors: res.errors, warnings: res.warnings },
          message: res.pass ? "Детерминированные проверки пройдены" : `Найдено ошибок вёрстки/проверок: ${res.errors}`,
          ...(thumbnailDataUri ? { thumbnail: thumbnailDataUri } : {}),
        });

        return summary;
      },
    },

    // 6. page.snapshot@1
    {
      name: "page.snapshot",
      async execute(_key, raw, ctx) {
        const parsed = SnapshotInput.safeParse(raw);
        if (!parsed.success) throw new ToolError("invalid_input", parsed.error.issues[0]?.message ?? "invalid snapshot input");
        ctx.heartbeat({ phase: "snapshot" });

        const { conn, session } = await acquireAndBind(deps, ctx);
        const effectiveKind: PageKind | undefined = parsed.data.kind ?? session?.kind;

        let snap: {
          ok: true;
          status: "passed" | "passed_with_warnings" | "best_effort";
          htmlPath: string;
          hash: string;
          sha256: string;
          bytes: number;
          iterations: number;
          electron: string;
          chromium: string;
          createdAt: string;
          gates: Record<string, unknown>;
        };
        try {
          snap = await conn.request("POST", "/snapshot", {
            force: parsed.data.force === true,
            ...(effectiveKind ? { kind: effectiveKind } : {}),
          });
        } catch (e) {
          mapSandboxError(e);
        }

        const htmlBuf = await readLocal(snap.htmlPath);
        const html = htmlBuf.toString("utf8");
        const sources = parsed.data.sources ?? session?.dataSources ?? [];
        const skillsUsed = parsed.data.skillsUsed ?? session?.skillsUsed ?? [];

        const htmlArtifact = await deps.space.call<ArtifactCard>(ctx.runId, "POST", "/v1/artifacts", {
          name: `${parsed.data.slug}.html`,
          title: parsed.data.title,
          mediaType: "text/html",
          content: html,
          sources,
          ...(session?.threadId ? { threadId: session.threadId } : {}),
        });

        const qualityReport = {
          manifest: {
            buildHash: snap.hash,
            sha256: snap.sha256,
            electron: snap.electron,
            chromium: snap.chromium,
            iterations: snap.iterations,
            status: snap.status,
            kind: effectiveKind ?? "report",
            skillsUsed,
            ...(session?.planPath ? { planPath: session.planPath } : {}),
            createdAt: snap.createdAt,
            gates: snap.gates,
          },
          build: session?.lastBuild ?? {
            durationMs: 0,
            bytes: snap.bytes,
            typeErrors: [],
          },
          checks: session?.lastCheck?.summary ?? null,
          behave: session?.lastBehave?.summary ?? null,
          visual: session?.lastReview ?? null,
        };

        const reportArtifact = await deps.space.call<ArtifactCard>(ctx.runId, "POST", "/v1/artifacts", {
          name: `${parsed.data.slug}.report.json`,
          title: `${parsed.data.title} — отчёт качества`,
          mediaType: "application/json",
          content: JSON.stringify(qualityReport, null, 2),
          sources: [htmlArtifact.path, ...sources],
          ...(session?.threadId ? { threadId: session.threadId } : {}),
        });

        const updated = await deps.sessions.update(ctx.runId, (cur) => ({
          ...cur,
          ...(effectiveKind ? { kind: effectiveKind } : {}),
          lastSnapshot: {
            status: snap.status,
            artifactPath: htmlArtifact.path,
            reportPath: reportArtifact.path,
            title: parsed.data.title,
            mediaType: "text/html",
            sha256: snap.sha256,
            buildHash: snap.hash,
            electron: snap.electron,
            chromium: snap.chromium,
            bytes: snap.bytes,
            iterations: snap.iterations,
            ...(effectiveKind ? { kind: effectiveKind } : {}),
            ...(cur.planPath ? { planPath: cur.planPath } : {}),
            skillsUsed,
          },
        }));

        await publishPageProgress(deps.stream, updated ?? session, {
          phase: "snapshot",
          iteration: snap.iterations,
          message: `Страница «${parsed.data.title}» сохранена (${snap.status})`,
        });

        return {
          status: snap.status,
          artifact: {
            path: htmlArtifact.path,
            title: parsed.data.title,
            mediaType: "text/html",
            sha256: snap.sha256,
            bytes: snap.bytes,
            electron: snap.electron,
          },
          report: {
            path: reportArtifact.path,
          },
          iterations: snap.iterations,
          electron: snap.electron,
          chromium: snap.chromium,
        };
      },
    },
  ];
}

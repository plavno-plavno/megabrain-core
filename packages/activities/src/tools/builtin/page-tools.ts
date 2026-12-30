import { inspectProject, searchProject, revisionOf } from "./page-project.js";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { ArtifactCard } from "@megabrain/contracts";
import type { PageKind } from "@megabrain/page-skills";
import { parseCsvRows, parseXlsxBytes } from "@megabrain/space";
import { z } from "zod";
import type { BlobStore } from "../../blob/store.js";
import type { SpaceClient } from "../space.js";
import { applyPageEdits, PageEdit, readSource } from "./page-edits.js";
import { ToolError, type ToolCallContext, type ToolHandler } from "../types.js";
import {
  SandboxTransportError,
  type SandboxConnection,
  type SandboxManager,
} from "./page-sandbox-manager.js";
import {
  publishPageProgress,
  type PageDraft,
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
  acceptanceCriteria: z.array(z.string().trim().min(1).max(400)).min(1).max(16).optional(),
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

// Reject the whole batch before the sandbox can invalidate the last successful build.
const editablePath = z.string().regex(/^src\/(?!main\.tsx$|kit(?:\/|$))[A-Za-z0-9_./-]+\.(tsx|ts|jsx|js|css|json|svg|png|jpg|jpeg|webp|woff2)$/)
  .refine(path => !path.includes("..") && !path.split("/").some(part => !part || part === "."));

function draftHint(files: Record<string, unknown> = {}) {
  const paths = Object.keys(files).filter(k => typeof files[k] === "string").sort().slice(0, 32);
  return "Editable text paths (data): " + JSON.stringify(paths).slice(0, 900) +
    (typeof files["src/App.tsx"] === "string" ? "" : ". Create src/App.tsx using files before reading or editing it.") +
    " Template paths src/main.tsx and src/kit/ are not editable. Use read: {path, offset: 0}.";
}

const WriteFilesInput = z
  .object({
    inspect: z.object({offset:z.number().int().nonnegative().optional()}).optional(),
    search: z.object({text:z.string().min(1).max(256),path:z.string().max(512).optional()}).optional(),
    patch: z.object({revision:z.string().length(64),edits:z.array(PageEdit).min(1).max(32)}).optional(),
    files: z.record(z.string(), z.union([z.string(), z.object({ base64: z.string() })])).optional(),
    delete: z.array(z.string()).optional(),
    reset: z.boolean().optional(),
    edits: z.array(PageEdit).min(1).max(32).optional(),
    read: z.object({
      path: z.string().min(1),
      find: z.string().min(1).max(512).optional(),
      line: z.number().int().positive().optional(),
      offset: z.number().int().nonnegative().default(0),
    }).refine(v => !v.line || (!v.find && !v.offset), "Use line or find with offset").optional(),
    plan: PagePlanSchema.optional(),
  })
  .refine(v => {
    const write = Boolean(v.files || v.delete?.length || v.reset || v.plan);
    return Number(write) + Number(!!v.inspect) + Number(!!v.search) + Number(!!v.patch) + Number(!!v.read) + Number(!!v.edits) === 1;
  }, { message: "Use read or edits alone, or supply files, delete, reset, or plan" });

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

async function nextDraft(store: PageSessionStore, id: string, patch: {
  files?: PageDraft["files"]; delete?: string[]; reset?: boolean;
}): Promise<PageDraft> {
  const previous = patch.reset ? undefined : await store.getDraft(id);
  const files = { ...previous?.files, ...patch.files };
  const deleted = new Set(previous?.deleted);
  for (const key of Object.keys(patch.files ?? {})) deleted.delete(key);
  for (const key of patch.delete ?? []) {
    delete files[key];
    deleted.add(key);
  }
  const draft = { files, deleted: [...deleted] };
  if (Buffer.byteLength(JSON.stringify(draft)) > 16 * 1024 * 1024) {
    throw new ToolError("too_large", "Editable project exceeds the draft limit of 16 MiB");
  }
  return draft;
}

async function acquireAndBind(deps: PageSandboxToolsDeps, ctx: ToolCallContext): Promise<{ conn: SandboxConnection; session: PageSessionState | undefined }> {
  const session = await deps.sessions.get(ctx.runId);
  const conn = await deps.sandbox.acquire(ctx.runId, {
    ...(session?.maxIterations ? { maxIterations: session.maxIterations } : {}),
  });
  if (session && JSON.stringify(session.endpoint) !== JSON.stringify(conn.endpoint)) {
    const draft = await deps.sessions.getDraft(ctx.runId);
    if (session.resumedFrom && !draft) throw new ToolError("draft_unavailable", "Срок хранения черновика истёк");
    if (draft) {
      await conn.request("POST", "/files", { files: draft.files, delete: draft.deleted });
    }
    const updated = await deps.sessions.update(ctx.runId, (cur) => ({
      ...(cur.endpoint ? { ...invalidateBuild(cur), checkpoint: undefined } : cur), endpoint: conn.endpoint,
    }));
    return { conn, session: updated };
  }
  return { conn, session };
}

function currentKind(session: PageSessionState | undefined, kind?: PageKind): PageKind | undefined {
  const expected = session?.requestedKind ?? session?.kind;
  if (kind && expected && expected !== kind) throw new ToolError("invalid_input", `This page is a ${expected}, not a ${kind}`);
  return expected ?? kind;
}

function assertWritable(session?: PageSessionState): void {
  if (session && session.iterations >= session.maxIterations) {
    throw new ToolError("MAX_ITERATIONS_EXCEEDED", "Лимит сборок исчерпан. Текущая версия сохранена. Для проверки используй page.behave и page.review без изменения файлов.");
  }
}

function previousFindings(cur: PageSessionState) {
  return cur.lastReview?.issues.length ? cur.lastReview : cur.previousReview;
}

function invalidateBuild(cur: PageSessionState): PageSessionState {
  return {
    ...cur,
    previousReview: previousFindings(cur),
    lastBuild: undefined,
    lastReview: undefined,
    lastCheck: undefined,
    lastBehave: undefined,
    lastSnapshot: undefined,
  };
}

function progressImage(value?: string) {
  if (!value || value.length > 700_000 || !/^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]+=*$/.test(value)) return {};
  return Buffer.byteLength(value.slice(23), "base64") <= MAX_THUMBNAIL_BYTES ? { thumbnail: value } : {};
}

async function restoreChecked(deps: PageSandboxToolsDeps, conn: SandboxConnection, session: PageSessionState) {
  const build = session.checkpoint;
  const draft = await deps.sessions.getDraft(session.runId, "checked");
  if (!build || !draft) throw new ToolError("GATE_NOT_MET", "No technically checked version available");
  const restored = await conn.request<{ hash: string; thumbnail?: string }>("POST", "/restore", { hash: build.hash }).catch(mapSandboxError);
  if (restored.hash !== build.hash) throw new ToolError("GATE_NOT_MET", "Checkpoint mismatch");
  await deps.sessions.saveDraft(session.runId, draft);
  await deps.sessions.update(session.runId, cur => ({
    ...invalidateBuild(cur), lastBuild: build, lastFailure: undefined,
  }));
  await publishPageProgress(deps.stream, session, {
    phase: "generate", ...progressImage(restored.thumbnail), message: "Восстановлена последняя версия без технических ошибок. Проверки нужно повторить.",
  });
  return {
    ok: true, restored: true, hash: build.hash, iterations: session.iterations, maxIterations: session.maxIterations,
    buildsRemaining: session.maxIterations - session.iterations, nextAction: "Повтори page.check, сценарии и page.review на восстановленной версии.",
  };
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
  const readLocal = (conn: SandboxConnection, p: string) =>
    (deps.readLocalFile ?? conn.readOutput ?? fs.readFile)(p);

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

        const current = await deps.sessions.get(ctx.runId);
        assertWritable(current);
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
          const draft = await nextDraft(deps.sessions, ctx.runId, { files: filesToWrite });
          await conn.request("POST", "/files", { files: filesToWrite });
          await deps.sessions.saveDraft(ctx.runId, draft);
          if (Object.keys(filesToWrite).length) await deps.sessions.update(ctx.runId, invalidateBuild);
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
        if (!parsed.success) {
          const draft = await deps.sessions.getDraft(ctx.runId);
          throw new ToolError("invalid_input", parsed.error.issues[0]?.message + ". " + draftHint(draft?.files));
        }
        for (const path of [...Object.keys(parsed.data.files ?? {}), ...(parsed.data.delete ?? [])]) {
          if (!editablePath.safeParse(path).success) {
            throw new ToolError("invalid_input", "Use editable source paths under src/, e.g. src/App.tsx. No writes applied. Keep src/main.tsx and src/kit/ unchanged.");
          }
        }

        let planPath: string | undefined;
        let session = await deps.sessions.get(ctx.runId);

        if (parsed.data.inspect) return inspectProject(session, await deps.sessions.getDraft(ctx.runId), parsed.data.inspect.offset);
        if (parsed.data.search) return searchProject(await deps.sessions.getDraft(ctx.runId), parsed.data.search.text, parsed.data.search.path);
        if (parsed.data.read) {
          const { path } = parsed.data.read;
          const draft = await deps.sessions.getDraft(ctx.runId);
          const text = draft?.files[path];
          if (!session || typeof text !== "string") throw new ToolError("invalid_input", draftHint(draft?.files));
          return { path, ...readSource(text, parsed.data.read) };
        }
        assertWritable(session);
        if (parsed.data.plan) {
          const plan = parsed.data.plan;
          currentKind(session, plan.kind);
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
              plan: { acceptanceCriteria: plan.acceptanceCriteria ?? plan.sections.map((s) => s.title), scenarios: plan.scenarios ?? [] },
              lastReview: undefined,
              ...(plan.skillsUsed ? { skillsUsed: plan.skillsUsed } : {}),
            }))) ?? session;
          await publishPageProgress(deps.stream, session, {
            phase: "plan",
            plan: { title: plan.title, sections: plan.sections.map(section => section.title) },
            message: `План страницы «${plan.title}» сохранён (${plan.sections.length} секц.)`,
          });
        }

        let written: string[] = [];
        let deleted: string[] = [];
        const edits = parsed.data.patch?.edits ?? parsed.data.edits;
        const previous = !parsed.data.reset && (edits || parsed.data.files)
          ? await deps.sessions.getDraft(ctx.runId) : undefined;
        if (parsed.data.patch && parsed.data.patch.revision !== revisionOf(previous)) {
          throw new ToolError("stale_revision", "Draft changed. Refresh with page.inspect or page.search. No writes applied.");
        }
        const patch = edits ? applyPageEdits(previous, edits) : undefined;
        const supplied = patch?.files ?? parsed.data.files;
        // A model may resend unchanged modules. Do not discard checks or charge a rebuild for them.
        const files = supplied && Object.fromEntries(Object.entries(supplied).filter(([path, content]) => {
          const old = previous?.files[path];
          return typeof content === "string" ? old !== content
            : typeof old !== "object" || old.base64 !== content.base64;
        }));
        if ((files && Object.keys(files).length) || parsed.data.delete?.length || parsed.data.reset) {
          if (parsed.data.reset && (session?.iterations || session?.resumedFrom)) {
            throw new ToolError("invalid_input", "Use files and delete to revise the page within its existing build budget");
          }
          const acquired = await acquireAndBind(deps, ctx);
          session = acquired.session ?? session;
          try {
            const draft = await nextDraft(deps.sessions, ctx.runId, { ...parsed.data, files });
            const res = await acquired.conn.request<{ ok: true; written: string[]; deleted: string[] }>("POST", "/files", {
              ...(files ? { files } : {}),
              ...(parsed.data.delete ? { delete: parsed.data.delete } : {}),
              ...(parsed.data.reset ? { reset: parsed.data.reset } : {}),
            });
            await deps.sessions.update(ctx.runId, invalidateBuild);
            await deps.sessions.saveDraft(ctx.runId, draft);
            written = res.written;
            deleted = res.deleted;
          } catch (e) {
            mapSandboxError(e);
          }
          await publishPageProgress(deps.stream, session, {
            phase: "generate",
            message: patch ? patch.changes.map(({ path, firstLine, lastLine, replacementLines }) =>
              `Правка ${path} · строки ${firstLine}–${lastLine} → ${replacementLines}`).join("\n") :
              `Обновлено файлов: ${written.length}. ${written.slice(0, 8).join(", ")}`.slice(0, 500),
          });
        }

        return { ok: true, written, deleted, ...(patch ? { changes: patch.changes } : {}), ...(planPath ? { planPath } : {}) };
      },
    },

    // 3. page.build@1
    {
      name: "page.build",
      async execute(_key, raw, ctx) {
        const options = z.object({ restore: z.boolean().optional() }).safeParse(raw ?? {});
        if (!options.success) throw new ToolError("invalid_input", "Expected {restore?:boolean}");
        ctx.heartbeat({ phase: "build" });
        const { conn, session } = await acquireAndBind(deps, ctx);
        if (!session?.planPath) throw new ToolError("GATE_NOT_MET", "Save a plan with acceptance criteria before building");
        if (options.data.restore) return restoreChecked(deps, conn, session);
        assertWritable(session);
        if (session.lastBuild && !session.lastBuild.typeErrors.length) {
          return { ...session.lastBuild, ok: true, reused: true, iterations: session.iterations, maxIterations: session.maxIterations,
            buildsRemaining: session.maxIterations - session.iterations };
        }
        let res: {
          ok: boolean;
          code?: string;
          durationMs: number;
          iterations: number;
          maxIterations: number;
          hash?: string;
          files?: string[];
          thumbnail?: string;
          bytes?: number;
          maxBytes?: number;
          typeErrors: string[];
          log?: string;
          warnings?: string;
        };
        try {
          await publishPageProgress(deps.stream, session, {
            phase: "generate", iteration: session.iterations + 1, message: `Сборка №${session.iterations + 1}. Проверка TypeScript и упаковка HTML`,
          });
          res = await conn.request("POST", "/build", { kind: session.kind });
        } catch (e) {
          mapSandboxError(e);
        }

        const updated = await deps.sessions.update(ctx.runId, (cur) => ({
          ...invalidateBuild(cur),
          iterations: Math.max(cur.iterations + 1, res.iterations),
          lastFailure: res.typeErrors[0] ?? (!res.ok ? res.log?.slice(-400) ?? "Build failed" : undefined),
          ...(res.ok && res.hash
            ? {
                lastBuild: {
                  hash: res.hash,
                  bytes: res.bytes ?? 0,
                  durationMs: res.durationMs,
                  typeErrors: res.typeErrors,
                  ...(res.warnings ? { warnings: res.warnings } : {}),
                },
              }
            : {}),
        }));

        const iteration = updated?.iterations ?? session.iterations + 1;
        const buildsRemaining = Math.max(0, session.maxIterations - iteration);
        await publishPageProgress(deps.stream, updated ?? session, {
          phase: "generate",
          iteration,
          ...(res.ok && !res.typeErrors.length ? progressImage(res.thumbnail) : {}),
          message: res.ok && !res.typeErrors.length
            ? `Сборка #${iteration} завершена (${Math.round((res.bytes ?? 0) / 1024)} КБ)`
            : `Ошибка сборки #${iteration}`,
        });

        if (!res.ok || res.typeErrors.length) {
          if (!buildsRemaining && updated?.checkpoint) {
            return { ...await restoreChecked(deps, conn, updated), failedAttempt: res.typeErrors[0] ?? res.code ?? "BUILD_FAILED" };
          }
          if (res.code === "BUNDLE_TOO_LARGE") {
            throw new ToolError("BUNDLE_TOO_LARGE", res.log ?? `bundle size ${res.bytes} exceeds 10 MiB limit`);
          }
        }
        return {
          ok: res.ok && !res.typeErrors.length,
          buildsRemaining,
          canRestore: !!updated?.checkpoint,
          ...(res.code ? { code: res.code } : {}),
          durationMs: res.durationMs,
          iterations: iteration,
          maxIterations: session.maxIterations,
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
        const effectiveKind = currentKind(session, parsed.data.kind);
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
            hoverProof?: { path: string; hoverStep: number; assertStep: number };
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
        let hoverThumbnail: string | undefined;
        const hoverProofs: { scenario: number; hoverStep: number; assertStep: number; blobRef: string }[] = [];
        for (let i = 0; i < res.scenarios.length; i += 1) {
          const sc = res.scenarios[i]!;
          if (res.pass && sc.pass && sc.hoverProof && hoverProofs.length < 4) {
            const { path, hoverStep, assertStep } = sc.hoverProof;
            const bytes = await readLocal(conn, path);
            const digest = createHash("sha256").update(bytes).digest("hex");
            const blobRef = `blob://page-sessions/${encodeURIComponent(ctx.runId)}/${res.hash.slice(0, 16)}/hover-${digest}.png`;
            await deps.blobs.putBytes(blobRef, bytes, "image/png");
            if (!hoverThumbnail && bytes.byteLength <= MAX_THUMBNAIL_BYTES && isPngBytes(bytes)) {
              hoverThumbnail = `data:image/png;base64,${Buffer.from(bytes).toString("base64")}`;
            }
            hoverProofs.push({ scenario: i + 1, hoverStep: hoverStep + 1, assertStep: assertStep + 1, blobRef });
          }
          let screenshotRef: string | undefined;
          if (sc.screenshot) {
            try {
              const bytes = await readLocal(conn, sc.screenshot);
              screenshotRef = `blob://page-sessions/${encodeURIComponent(ctx.runId)}/${res.hash.slice(0, 16)}/behave-${i + 1}.png`;
              await deps.blobs.putBytes(screenshotRef, bytes, "image/png");
            } catch {
              // ignore if screenshot file couldn't be read
            }
          }
          scenariosOut.push({
            name: sc.name,
            pass: sc.pass,
            // Record the actual actions and verified expectations, not just the scenario name.
            steps: parsed.data.scenarios[i]?.steps.map(({ action, selector, position, offsetX, offsetY, key, text, value, expect }) => ({
              action, selector, position, offsetX, offsetY, key, text, value, expect,
            })),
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

        const failure = scenariosOut.find((s) => !s.pass)?.error;
        const failed = scenariosOut.filter((s) => !s.pass).length;
        const summary = {
          hash: res.hash,
          pass: res.pass,
          ...(failure ? { firstFailure: failure.slice(0, 800) } : {}),
          ...(!res.pass ? {
            nextAction: scenariosOut.some(s => s.runtime.length || s.consoleErrors.length)
              ? "Проверь ошибки страницы и сделай точечные edits при подтверждённом дефекте."
              : "Сверь селектор, координаты и ожидаемое значение с исходником через read. Если ошибка в тесте, повтори полный набор page.behave с тем же hash. Не меняй страницу под тест.",
            buildsRemaining: session ? session.maxIterations - session.iterations : undefined,
          } : {}),
          totalDurationMs: res.totalDurationMs,
          hoverScreenshots: hoverProofs.length,
          scenarios: scenariosOut,
        };
        // Preserve every scenario for the reviewer, even when layout diagnostics overflow the tool output budget.
        const evidence = scenariosOut.map(({ name, pass, steps }) => ({
          name,
          pass,
          steps: steps?.map((step) => JSON.stringify(step).slice(0, 320)),
        }));
        await deps.sessions.update(ctx.runId, (cur) => ({
          ...cur,
          previousReview: previousFindings(cur),
          lastReview: undefined,
          lastFailure: failure,
          lastBehave: {
            hash: res.hash,
            pass: res.pass,
            scenarios: scenariosOut.length,
            failed,
            hoverProofs,
            evidence,
            summary,
          },
        }));

        await publishPageProgress(deps.stream, session, {
          phase: "behavior",
          behavior: { passed: scenariosOut.length - failed, total: scenariosOut.length },
          ...(hoverThumbnail ? { thumbnail: hoverThumbnail } : {}),
          message: [
            `Пройдено сценариев: ${scenariosOut.length - failed}/${scenariosOut.length}. Снимков при наведении: ${hoverProofs.length}.`,
            ...scenariosOut.map((s) => `${s.pass ? "✓" : "✗"} ${s.name} · ${s.stepsCompleted}/${s.totalSteps}`),
          ].join("\n").slice(0, 500),
        });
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
        const effectiveKind = currentKind(session, parsed.data.kind);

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
            visibleText?: string;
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
            thumbnail?: string;
            annotated?: string;
            fatal?: string;
            skipped?: string;
          }[];
        };
        try {
          await publishPageProgress(deps.stream, session, {
            phase: "check", message: "Проверяю запуск, вёрстку на разных экранах и доступность",
          });
          res = await conn.request("POST", "/check", {
            ...(effectiveKind ? { kind: effectiveKind } : {}),
            ...(parsed.data.viewports ? { viewports: parsed.data.viewports } : {}),
          });
        } catch (e) {
          if (e instanceof SandboxTransportError && e.status === 409 && /nothing built yet/i.test(e.message)) {
            await deps.sessions.update(ctx.runId, invalidateBuild);
            throw new ToolError("HTTP_409", "Sandbox has no current build. Call page.build before another check.");
          }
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
              const bytes = await readLocal(conn, r.screenshot);
              const ref = `blob://page-sessions/${encodeURIComponent(ctx.runId)}/${res.hash.slice(0, 16)}/${r.viewport}.png`;
              await deps.blobs.putBytes(ref, bytes, "image/png");
              blobRef = ref;
              if (r.thumbnail && (r.viewport === "desktop" || r.viewport === "deck")) {
                const jpeg = await readLocal(conn, r.thumbnail);
                if (jpeg.byteLength <= MAX_THUMBNAIL_BYTES && jpeg[0] === 255 && jpeg[1] === 216 && jpeg[2] === 255) {
                  thumbnailDataUri = `data:image/jpeg;base64,${Buffer.from(jpeg).toString("base64")}`;
                }
              }
              if (
                (!thumbnailDataUri || r.viewport === "desktop" || r.viewport === "deck") &&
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
              const bytes = await readLocal(conn, r.annotated);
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
            // Keep blocking errors ahead of repeated warnings in the bounded report.
            issues: [...r.issues].sort((a, b) =>
              Number((b as { severity?: string }).severity === "error") -
              Number((a as { severity?: string }).severity === "error")).slice(0, 30),
            consoleErrors: r.consoleErrors.slice(0, 10),
            runtime: r.runtime.slice(0, 10),
            axe: r.axe.slice(0, 15),
            ...(blobRef ? { screenshotRef: blobRef } : {}),
            ...(annotatedBlobRef ? { annotatedRef: annotatedBlobRef } : {}),
            ...(r.fatal ? { fatal: r.fatal } : {}),
            ...(r.skipped ? { skipped: r.skipped } : {}),
          });
        }

        if (res.pass && (!res.results.length || screenshots.length !== res.results.length)) {
          await deps.sessions.update(ctx.runId, (cur) => ({
            ...cur, lastCheck: undefined, lastReview: undefined, lastFailure: "Нет снимков всех экранов для оценки страницы",
          }));
          throw new ToolError("missing_screenshots", "Retry page.check to capture all viewports for review");
        }
        const runtimeIssues = res.results.flatMap((r) => [
          ...r.runtime.filter((e) => (e as { kind?: string }).kind === "exception"),
          ...r.consoleErrors,
          ...(r.fatal ? [r.fatal] : []),
        ].slice(0, 3).map((error) => ({ viewport: r.viewport, error: JSON.stringify(error).slice(0, 500) })));
        const summary = {
          hash: res.hash,
          pass: res.pass,
          ...(runtimeIssues.length ? { runtimeIssues } : {}),
          errors: res.errors,
          warnings: res.warnings,
          interactiveControls: res.interactiveControls,
          staticIssues: res.staticIssues,
          print: res.print,
          screenshots,
          results: viewportsOut,
        };

        // The client report schema expects counts. Keep detailed diagnostics in the tool response.
        const reportSummary = {
          ...summary,
          results: viewportsOut.map((r) => ({
            ...r,
            consoleErrors: r.consoleErrors.length,
            pageErrors: r.runtime.length,
            axeViolations: r.axe.length,
          })),
        };
        const checked = res.pass && session?.lastBuild?.hash === res.hash && !session.lastBuild.typeErrors.length
          ? await deps.sessions.getDraft(ctx.runId) : undefined;
        if (checked) await deps.sessions.saveDraft(ctx.runId, checked, "checked");
        const updated = await deps.sessions.update(ctx.runId, (cur) => ({
          ...cur,
          ...(checked ? { checkpoint: session?.lastBuild } : {}),
          ...(effectiveKind ? { kind: effectiveKind } : {}),
          previousReview: previousFindings(cur),
          lastReview: undefined,
          lastFailure: res.pass ? undefined : runtimeIssues[0]?.error ?? `Проверка выявила ошибок: ${res.errors}`,
          lastCheck: {
            hash: res.hash,
            visibleText: [...new Set(res.results.map((r) => r.visibleText).filter((s): s is string => Boolean(s)))].slice(0, 3),
            pass: res.pass,
            errors: res.errors,
            warnings: res.warnings,
            interactiveControls: res.interactiveControls,
            screenshots,
            summary: reportSummary,
          },
        }));

        await publishPageProgress(deps.stream, updated ?? session, {
          phase: "check",
          checks: { errors: res.errors, warnings: res.warnings },
          message: [(res.pass ? "Проверки страницы пройдены" : runtimeIssues.length
            ? `Ошибка выполнения на экране ${runtimeIssues[0]!.viewport}. Требуется исправление.`
            : `Найдено ошибок вёрстки/проверок: ${res.errors}`),
            ...res.results.map((r) => `${r.pass ? "✓" : "✗"} ${r.width}×${r.height} · ошибок ${r.errors}, предупреждений ${r.warnings}`),
          ].join("\n").slice(0, 500),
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
        const effectiveKind: PageKind | undefined = currentKind(session, parsed.data.kind);

        const review = session?.lastReview;
        const hash = session?.lastBuild?.hash;
        const check = session?.lastCheck;
        const behave = session?.lastBehave;
        const needsBehavior = Boolean(check?.interactiveControls || ["presentation", "dashboard", "comparison"].includes(effectiveKind ?? ""));
        const cosmeticOnly = parsed.data.force && session && session.iterations >= session.maxIterations &&
          review?.decision === "refine" && review.minScore >= 3;
        if (!session || !hash || session.lastBuild?.typeErrors.length || !check?.pass || check.hash !== hash || check.errors ||
            ((needsBehavior || behave) && (!behave?.pass || behave.hash !== hash || !behave.scenarios || behave.failed)) ||
            review?.buildHash !== hash || !review.briefSatisfied || !review.kindChecksPassed ||
            (!(review.pass && review.decision === "accept") && !cosmeticOnly)) {
          throw new ToolError("GATE_NOT_MET", `Cannot publish. ${session?.lastFailure ?? "Verify this build with page.check, required page.behave, and page.review"}`);
        }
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
          if (e instanceof SandboxTransportError && e.code === "RUNTIME_ERROR") {
            await deps.sessions.update(ctx.runId, (cur) => ({ ...invalidateBuild(cur), checkpoint: undefined, lastFailure: e.message, startupFailure: e.message }));
          }
          mapSandboxError(e);
        }

        if (!snap.ok || snap.hash !== hash || snap.gates?.runtime !== true || (snap.status === "best_effort" && !cosmeticOnly)) {
          throw new ToolError("GATE_NOT_MET", "Current HTML has no matching final runtime check");
        }
        const htmlBuf = await readLocal(conn, snap.htmlPath);
        if (createHash("sha256").update(htmlBuf).digest("hex") !== snap.sha256) {
          throw new ToolError("GATE_NOT_MET", "HTML bytes changed after verification");
        }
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
          status: snap.status,
          title: parsed.data.title,
          kind: effectiveKind,
          iterations: session.iterations,
          maxIterations: session.maxIterations,
          electron: snap.electron,
          manifest: {
            buildHash: snap.hash,
            sha256: snap.sha256,
            electron: snap.electron,
            chromium: snap.chromium,
            iterations: session.iterations,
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
          ...(behave ? { behave: behave.summary } : {}),
          visual: { ...review, findings: review.issues },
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
            iterations: session.iterations,
            ...(effectiveKind ? { kind: effectiveKind } : {}),
            ...(cur.planPath ? { planPath: cur.planPath } : {}),
            skillsUsed,
          },
        }));

        await publishPageProgress(deps.stream, updated ?? session, {
          phase: "snapshot",
          iteration: session.iterations,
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
          iterations: session.iterations,
          electron: snap.electron,
          chromium: snap.chromium,
        };
      },
    },
  ];
}

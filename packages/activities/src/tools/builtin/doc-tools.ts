import { createHash } from "node:crypto";
import {
  DOCX_MEDIA_TYPE,
  SpacePath,
  type ArtifactCard,
  type ArtifactDocMeta,
  type FileEntry,
} from "@megabrain/contracts";
import {
  applyDocPatch,
  compileDocx,
  DocBlueprint,
  DocPatchOp,
  DocxKitError,
  extractBlueprintPlainText,
  parseBlueprint,
  parseDocx,
  type DocBlueprint as DocBlueprintType,
} from "@megabrain/docx-kit";
import { z } from "zod";
import type { SpaceClient } from "../space.js";
import { ToolError, type ToolHandler } from "../types.js";
import { runDocVisualQa, type DocVisualQaOptions } from "./doc-visual-qa.js";

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,80}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

const UserReadableDocPath = SpacePath.refine(
  (p) => !p.startsWith(".derived/"),
  "path must be inside inbox/, docs/, or artifacts/",
);

export const DocCreateInput = z.object({
  blueprint: DocBlueprint,
  slug: z.string().regex(SLUG_RE, "slug must be lowercase alphanumeric/hyphen (1..81 chars)"),
  path: UserReadableDocPath.refine(
    (p) => p.startsWith("docs/") && p.toLowerCase().endsWith(".docx"),
    "optional path must start with docs/ and end with .docx",
  ).optional(),
  sources: z.array(z.string()).max(100).optional(),
  verifyVisual: z.boolean().optional(),
});
export type DocCreateInput = z.infer<typeof DocCreateInput>;

export const DocReadInput = z.object({
  path: UserReadableDocPath,
  versionId: z.string().min(1).max(200).optional(),
});
export type DocReadInput = z.infer<typeof DocReadInput>;

export const DocEditInput = z.object({
  path: UserReadableDocPath,
  ops: z.array(DocPatchOp).min(1).max(200),
  expectedSha256: z.string().regex(SHA256_RE).optional(),
  verifyVisual: z.boolean().optional(),
});
export type DocEditInput = z.infer<typeof DocEditInput>;

export interface DocToolsOptions {
  readonly space: SpaceClient;
  readonly visualQa?: DocVisualQaOptions;
}

export interface DocArtifactOutput {
  readonly path: string;
  readonly title: string;
  readonly mediaType: string;
  readonly doc: ArtifactDocMeta;
}

export interface DocCreateResult {
  readonly path: string;
  readonly title: string;
  readonly sha256: string;
  readonly pageCount?: number;
  readonly wordCount: number;
  readonly sectionsCount: number;
  readonly fidelity: "lossless";
  readonly visualStatus: "passed" | "skipped" | "warnings";
  readonly visualIssues?: readonly string[];
  readonly artifact: DocArtifactOutput;
}

export interface DocReadResult {
  readonly path: string;
  readonly sha256: string;
  readonly fidelity: "lossless" | "imported";
  readonly warnings: readonly string[];
  readonly meta: DocBlueprintType["meta"];
  readonly page: DocBlueprintType["page"];
  readonly headerFooter: DocBlueprintType["headerFooter"];
  readonly theme: DocBlueprintType["theme"];
  readonly blocks: DocBlueprintType["blocks"];
  readonly wordCount: number;
  readonly sectionsCount: number;
  readonly untrusted: true;
}

export interface DocEditResult {
  readonly path: string;
  readonly title: string;
  readonly sha256: string;
  readonly versionId: string;
  readonly appliedOps: number;
  readonly pageCount?: number;
  readonly wordCount: number;
  readonly sectionsCount: number;
  readonly fidelity: "lossless";
  readonly visualStatus: "passed" | "skipped" | "warnings";
  readonly visualIssues?: readonly string[];
  readonly artifact: DocArtifactOutput;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function rethrowDocxError(err: unknown): never {
  if (err instanceof ToolError) throw err;
  if (err instanceof DocxKitError) {
    throw new ToolError(err.code, err.message);
  }
  throw err;
}

/**
 * Deterministic structural validation prior to `.docx` compilation:
 * validates full `DocBlueprint` schema (links, images, table column widths/spans, unique IDs)
 * and ensures the body is non-empty (has visible text or at least one embedded image).
 */
export function validateDocStructure(raw: unknown): DocBlueprintType {
  let bp: DocBlueprintType;
  try {
    bp = parseBlueprint(raw);
  } catch (err) {
    if (err instanceof DocxKitError) {
      throw new ToolError("invalid_input", err.message);
    }
    throw err;
  }

  const bodyBlocks = bp.blocks;
  const hasVisibleBodyContent = bodyBlocks.some((b) => {
    switch (b.type) {
      case "heading":
      case "paragraph":
      case "callout":
      case "blockquote":
        return b.runs.some((r) => r.text.trim().length > 0);
      case "bulletList":
      case "orderedList":
      case "taskList":
        return b.items.some((item) => item.runs.some((r) => r.text.trim().length > 0));
      case "table":
        return b.rows.some((row) => row.cells.some((c) => c.runs.some((r) => r.text.trim().length > 0)));
      case "codeBlock":
        return b.code.trim().length > 0;
      case "image":
        return true;
      case "toc":
      case "pageBreak":
      case "horizontalRule":
        return false;
    }
  });

  if (!hasVisibleBodyContent || extractBlueprintPlainText(bp).trim().length === 0) {
    if (!bodyBlocks.some((b) => b.type === "image")) {
      throw new ToolError("invalid_input", "document body must contain non-empty text or at least one image");
    }
  }
  return bp;
}

/** `doc.create@1` — validates, compiles, runs optional visual QA, and persists a `.docx` to Space. */
export function docCreateTool(deps: DocToolsOptions): ToolHandler {
  return {
    name: "doc.create",
    async execute(_key, rawInput, ctx): Promise<DocCreateResult> {
      const parsed = DocCreateInput.safeParse(rawInput);
      if (!parsed.success) {
        const first = parsed.error.issues[0];
        const where = first?.path.length ? `${first.path.join(".")}: ` : "";
        throw new ToolError("invalid_input", `${where}${first?.message ?? "invalid doc.create input"}`);
      }
      const input = parsed.data;
      const blueprint = validateDocStructure(input.blueprint);

      ctx.heartbeat("doc.create:compile");
      let compiled;
      try {
        compiled = await compileDocx(blueprint);
      } catch (err) {
        rethrowDocxError(err);
      }

      ctx.heartbeat("doc.create:qa");
      const qa =
        input.verifyVisual === false
          ? ({ visualStatus: "skipped" } as const)
          : await runDocVisualQa(compiled.bytes, ctx, deps.visualQa);

      ctx.heartbeat("doc.create:save");
      const b64 = Buffer.from(compiled.bytes).toString("base64");
      let savedPath: string;
      let savedSha256 = compiled.sha256;

      if (input.path) {
        const entry = await deps.space.call<FileEntry>(ctx.runId, "POST", "/v1/files/write", {
          path: input.path,
          ...(ctx.threadId ? { originThreadId: ctx.threadId } : {}),
          content: b64,
          encoding: "base64",
          mediaType: DOCX_MEDIA_TYPE,
          sources: input.sources ?? [],
        });
        savedPath = entry.path;
        savedSha256 = entry.sha256;
      } else {
        const card = await deps.space.call<ArtifactCard>(ctx.runId, "POST", "/v1/artifacts", {
          name: `${input.slug}.docx`,
          title: blueprint.meta.title,
          mediaType: DOCX_MEDIA_TYPE,
          encoding: "base64",
          content: b64,
          sources: input.sources ?? [],
          ...(ctx.threadId ? { threadId: ctx.threadId } : {}),
        });
        savedPath = card.path;
      }

      const docMeta: ArtifactDocMeta = {
        ...(qa.pageCount ? { pageCount: qa.pageCount } : {}),
        wordCount: compiled.wordCount,
        sectionsCount: compiled.sectionsCount,
        fidelity: "lossless",
        visualStatus: qa.visualStatus,
        ...(qa.visualIssues?.length ? { visualIssues: [...qa.visualIssues] } : {}),
      };

      return {
        path: savedPath,
        title: blueprint.meta.title,
        sha256: savedSha256,
        ...(qa.pageCount ? { pageCount: qa.pageCount } : {}),
        wordCount: compiled.wordCount,
        sectionsCount: compiled.sectionsCount,
        fidelity: "lossless",
        visualStatus: qa.visualStatus,
        ...(qa.visualIssues?.length ? { visualIssues: [...qa.visualIssues] } : {}),
        artifact: {
          path: savedPath,
          title: blueprint.meta.title,
          mediaType: DOCX_MEDIA_TYPE,
          doc: docMeta,
        },
      };
    },
  };
}

/** `doc.read@1` — downloads `.docx` from Space respecting grants and parses its structure with `untrusted: true`. */
export function docReadTool(deps: DocToolsOptions): ToolHandler {
  return {
    name: "doc.read",
    async execute(_key, rawInput, ctx): Promise<DocReadResult> {
      const parsed = DocReadInput.safeParse(rawInput);
      if (!parsed.success) {
        const first = parsed.error.issues[0];
        const where = first?.path.length ? `${first.path.join(".")}: ` : "";
        throw new ToolError("invalid_input", `${where}${first?.message ?? "invalid doc.read input"}`);
      }
      const input = parsed.data;
      ctx.heartbeat("doc.read:download");
      const bytes = await deps.space.downloadBinary(ctx.runId, input.path, {
        ...(input.versionId ? { versionId: input.versionId } : {}),
        signal: ctx.signal,
      });

      ctx.heartbeat("doc.read:parse");
      let doc;
      try {
        doc = await parseDocx(bytes);
      } catch (err) {
        rethrowDocxError(err);
      }

      return {
        path: input.path,
        sha256: doc.sha256,
        fidelity: doc.fidelity,
        warnings: [...doc.warnings],
        meta: doc.blueprint.meta,
        page: doc.blueprint.page,
        headerFooter: doc.blueprint.headerFooter,
        theme: doc.blueprint.theme,
        blocks: doc.blueprint.blocks,
        wordCount: doc.wordCount,
        sectionsCount: doc.sectionsCount,
        untrusted: true as const,
      };
    },
  };
}

/** `doc.edit@1` — applies atomic `applyDocPatch` ops and writes a new Space version with `expectedSha256`. */
export function docEditTool(deps: DocToolsOptions): ToolHandler {
  return {
    name: "doc.edit",
    async execute(_key, rawInput, ctx): Promise<DocEditResult> {
      const parsed = DocEditInput.safeParse(rawInput);
      if (!parsed.success) {
        const first = parsed.error.issues[0];
        const where = first?.path.length ? `${first.path.join(".")}: ` : "";
        throw new ToolError("invalid_input", `${where}${first?.message ?? "invalid doc.edit input"}`);
      }
      const input = parsed.data;
      ctx.heartbeat("doc.edit:download");
      const currentBytes = await deps.space.downloadBinary(ctx.runId, input.path, {
        signal: ctx.signal,
      });
      const currentSha256 = sha256Hex(currentBytes);

      if (input.expectedSha256 && input.expectedSha256 !== currentSha256) {
        throw new ToolError("conflict", `file was modified concurrently (currentSha256=${currentSha256})`);
      }

      ctx.heartbeat("doc.edit:patch");
      let updated: DocBlueprintType;
      try {
        const currentDoc = await parseDocx(currentBytes);
        updated = applyDocPatch(currentDoc.blueprint, input.ops);
      } catch (err) {
        rethrowDocxError(err);
      }

      const validated = validateDocStructure(updated);

      ctx.heartbeat("doc.edit:compile");
      let compiled;
      try {
        compiled = await compileDocx(validated);
      } catch (err) {
        rethrowDocxError(err);
      }

      ctx.heartbeat("doc.edit:qa");
      const qa =
        input.verifyVisual === false
          ? ({ visualStatus: "skipped" } as const)
          : await runDocVisualQa(compiled.bytes, ctx, deps.visualQa);

      ctx.heartbeat("doc.edit:write");
      const entry = await deps.space.call<FileEntry>(ctx.runId, "POST", "/v1/files/write", {
        path: input.path,
        content: Buffer.from(compiled.bytes).toString("base64"),
        encoding: "base64",
        mediaType: DOCX_MEDIA_TYPE,
        expectedSha256: input.expectedSha256 ?? currentSha256,
        sources: [input.path],
      });

      const docMeta: ArtifactDocMeta = {
        ...(qa.pageCount ? { pageCount: qa.pageCount } : {}),
        wordCount: compiled.wordCount,
        sectionsCount: compiled.sectionsCount,
        fidelity: "lossless",
        visualStatus: qa.visualStatus,
        ...(qa.visualIssues?.length ? { visualIssues: [...qa.visualIssues] } : {}),
      };

      return {
        path: entry.path,
        title: validated.meta.title,
        sha256: entry.sha256,
        versionId: entry.versionId,
        appliedOps: input.ops.length,
        ...(qa.pageCount ? { pageCount: qa.pageCount } : {}),
        wordCount: compiled.wordCount,
        sectionsCount: compiled.sectionsCount,
        fidelity: "lossless",
        visualStatus: qa.visualStatus,
        ...(qa.visualIssues?.length ? { visualIssues: [...qa.visualIssues] } : {}),
        artifact: {
          path: entry.path,
          title: validated.meta.title,
          mediaType: DOCX_MEDIA_TYPE,
          doc: docMeta,
        },
      };
    },
  };
}

/** Convenience bundle registering all three structured `.docx` tools (`doc.create`, `doc.read`, `doc.edit`). */
export function docTools(deps: DocToolsOptions): ToolHandler[] {
  return [docCreateTool(deps), docReadTool(deps), docEditTool(deps)];
}

import { z } from "zod";
import { DocxKitError } from "./errors.js";

export const MAX_DOCX_BYTES = 10_485_760; // 10 MiB
export const MAX_BLOCKS = 2000;
export const MAX_UNCOMPRESSED_ZIP_BYTES = 40 * 1024 * 1024; // 40 MiB
export const MAX_ZIP_ENTRIES = 500;
export const BLUEPRINT_ZIP_PATH = "megabrain/blueprint.json";

const MAX_IMAGE_DATA_URI_CHARS = 14_000_000;
const RASTER_DATA_URI_RE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/;

export const BlockId = z.string().trim().min(1).max(120);
export type BlockId = z.infer<typeof BlockId>;

export const DocHighlight = z.union([z.boolean(), z.enum(["yellow", "green", "blue", "pink"])]);
export type DocHighlight = z.infer<typeof DocHighlight>;

export const SafeLinkUrl = z
  .string()
  .min(1)
  .max(2048)
  .refine((raw) => {
    try {
      const parsed = new URL(raw);
      return parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "mailto:";
    } catch {
      return false;
    }
  }, "link must use http:, https:, or mailto: scheme");

export const DocRun = z.object({
  text: z.string().max(100_000),
  bold: z.boolean().optional(),
  italic: z.boolean().optional(),
  underline: z.boolean().optional(),
  strike: z.boolean().optional(),
  code: z.boolean().optional(),
  highlight: DocHighlight.optional(),
  link: SafeLinkUrl.optional(),
});
export type DocRun = z.infer<typeof DocRun>;

export const DocMeta = z.object({
  title: z.string().max(500).default(""),
  subtitle: z.string().max(1000).optional(),
  author: z.string().max(200).optional(),
  subject: z.string().max(500).optional(),
  date: z.string().max(100).optional(),
});
export type DocMeta = z.infer<typeof DocMeta>;

export const DocPageSize = z.enum(["A4", "Letter"]);
export const DocPageOrientation = z.enum(["portrait", "landscape"]);
export const DocPageMargins = z.enum(["normal", "narrow", "wide"]);

export const DocPage = z.object({
  size: DocPageSize.default("A4"),
  orientation: DocPageOrientation.default("portrait"),
  margins: DocPageMargins.default("normal"),
});
export type DocPage = z.infer<typeof DocPage>;

export const DocHeaderFooter = z.object({
  headerText: z.string().max(300).optional(),
  footerText: z.string().max(300).optional(),
  showPageNumbers: z.boolean().default(true),
  differentFirstPage: z.boolean().default(false),
});
export type DocHeaderFooter = z.infer<typeof DocHeaderFooter>;

export const DocTheme = z.enum(["corporate", "minimal", "legal"]);
export type DocTheme = z.infer<typeof DocTheme>;

export const DocTextAlign = z.enum(["left", "center", "right", "justify"]);
export type DocTextAlign = z.infer<typeof DocTextAlign>;
export const DocTableAlign = z.enum(["left", "center", "right"]);
export type DocTableAlign = z.infer<typeof DocTableAlign>;

export const DocHeadingBlock = z.object({
  id: BlockId,
  type: z.literal("heading"),
  level: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
  runs: z.array(DocRun).max(500),
  align: DocTextAlign.optional(),
});
export type DocHeadingBlock = z.infer<typeof DocHeadingBlock>;

export const DocParagraphBlock = z.object({
  id: BlockId,
  type: z.literal("paragraph"),
  runs: z.array(DocRun).max(500),
  align: DocTextAlign.optional(),
});
export type DocParagraphBlock = z.infer<typeof DocParagraphBlock>;

export interface DocListItem {
  runs: DocRun[];
  level?: number;
  children?: DocListItem[];
}

function listItemSchemaAtDepth(depth: number): z.ZodType<DocListItem> {
  if (depth >= 4) {
    return z.object({
      runs: z.array(DocRun).max(500),
      level: z.number().int().min(0).max(4).optional(),
    });
  }
  return z.object({
    runs: z.array(DocRun).max(500),
    level: z.number().int().min(0).max(4).optional(),
    children: z.array(listItemSchemaAtDepth(depth + 1)).max(200).optional(),
  });
}

export const DocListItem: z.ZodType<DocListItem> = listItemSchemaAtDepth(1);

export const DocBulletListBlock = z.object({
  id: BlockId,
  type: z.literal("bulletList"),
  items: z.array(DocListItem).min(1).max(500),
});
export type DocBulletListBlock = z.infer<typeof DocBulletListBlock>;

export const DocOrderedListBlock = z.object({
  id: BlockId,
  type: z.literal("orderedList"),
  items: z.array(DocListItem).min(1).max(500),
});
export type DocOrderedListBlock = z.infer<typeof DocOrderedListBlock>;

export const DocTaskItem = z.object({
  checked: z.boolean(),
  runs: z.array(DocRun).min(1).max(200),
});
export type DocTaskItem = z.infer<typeof DocTaskItem>;

export const DocTaskListBlock = z.object({
  id: BlockId,
  type: z.literal("taskList"),
  items: z.array(DocTaskItem).min(1).max(500),
});
export type DocTaskListBlock = z.infer<typeof DocTaskListBlock>;

export const DocTableColumn = z.object({
  widthPct: z.number().positive().max(100),
  align: DocTableAlign.optional(),
});
export type DocTableColumn = z.infer<typeof DocTableColumn>;

export const DocTableCell = z.object({
  runs: z.array(DocRun).max(500),
  colSpan: z.number().int().min(1).max(50).optional(),
  rowSpan: z.number().int().min(1).max(200).optional(),
  shading: z
    .string()
    .regex(/^#?[0-9a-fA-F]{6}$/, "shading must be a 6-digit hex color")
    .optional(),
  align: DocTextAlign.optional(),
});
export type DocTableCell = z.infer<typeof DocTableCell>;

export const DocTableRow = z.object({
  cells: z.array(DocTableCell).min(1).max(50),
});
export type DocTableRow = z.infer<typeof DocTableRow>;

export const DocTableBlock = z
  .object({
    id: BlockId,
    type: z.literal("table"),
    columns: z.array(DocTableColumn).min(1).max(50).optional(),
    headerRow: z.boolean().default(true),
    rows: z.array(DocTableRow).min(1).max(500),
    caption: z.string().max(300).optional(),
  })
  .superRefine((table, ctx) => {
    const colCount =
      table.columns?.length ??
      Math.max(1, ...table.rows.map((r) => r.cells.reduce((acc, c) => acc + (c.colSpan ?? 1), 0)));
    if (table.columns) {
      const sum = table.columns.reduce((acc, c) => acc + c.widthPct, 0);
      if (sum <= 0 || sum > 100.5) {
        ctx.addIssue({
          code: "custom",
          path: ["columns"],
          message: `sum of column widthPct (${sum}) must be > 0 and <= 100`,
        });
      }
    }
    for (let r = 0; r < table.rows.length; r += 1) {
      const row = table.rows[r]!;
      let spanTotal = 0;
      for (let c = 0; c < row.cells.length; c += 1) {
        const cell = row.cells[c]!;
        spanTotal += cell.colSpan ?? 1;
        if ((cell.rowSpan ?? 1) > table.rows.length - r) {
          ctx.addIssue({
            code: "custom",
            path: ["rows", r, "cells", c, "rowSpan"],
            message: `cell rowSpan (${cell.rowSpan}) exceeds remaining rows (${table.rows.length - r})`,
          });
        }
      }
      if (spanTotal > colCount) {
        ctx.addIssue({
          code: "custom",
          path: ["rows", r, "cells"],
          message: `row ${r} colSpan total (${spanTotal}) exceeds column count (${colCount})`,
        });
      }
    }
  });
export type DocTableBlock = z.infer<typeof DocTableBlock>;

export const DocCalloutTone = z.enum(["info", "warning", "success", "note"]);
export type DocCalloutTone = z.infer<typeof DocCalloutTone>;

export const DocCalloutBlock = z.object({
  id: BlockId,
  type: z.literal("callout"),
  tone: DocCalloutTone,
  title: z.string().max(200).optional(),
  runs: z.array(DocRun).min(1).max(200),
});
export type DocCalloutBlock = z.infer<typeof DocCalloutBlock>;

export const DocBlockquoteBlock = z.object({
  id: BlockId,
  type: z.literal("blockquote"),
  runs: z.array(DocRun).min(1).max(200),
  attribution: z.string().max(200).optional(),
});
export type DocBlockquoteBlock = z.infer<typeof DocBlockquoteBlock>;

export const DocCodeBlock = z.object({
  id: BlockId,
  type: z.literal("codeBlock"),
  language: z.string().max(50).optional(),
  code: z.string().max(200_000),
});
export type DocCodeBlock = z.infer<typeof DocCodeBlock>;

export const DocTocBlock = z.object({
  id: BlockId,
  type: z.literal("toc"),
  title: z.string().max(200).optional(),
  maxLevel: z.union([z.literal(1), z.literal(2), z.literal(3)]).default(3),
});
export type DocTocBlock = z.infer<typeof DocTocBlock>;

export function decodeDataUriBytes(dataUri: string): { mime: "png" | "jpeg" | "webp"; byteLength: number; base64: string } | null {
  const m = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUri);
  if (!m) return null;
  const mime = m[1] as "png" | "jpeg" | "webp";
  const base64 = m[2]!;
  if (base64.length === 0 || base64.length % 4 !== 0) return null;
  const pad = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  const byteLength = (base64.length * 3) / 4 - pad;
  if (byteLength <= 0) return null;
  return { mime, byteLength, base64 };
}

export const DocImageDataUri = z
  .string()
  .max(MAX_IMAGE_DATA_URI_CHARS)
  .regex(RASTER_DATA_URI_RE, "image dataUri must be data:image/(png|jpeg|webp);base64,...")
  .refine((uri) => {
    const info = decodeDataUriBytes(uri);
    return info !== null && info.byteLength <= MAX_DOCX_BYTES;
  }, "image dataUri must be valid base64 within 10 MiB document budget");

export const DocImageBlock = z.object({
  id: BlockId,
  type: z.literal("image"),
  dataUri: DocImageDataUri,
  alt: z.string().max(500).optional(),
  caption: z.string().max(500).optional(),
  widthPct: z.number().min(5).max(100).optional(),
  widthPx: z.number().int().min(1).max(4000).optional(),
  heightPx: z.number().int().min(1).max(4000).optional(),
  align: DocTableAlign.optional(),
});
export type DocImageBlock = z.infer<typeof DocImageBlock>;

export const DocPageBreakBlock = z.object({
  id: BlockId,
  type: z.literal("pageBreak"),
});
export type DocPageBreakBlock = z.infer<typeof DocPageBreakBlock>;

export const DocHorizontalRuleBlock = z.object({
  id: BlockId,
  type: z.literal("horizontalRule"),
});
export type DocHorizontalRuleBlock = z.infer<typeof DocHorizontalRuleBlock>;

export const DocBlock = z.discriminatedUnion("type", [
  DocHeadingBlock,
  DocParagraphBlock,
  DocBulletListBlock,
  DocOrderedListBlock,
  DocTaskListBlock,
  DocTableBlock,
  DocCalloutBlock,
  DocBlockquoteBlock,
  DocCodeBlock,
  DocTocBlock,
  DocImageBlock,
  DocPageBreakBlock,
  DocHorizontalRuleBlock,
]);
export type DocBlock = z.infer<typeof DocBlock>;
export type DocBlockInput = z.input<typeof DocBlock>;

export const DocBlueprint = z
  .object({
    version: z.literal(1),
    meta: DocMeta.default({ title: "" }),
    page: DocPage.default({ size: "A4", orientation: "portrait", margins: "normal" }),
    headerFooter: DocHeaderFooter.default({ showPageNumbers: true, differentFirstPage: false }),
    theme: DocTheme.default("corporate"),
    blocks: z.array(DocBlock).min(1).max(MAX_BLOCKS),
  })
  .superRefine((doc, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < doc.blocks.length; i += 1) {
      const b = doc.blocks[i]!;
      if (seen.has(b.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["blocks", i, "id"],
          message: `duplicate block id "${b.id}"`,
        });
      } else {
        seen.add(b.id);
      }
    }
  });
export type DocBlueprint = z.infer<typeof DocBlueprint>;
export type DocBlueprintInput = z.input<typeof DocBlueprint>;

export const DocImportWarning = z.enum([
  "smartart",
  "floating_shapes",
  "macros",
  "track_changes",
  "comments",
  "unsupported_elements",
]);
export type DocImportWarning = z.infer<typeof DocImportWarning>;

export const DocFidelity = z.enum(["lossless", "imported"]);
export type DocFidelity = z.infer<typeof DocFidelity>;

export const EmbeddedBlueprintPayload = z.object({
  version: z.literal(1),
  documentXmlSha256: z.string().regex(/^[0-9a-f]{64}$/),
  blueprint: DocBlueprint,
});
export type EmbeddedBlueprintPayload = z.infer<typeof EmbeddedBlueprintPayload>;

export const UpdateTablePatchOp = z
  .object({
    op: z.literal("update_table"),
    blockId: BlockId,
    action: z.enum(["setCell", "replaceRow", "appendRows", "deleteRow", "replaceTable"]),
    rowIndex: z.number().int().nonnegative().optional(),
    colIndex: z.number().int().nonnegative().optional(),
    cell: DocTableCell.optional(),
    row: DocTableRow.optional(),
    rows: z.array(DocTableRow).min(1).max(500).optional(),
    columns: z.array(DocTableColumn).min(1).max(50).optional(),
    headerRow: z.boolean().optional(),
    caption: z.string().max(300).optional(),
  })
  .superRefine((v, ctx) => {
    switch (v.action) {
      case "setCell":
        if (v.rowIndex === undefined) ctx.addIssue({ code: "custom", path: ["rowIndex"], message: "rowIndex required for setCell" });
        if (v.colIndex === undefined) ctx.addIssue({ code: "custom", path: ["colIndex"], message: "colIndex required for setCell" });
        if (v.cell === undefined) ctx.addIssue({ code: "custom", path: ["cell"], message: "cell required for setCell" });
        break;
      case "replaceRow":
        if (v.rowIndex === undefined) ctx.addIssue({ code: "custom", path: ["rowIndex"], message: "rowIndex required for replaceRow" });
        if (v.row === undefined) ctx.addIssue({ code: "custom", path: ["row"], message: "row required for replaceRow" });
        break;
      case "appendRows":
        if (!v.rows?.length) ctx.addIssue({ code: "custom", path: ["rows"], message: "rows required for appendRows" });
        break;
      case "deleteRow":
        if (v.rowIndex === undefined) ctx.addIssue({ code: "custom", path: ["rowIndex"], message: "rowIndex required for deleteRow" });
        break;
      case "replaceTable":
        if (!v.columns?.length) ctx.addIssue({ code: "custom", path: ["columns"], message: "columns required for replaceTable" });
        if (!v.rows?.length) ctx.addIssue({ code: "custom", path: ["rows"], message: "rows required for replaceTable" });
        break;
    }
  });

export const DocPatchOp = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("replace_section"),
    blockId: BlockId,
    blocks: z.array(DocBlock).min(1).max(MAX_BLOCKS),
    includeHeading: z.boolean().default(true),
  }),
  z.object({
    op: z.literal("replace_block"),
    blockId: BlockId,
    block: DocBlock,
  }),
  z.object({
    op: z.literal("insert_after"),
    blockId: BlockId,
    blocks: z.array(DocBlock).min(1).max(MAX_BLOCKS),
  }),
  z.object({
    op: z.literal("insert_before"),
    blockId: BlockId,
    blocks: z.array(DocBlock).min(1).max(MAX_BLOCKS),
  }),
  z.object({
    op: z.literal("append"),
    blocks: z.array(DocBlock).min(1).max(MAX_BLOCKS),
  }),
  z.object({
    op: z.literal("delete_block"),
    blockId: BlockId,
  }),
  UpdateTablePatchOp,
  z.object({
    op: z.literal("set_meta"),
    meta: DocMeta.partial().refine((m) => Object.keys(m).length > 0, "at least one meta field is required"),
  }),
  z.object({
    op: z.literal("set_page"),
    page: DocPage.partial().refine((p) => Object.keys(p).length > 0, "at least one page field is required"),
  }),
  z.object({
    op: z.literal("set_header_footer"),
    headerFooter: DocHeaderFooter.partial().refine(
      (h) => Object.keys(h).length > 0,
      "at least one headerFooter field is required",
    ),
  }),
  z.object({
    op: z.literal("set_theme"),
    theme: DocTheme,
  }),
]);
export type DocPatchOp = z.infer<typeof DocPatchOp>;
export type DocPatchOpInput = z.input<typeof DocPatchOp>;

/** Parses and normalizes a DocBlueprint, throwing DocxKitError("INVALID_BLUEPRINT") on failure. */
export function parseBlueprint(input: unknown): DocBlueprint {
  const res = DocBlueprint.safeParse(input);
  if (!res.success) {
    const first = res.error.issues[0];
    const path = first?.path.length ? first.path.join(".") : "blueprint";
    throw new DocxKitError("INVALID_BLUEPRINT", `${path}: ${first?.message ?? "invalid DocBlueprint"}`, {
      issues: res.error.issues,
    });
  }
  return res.data;
}

/** Extracts plain text from a DocBlueprint for indexing, word count, and structural checks. */
export function extractBlueprintPlainText(blueprint: DocBlueprint): string {
  const parts: string[] = [];
  if (blueprint.meta.title) parts.push(blueprint.meta.title);
  if (blueprint.meta.subtitle) parts.push(blueprint.meta.subtitle);

  const runsText = (runs: readonly DocRun[]): string => runs.map((r) => r.text).join("");

  for (const block of blueprint.blocks) {
    switch (block.type) {
      case "heading":
      case "paragraph":
        parts.push(runsText(block.runs));
        break;
      case "bulletList":
      case "orderedList":
        for (const item of block.items) parts.push(runsText(item.runs));
        break;
      case "taskList":
        for (const item of block.items) parts.push(`${item.checked ? "[x]" : "[ ]"} ${runsText(item.runs)}`);
        break;
      case "table":
        if (block.caption) parts.push(block.caption);
        for (const row of block.rows) {
          parts.push(row.cells.map((c) => runsText(c.runs)).join("\t"));
        }
        break;
      case "callout":
        if (block.title) parts.push(block.title);
        parts.push(runsText(block.runs));
        break;
      case "blockquote":
        parts.push(runsText(block.runs));
        if (block.attribution) parts.push(block.attribution);
        break;
      case "codeBlock":
        parts.push(block.code);
        break;
      case "toc":
        if (block.title) parts.push(block.title);
        break;
      case "image":
        if (block.caption) parts.push(block.caption);
        else if (block.alt) parts.push(block.alt);
        break;
      case "pageBreak":
      case "horizontalRule":
        break;
    }
  }
  return parts.filter((p) => p.trim().length > 0).join("\n");
}

export function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).filter(Boolean).length;
}

export function countSections(blueprint: DocBlueprint): number {
  return blueprint.blocks.filter((b) => b.type === "heading").length;
}

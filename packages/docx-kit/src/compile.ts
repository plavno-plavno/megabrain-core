import { createHash } from "node:crypto";
import {
  AlignmentType,
  BorderStyle,
  Document,
  ExternalHyperlink,
  Footer,
  Header,
  HeadingLevel,
  HighlightColor,
  ImageRun,
  LevelFormat,
  Packer,
  PageBreak,
  PageNumber,
  PageOrientation,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableLayoutType,
  TableOfContents,
  TableRow,
  TextRun,
  UnderlineType,
  VerticalMergeType,
  WidthType,
  type FileChild,
  type IRunOptions,
  type ParagraphChild,
} from "docx";
import JSZip from "jszip";
import { DocxKitError } from "./errors.js";
import {
  BLUEPRINT_ZIP_PATH,
  countSections,
  countWords,
  decodeDataUriBytes,
  extractBlueprintPlainText,
  MAX_DOCX_BYTES,
  parseBlueprint,
  type DocBlock,
  type DocBlueprint,
  type DocBlueprintInput,
  type DocHighlight,
  type DocImageBlock,
  type DocListItem,
  type DocPage,
  type DocRun,
  type DocTableAlign,
  type DocTableBlock,
  type DocTableColumn,
  type DocTextAlign,
} from "./schema.js";
import { getTheme, type ThemeSpec } from "./themes.js";

export interface CompiledDocx {
  readonly bytes: Uint8Array;
  readonly plainText: string;
  readonly sha256: string;
  readonly wordCount: number;
  readonly sectionsCount: number;
  readonly documentXmlSha256: string;
}

const PAGE_DIMS_TWIPS = {
  A4: { width: 11906, height: 16838 },
  Letter: { width: 12240, height: 15840 },
} as const;

const MARGIN_TWIPS = {
  normal: 1440,
  narrow: 720,
  wide: 2160,
} as const;

const HIGHLIGHT_MAP: Readonly<Record<Exclude<DocHighlight, boolean>, (typeof HighlightColor)[keyof typeof HighlightColor]>> = {
  yellow: HighlightColor.YELLOW,
  green: HighlightColor.GREEN,
  blue: HighlightColor.CYAN,
  pink: HighlightColor.MAGENTA,
};

const HEADING_LEVEL_MAP = {
  1: HeadingLevel.HEADING_1,
  2: HeadingLevel.HEADING_2,
  3: HeadingLevel.HEADING_3,
  4: HeadingLevel.HEADING_4,
} as const;

function sha256Hex(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function mapAlignment(align: DocTextAlign | DocTableAlign | undefined): (typeof AlignmentType)[keyof typeof AlignmentType] | undefined {
  switch (align) {
    case "left":
      return AlignmentType.LEFT;
    case "center":
      return AlignmentType.CENTER;
    case "right":
      return AlignmentType.RIGHT;
    case "justify":
      return AlignmentType.JUSTIFIED;
    default:
      return undefined;
  }
}

function normalizeHexColor(color: string): string {
  return color.startsWith("#") ? color.slice(1).toUpperCase() : color.toUpperCase();
}

export function computePageGeometry(page: DocPage): {
  readonly widthTwips: number;
  readonly heightTwips: number;
  readonly marginTwips: number;
  readonly contentWidthTwips: number;
} {
  const base = PAGE_DIMS_TWIPS[page.size];
  const widthTwips = page.orientation === "landscape" ? base.height : base.width;
  const heightTwips = page.orientation === "landscape" ? base.width : base.height;
  const marginTwips = MARGIN_TWIPS[page.margins];
  return {
    widthTwips,
    heightTwips,
    marginTwips,
    contentWidthTwips: widthTwips - 2 * marginTwips,
  };
}

function buildTextRunOptions(run: DocRun, theme: ThemeSpec, overrides?: Partial<IRunOptions>): IRunOptions {
  const opts: {
    text: string;
    bold?: boolean;
    italics?: boolean;
    underline?: { type: (typeof UnderlineType)[keyof typeof UnderlineType] };
    strike?: boolean;
    font?: string;
    size?: number;
    color?: string;
    highlight?: (typeof HighlightColor)[keyof typeof HighlightColor];
    shading?: { type: (typeof ShadingType)[keyof typeof ShadingType]; fill: string; color: string };
  } = {
    text: run.text,
  };

  if (run.bold) opts.bold = true;
  if (run.italic) opts.italics = true;
  if (run.underline || run.link) opts.underline = { type: UnderlineType.SINGLE };
  if (run.strike) opts.strike = true;
  if (run.highlight) {
    opts.highlight = run.highlight === true ? HighlightColor.YELLOW : HIGHLIGHT_MAP[run.highlight];
  }
  if (run.code) {
    opts.font = theme.monoFont;
    opts.size = theme.codeSize;
    opts.shading = { type: ShadingType.CLEAR, fill: theme.colors.codeBg, color: "auto" };
  }
  if (run.link) {
    opts.color = theme.colors.link;
  }
  return { ...opts, ...overrides };
}

function renderRuns(runs: readonly DocRun[], theme: ThemeSpec, overrides?: Partial<IRunOptions>): ParagraphChild[] {
  if (runs.length === 0) {
    return [new TextRun({ text: "", ...overrides })];
  }
  return runs.map((run) => {
    const tr = new TextRun(buildTextRunOptions(run, theme, overrides));
    if (run.link) {
      return new ExternalHyperlink({
        link: run.link,
        children: [tr],
      });
    }
    return tr;
  });
}

function computeColumnWidthsDxa(columns: readonly DocTableColumn[], contentWidthTwips: number): number[] {
  const sumPct = columns.reduce((acc, c) => acc + c.widthPct, 0);
  const clampedPct = Math.min(sumPct, 100);
  const targetWidth = Math.max(columns.length * 100, Math.round((contentWidthTwips * clampedPct) / 100));
  const widths = columns.map((c) => Math.max(100, Math.round((targetWidth * c.widthPct) / sumPct)));
  const currentSum = widths.reduce((a, b) => a + b, 0);
  const diff = targetWidth - currentSum;
  if (widths.length > 0 && diff !== 0) {
    widths[widths.length - 1] = Math.max(100, widths[widths.length - 1]! + diff);
  }
  return widths;
}

function compileTable(block: DocTableBlock, theme: ThemeSpec, contentWidthTwips: number): FileChild[] {
  const out: FileChild[] = [];
  if (block.caption) {
    out.push(
      new Paragraph({
        spacing: { before: 120, after: 60 },
        keepNext: true,
        children: [
          new TextRun({
            text: block.caption,
            italics: true,
            size: Math.max(16, theme.bodySize - 2),
            color: theme.colors.muted,
          }),
        ],
      }),
    );
  }

  const inferredCols = Math.max(1, ...block.rows.map((r) => r.cells.reduce((acc, c) => acc + (c.colSpan ?? 1), 0)));
  const columns: readonly DocTableColumn[] =
    block.columns && block.columns.length > 0
      ? block.columns
      : Array.from({ length: inferredCols }, (): DocTableColumn => ({ widthPct: 100 / inferredCols }));
  const colCount = columns.length;
  const colWidths = computeColumnWidthsDxa(columns, contentWidthTwips);
  const tableWidth = colWidths.reduce((a, b) => a + b, 0);

  // Track active rowSpans across rows so OOXML receives proper VerticalMergeType.CONTINUE cells.
  const activeVSpans: Array<{ remaining: number; colSpan: number; widthDxa: number; shading?: string } | null> =
    Array.from({ length: colCount }, () => null);

  const borderDef = { style: BorderStyle.SINGLE, size: 4, color: theme.colors.tableBorder };
  const rows: TableRow[] = [];

  for (let r = 0; r < block.rows.length; r += 1) {
    const srcRow = block.rows[r]!;
    const isHeader = block.headerRow && r === 0;
    const isStriped = !isHeader && (block.headerRow ? r % 2 === 0 : r % 2 === 1);
    const xmlCells: TableCell[] = [];

    let gridCol = 0;
    let srcIdx = 0;

    while (gridCol < colCount) {
      const span = activeVSpans[gridCol];
      if (span) {
        xmlCells.push(
          new TableCell({
            verticalMerge: VerticalMergeType.CONTINUE,
            ...(span.colSpan > 1 ? { columnSpan: span.colSpan } : {}),
            width: { size: span.widthDxa, type: WidthType.DXA },
            ...(span.shading ? { shading: { type: ShadingType.CLEAR, fill: span.shading, color: "auto" } } : {}),
            margins: { top: 80, bottom: 80, left: 110, right: 110 },
            children: [new Paragraph({ spacing: { before: 0, after: 0 }, children: [new TextRun("")] })],
          }),
        );
        span.remaining -= 1;
        const step = span.colSpan;
        if (span.remaining <= 0) {
          for (let k = 0; k < step && gridCol + k < colCount; k += 1) {
            activeVSpans[gridCol + k] = null;
          }
        }
        gridCol += step;
        continue;
      }

      const cell = srcRow.cells[srcIdx];
      srcIdx += 1;

      const colSpan = Math.min(cell?.colSpan ?? 1, colCount - gridCol);
      const rowSpan = cell?.rowSpan ?? 1;
      let cellWidthDxa = 0;
      for (let k = 0; k < colSpan; k += 1) {
        cellWidthDxa += colWidths[gridCol + k] ?? 100;
      }

      const fill = cell?.shading
        ? normalizeHexColor(cell.shading)
        : isHeader
          ? theme.colors.tableHeaderBg
          : isStriped
            ? theme.colors.tableStripeBg
            : undefined;

      const colAlign = cell?.align ?? columns[gridCol]?.align;
      const runOverrides: Partial<IRunOptions> = isHeader
        ? { bold: true, color: cell?.shading ? theme.colors.text : theme.colors.tableHeaderText }
        : {};

      xmlCells.push(
        new TableCell({
          ...(colSpan > 1 ? { columnSpan: colSpan } : {}),
          ...(rowSpan > 1 ? { verticalMerge: VerticalMergeType.RESTART } : {}),
          width: { size: cellWidthDxa, type: WidthType.DXA },
          ...(fill ? { shading: { type: ShadingType.CLEAR, fill, color: "auto" } } : {}),
          margins: { top: 80, bottom: 80, left: 110, right: 110 },
          children: [
            new Paragraph({
              alignment: mapAlignment(colAlign),
              spacing: { before: 0, after: 0, line: 240 },
              children: renderRuns(cell?.runs ?? [], theme, runOverrides),
            }),
          ],
        }),
      );

      if (rowSpan > 1) {
        const entry = { remaining: rowSpan - 1, colSpan, widthDxa: cellWidthDxa, shading: fill };
        activeVSpans[gridCol] = entry;
        for (let k = 1; k < colSpan && gridCol + k < colCount; k += 1) {
          activeVSpans[gridCol + k] = null;
        }
      }

      gridCol += colSpan;
    }

    rows.push(
      new TableRow({
        tableHeader: isHeader,
        cantSplit: true,
        children: xmlCells,
      }),
    );
  }

  out.push(
    new Table({
      width: { size: tableWidth, type: WidthType.DXA },
      layout: TableLayoutType.FIXED,
      columnWidths: colWidths,
      borders: {
        top: borderDef,
        bottom: borderDef,
        left: borderDef,
        right: borderDef,
        insideHorizontal: borderDef,
        insideVertical: borderDef,
      },
      rows,
    }),
  );

  // Small spacer paragraph after table to avoid table merging when consecutive tables occur
  out.push(new Paragraph({ spacing: { before: 0, after: 80 }, children: [] }));
  return out;
}

function sniffImageDimensions(buf: Uint8Array, mime: "png" | "jpeg" | "webp"): { width: number; height: number } {
  if (mime === "png" && buf.byteLength >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const w = view.getUint32(16, false);
    const h = view.getUint32(20, false);
    if (w > 0 && h > 0) return { width: w, height: h };
  }
  if (mime === "jpeg" && buf.byteLength >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 8 < buf.byteLength) {
      if (buf[offset] !== 0xff) break;
      const marker = buf[offset + 1]!;
      offset += 2;
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker >= 0xd0 && marker <= 0xd8) continue;
      const segLen = ((buf[offset]! << 8) | buf[offset + 1]!) >>> 0;
      if (segLen < 2 || offset + segLen > buf.byteLength) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && segLen >= 7) {
        const h = (buf[offset + 3]! << 8) | buf[offset + 4]!;
        const w = (buf[offset + 5]! << 8) | buf[offset + 6]!;
        if (w > 0 && h > 0) return { width: w, height: h };
      }
      offset += segLen;
    }
  }
  if (
    mime === "webp" &&
    buf.byteLength >= 30 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    const tag = String.fromCharCode(buf[12]!, buf[13]!, buf[14]!, buf[15]!);
    if (tag === "VP8X") {
      const w = 1 + (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16));
      const h = 1 + (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16));
      if (w > 0 && h > 0) return { width: w, height: h };
    } else if (tag === "VP8 " && buf.byteLength >= 30) {
      const w = ((buf[26]! | (buf[27]! << 8)) & 0x3fff) >>> 0;
      const h = ((buf[28]! | (buf[29]! << 8)) & 0x3fff) >>> 0;
      if (w > 0 && h > 0) return { width: w, height: h };
    } else if (tag === "VP8L" && buf.byteLength >= 25) {
      const b0 = buf[21]!;
      const b1 = buf[22]!;
      const b2 = buf[23]!;
      const b3 = buf[24]!;
      const w = 1 + (((b1 & 0x3f) << 8) | b0);
      const h = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
      if (w > 0 && h > 0) return { width: w, height: h };
    }
  }
  return { width: 600, height: 400 };
}

function compileImage(
  block: DocImageBlock,
  theme: ThemeSpec,
  contentWidthTwips: number,
  state: { hasWebp: boolean },
): FileChild[] {
  const info = decodeDataUriBytes(block.dataUri);
  if (!info) {
    throw new DocxKitError("INVALID_BLUEPRINT", `block ${block.id}: invalid image dataUri`);
  }
  const bytes = Buffer.from(info.base64, "base64");
  const natural = sniffImageDimensions(bytes, info.mime);
  const maxWidthPx = Math.max(100, Math.round(contentWidthTwips / 15));

  let width: number;
  let height: number;
  if (block.widthPx && block.heightPx) {
    width = Math.min(block.widthPx, maxWidthPx);
    height = Math.max(1, Math.round((block.heightPx * width) / block.widthPx));
  } else if (block.widthPct !== undefined) {
    width = Math.max(16, Math.round((maxWidthPx * block.widthPct) / 100));
    height = Math.max(16, Math.round((width * natural.height) / natural.width));
  } else {
    width = Math.min(natural.width, maxWidthPx);
    height = Math.max(1, Math.round((natural.height * width) / natural.width));
  }

  let docxImgType: "png" | "jpg" = "png";
  if (info.mime === "jpeg") docxImgType = "jpg";
  else if (info.mime === "webp") {
    state.hasWebp = true;
    docxImgType = "webp" as unknown as "png";
  }

  const out: FileChild[] = [
    new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { before: 120, after: block.caption ? 60 : 120 },
      keepNext: Boolean(block.caption),
      children: [
        new ImageRun({
          type: docxImgType,
          data: bytes,
          transformation: { width, height },
          ...(block.alt ? { altText: { title: block.alt, description: block.alt, name: block.id } } : {}),
        }),
      ],
    }),
  ];

  if (block.caption) {
    out.push(
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { before: 0, after: 120 },
        children: [
          new TextRun({
            text: block.caption,
            italics: true,
            size: Math.max(16, theme.bodySize - 2),
            color: theme.colors.muted,
          }),
        ],
      }),
    );
  }
  return out;
}

function compileBlock(
  block: DocBlock,
  theme: ThemeSpec,
  contentWidthTwips: number,
  state: { hasWebp: boolean; orderedInstance: number },
): FileChild[] {
  switch (block.type) {
    case "heading": {
      const idx = block.level - 1;
      return [
        new Paragraph({
          heading: HEADING_LEVEL_MAP[block.level],
          spacing: {
            before: theme.spacing.headingBefore[idx]!,
            after: theme.spacing.headingAfter[idx]!,
          },
          alignment: mapAlignment(block.align),
          keepNext: true,
          children: renderRuns(block.runs, theme),
        }),
      ];
    }
    case "paragraph":
      return [
        new Paragraph({
          alignment: mapAlignment(block.align),
          spacing: { after: theme.spacing.paragraphAfter, line: theme.spacing.line },
          children: renderRuns(block.runs, theme),
        }),
      ];
    case "bulletList": {
      const out: Paragraph[] = [];
      const walk = (items: readonly DocListItem[], depth: number) => {
        for (const item of items) {
          const lvl = Math.min(4, item.level ?? depth);
          out.push(
            new Paragraph({
              numbering: { reference: "mb-bullet", level: lvl },
              spacing: { after: 60, line: theme.spacing.line },
              children: renderRuns(item.runs, theme),
            }),
          );
          if (item.children?.length) walk(item.children, lvl + 1);
        }
      };
      walk(block.items, 0);
      return out;
    }
    case "orderedList": {
      const instance = state.orderedInstance;
      state.orderedInstance += 1;
      const out: Paragraph[] = [];
      const walk = (items: readonly DocListItem[], depth: number) => {
        for (const item of items) {
          const lvl = Math.min(4, item.level ?? depth);
          out.push(
            new Paragraph({
              numbering: { reference: "mb-ordered", level: lvl, instance },
              spacing: { after: 60, line: theme.spacing.line },
              children: renderRuns(item.runs, theme),
            }),
          );
          if (item.children?.length) walk(item.children, lvl + 1);
        }
      };
      walk(block.items, 0);
      return out;
    }
    case "taskList":
      return block.items.map(
        (item) =>
          new Paragraph({
            indent: { left: 360, hanging: 240 },
            spacing: { after: 60, line: theme.spacing.line },
            children: [
              new TextRun({ text: item.checked ? "☑ " : "☐ ", bold: true, color: theme.colors.accent }),
              ...renderRuns(item.runs, theme),
            ],
          }),
      );
    case "table":
      return compileTable(block, theme, contentWidthTwips);
    case "callout": {
      const palette = theme.callouts[block.tone];
      const paragraphs: Paragraph[] = [];
      if (block.title) {
        paragraphs.push(
          new Paragraph({
            spacing: { before: 0, after: 40 },
            children: [new TextRun({ text: block.title, bold: true, color: palette.titleColor })],
          }),
        );
      }
      paragraphs.push(
        new Paragraph({
          spacing: { before: 0, after: 0, line: theme.spacing.line },
          children: renderRuns(block.runs, theme),
        }),
      );
      return [
        new Table({
          width: { size: contentWidthTwips, type: WidthType.DXA },
          layout: TableLayoutType.FIXED,
          columnWidths: [contentWidthTwips],
          borders: {
            top: { style: BorderStyle.SINGLE, size: 4, color: palette.background },
            bottom: { style: BorderStyle.SINGLE, size: 4, color: palette.background },
            right: { style: BorderStyle.SINGLE, size: 4, color: palette.background },
            left: { style: BorderStyle.SINGLE, size: 24, color: palette.border },
          },
          rows: [
            new TableRow({
              cantSplit: true,
              children: [
                new TableCell({
                  width: { size: contentWidthTwips, type: WidthType.DXA },
                  shading: { type: ShadingType.CLEAR, fill: palette.background, color: "auto" },
                  margins: { top: 120, bottom: 120, left: 180, right: 160 },
                  children: paragraphs,
                }),
              ],
            }),
          ],
        }),
        new Paragraph({ spacing: { before: 0, after: 100 }, children: [] }),
      ];
    }
    case "blockquote": {
      const out: FileChild[] = [
        new Paragraph({
          indent: { left: 480, right: 240 },
          border: {
            left: { style: BorderStyle.SINGLE, size: 18, space: 12, color: theme.colors.quoteBorder },
          },
          spacing: { before: 100, after: block.attribution ? 40 : 120, line: theme.spacing.line },
          children: renderRuns(block.runs, theme, { italics: true, color: theme.colors.muted }),
        }),
      ];
      if (block.attribution) {
        out.push(
          new Paragraph({
            indent: { left: 480 },
            spacing: { before: 0, after: 120 },
            children: [
              new TextRun({
                text: `— ${block.attribution}`,
                size: Math.max(16, theme.bodySize - 2),
                color: theme.colors.muted,
              }),
            ],
          }),
        );
      }
      return out;
    }
    case "codeBlock": {
      const lines = block.code.split(/\r?\n/);
      const codeParagraphs: Paragraph[] = [];
      if (block.language) {
        codeParagraphs.push(
          new Paragraph({
            spacing: { before: 0, after: 40 },
            children: [
              new TextRun({
                text: block.language.toUpperCase(),
                font: theme.monoFont,
                size: Math.max(14, theme.codeSize - 3),
                bold: true,
                color: theme.colors.muted,
              }),
            ],
          }),
        );
      }
      for (const line of lines) {
        codeParagraphs.push(
          new Paragraph({
            spacing: { before: 0, after: 0, line: 240 },
            children: [
              new TextRun({
                text: line.length > 0 ? line : " ",
                font: theme.monoFont,
                size: theme.codeSize,
                color: theme.colors.text,
              }),
            ],
          }),
        );
      }
      const border = { style: BorderStyle.SINGLE, size: 4, color: theme.colors.codeBorder };
      return [
        new Table({
          width: { size: contentWidthTwips, type: WidthType.DXA },
          layout: TableLayoutType.FIXED,
          columnWidths: [contentWidthTwips],
          borders: { top: border, bottom: border, left: border, right: border },
          rows: [
            new TableRow({
              children: [
                new TableCell({
                  width: { size: contentWidthTwips, type: WidthType.DXA },
                  shading: { type: ShadingType.CLEAR, fill: theme.colors.codeBg, color: "auto" },
                  margins: { top: 100, bottom: 100, left: 140, right: 140 },
                  children: codeParagraphs,
                }),
              ],
            }),
          ],
        }),
        new Paragraph({ spacing: { before: 0, after: 100 }, children: [] }),
      ];
    }
    case "toc": {
      const out: FileChild[] = [];
      if (block.title) {
        out.push(
          new Paragraph({
            spacing: { before: 120, after: 80 },
            keepNext: true,
            children: [
              new TextRun({
                text: block.title,
                bold: true,
                size: theme.headingSizes[1],
                color: theme.colors.primary,
              }),
            ],
          }),
        );
      }
      out.push(
        new TableOfContents(block.title ?? "Table of Contents", {
          hyperlink: true,
          headingStyleRange: `1-${block.maxLevel}`,
        }),
      );
      return out;
    }
    case "image":
      return compileImage(block, theme, contentWidthTwips, state);
    case "pageBreak":
      return [new Paragraph({ children: [new PageBreak()] })];
    case "horizontalRule":
      return [
        new Paragraph({
          spacing: { before: 120, after: 120 },
          border: {
            bottom: { style: BorderStyle.SINGLE, size: 6, space: 1, color: theme.colors.ruleBorder },
          },
          children: [],
        }),
      ];
  }
}

function buildHeader(blueprint: DocBlueprint, theme: ThemeSpec): Header | undefined {
  const text = blueprint.headerFooter.headerText?.trim();
  if (!text) return undefined;
  return new Header({
    children: [
      new Paragraph({
        alignment: AlignmentType.RIGHT,
        children: [
          new TextRun({
            text,
            font: theme.bodyFont,
            size: theme.headerFooterSize,
            color: theme.colors.muted,
          }),
        ],
      }),
    ],
  });
}

function buildFooter(blueprint: DocBlueprint, theme: ThemeSpec): Footer | undefined {
  const footerText = blueprint.headerFooter.footerText?.trim();
  const showPages = blueprint.headerFooter.showPageNumbers;
  if (!footerText && !showPages) return undefined;

  const children: ParagraphChild[] = [];
  if (footerText) {
    children.push(
      new TextRun({
        text: showPages ? `${footerText}   |   ` : footerText,
        font: theme.bodyFont,
        size: theme.headerFooterSize,
        color: theme.colors.muted,
      }),
    );
  }
  if (showPages) {
    children.push(
      new TextRun({
        children: [PageNumber.CURRENT, " / ", PageNumber.TOTAL_PAGES],
        font: theme.bodyFont,
        size: theme.headerFooterSize,
        color: theme.colors.muted,
      }),
    );
  }

  return new Footer({
    children: [
      new Paragraph({
        alignment: AlignmentType.CENTER,
        children,
      }),
    ],
  });
}

function buildNumberingConfig() {
  const bulletSymbols = ["•", "◦", "▪", "•", "◦"];
  return {
    config: [
      {
        reference: "mb-bullet",
        levels: bulletSymbols.map((symbol, level) => ({
          level,
          format: LevelFormat.BULLET,
          text: symbol,
          alignment: AlignmentType.LEFT,
          style: {
            paragraph: {
              indent: { left: 360 * (level + 1), hanging: 240 },
            },
          },
        })),
      },
      {
        reference: "mb-ordered",
        levels: [0, 1, 2, 3, 4].map((level) => ({
          level,
          format: LevelFormat.DECIMAL,
          text: `%${level + 1}.`,
          alignment: AlignmentType.LEFT,
          style: {
            paragraph: {
              indent: { left: 360 * (level + 1), hanging: 240 },
            },
          },
        })),
      },
    ],
  };
}

/**
 * Compiles a validated DocBlueprint v1 into a standard OOXML `.docx` buffer containing
 * `megabrain/blueprint.json` with SHA-256 integrity hash of `word/document.xml`.
 * Enforces the 10 MiB (`10_485_760` byte) hard cap (`DOC_TOO_LARGE`).
 */
export async function compileDocx(input: DocBlueprintInput | DocBlueprint): Promise<CompiledDocx> {
  const blueprint = parseBlueprint(input);
  const theme = getTheme(blueprint.theme);
  const geom = computePageGeometry(blueprint.page);

  const state = { hasWebp: false, orderedInstance: 1 };
  const children: FileChild[] = [];
  for (const block of blueprint.blocks) {
    children.push(...compileBlock(block, theme, geom.contentWidthTwips, state));
  }

  const header = buildHeader(blueprint, theme);
  const footer = buildFooter(blueprint, theme);

  const doc = new Document({
    title: blueprint.meta.title,
    ...(blueprint.meta.subtitle ? { description: blueprint.meta.subtitle } : {}),
    ...(blueprint.meta.author ? { creator: blueprint.meta.author } : {}),
    ...(blueprint.meta.subject ? { subject: blueprint.meta.subject } : {}),
    features: { updateFields: true },
    numbering: buildNumberingConfig(),
    styles: {
      default: {
        document: {
          run: {
            font: theme.bodyFont,
            size: theme.bodySize,
            color: theme.colors.text,
          },
          paragraph: {
            spacing: {
              after: theme.spacing.paragraphAfter,
              line: theme.spacing.line,
            },
          },
        },
        heading1: {
          run: { font: theme.headingFont, size: theme.headingSizes[0], bold: true, color: theme.colors.primary },
          paragraph: { spacing: { before: theme.spacing.headingBefore[0], after: theme.spacing.headingAfter[0] }, keepNext: true },
        },
        heading2: {
          run: { font: theme.headingFont, size: theme.headingSizes[1], bold: true, color: theme.colors.primary },
          paragraph: { spacing: { before: theme.spacing.headingBefore[1], after: theme.spacing.headingAfter[1] }, keepNext: true },
        },
        heading3: {
          run: { font: theme.headingFont, size: theme.headingSizes[2], bold: true, color: theme.colors.accent },
          paragraph: { spacing: { before: theme.spacing.headingBefore[2], after: theme.spacing.headingAfter[2] }, keepNext: true },
        },
        heading4: {
          run: { font: theme.headingFont, size: theme.headingSizes[3], bold: true, color: theme.colors.accent },
          paragraph: { spacing: { before: theme.spacing.headingBefore[3], after: theme.spacing.headingAfter[3] }, keepNext: true },
        },
      },
    },
    sections: [
      {
        properties: {
          titlePage: blueprint.headerFooter.differentFirstPage,
          page: {
            size: {
              width: geom.widthTwips,
              height: geom.heightTwips,
              orientation:
                blueprint.page.orientation === "landscape" ? PageOrientation.LANDSCAPE : PageOrientation.PORTRAIT,
            },
            margin: {
              top: geom.marginTwips,
              right: geom.marginTwips,
              bottom: geom.marginTwips,
              left: geom.marginTwips,
            },
          },
        },
        ...(header
          ? {
              headers: {
                default: header,
                ...(blueprint.headerFooter.differentFirstPage ? { first: new Header({ children: [new Paragraph("")] }) } : {}),
              },
            }
          : {}),
        ...(footer
          ? {
              footers: {
                default: footer,
                ...(blueprint.headerFooter.differentFirstPage ? { first: new Footer({ children: [new Paragraph("")] }) } : {}),
              },
            }
          : {}),
        children,
      },
    ],
  });

  const rawBuffer = await Packer.toBuffer(doc);
  const zip = await JSZip.loadAsync(rawBuffer);

  if (state.hasWebp) {
    const ctFile = zip.file("[Content_Types].xml");
    if (ctFile) {
      const ctXml = await ctFile.async("string");
      if (!ctXml.includes('Extension="webp"')) {
        const updated = ctXml.replace("</Types>", '<Default Extension="webp" ContentType="image/webp"/></Types>');
        zip.file("[Content_Types].xml", updated);
      }
    }
  }

  const docXmlFile = zip.file("word/document.xml");
  if (!docXmlFile) {
    throw new DocxKitError("invalid_docx", "compiled archive missing word/document.xml");
  }
  const docXmlBytes = await docXmlFile.async("uint8array");
  const documentXmlSha256 = sha256Hex(docXmlBytes);

  zip.file(
    BLUEPRINT_ZIP_PATH,
    JSON.stringify({
      version: 1,
      documentXmlSha256,
      blueprint,
    }),
  );

  const bytes = await zip.generateAsync({
    type: "uint8array",
    compression: "DEFLATE",
    compressionOptions: { level: 6 },
  });

  if (bytes.byteLength > MAX_DOCX_BYTES) {
    throw new DocxKitError(
      "DOC_TOO_LARGE",
      `compiled .docx size (${bytes.byteLength} bytes) exceeds 10 MiB limit (${MAX_DOCX_BYTES} bytes)`,
      { byteLength: bytes.byteLength, maxBytes: MAX_DOCX_BYTES },
    );
  }

  const plainText = extractBlueprintPlainText(blueprint);
  return {
    bytes,
    plainText,
    sha256: sha256Hex(bytes),
    wordCount: countWords(plainText),
    sectionsCount: countSections(blueprint),
    documentXmlSha256,
  };
}

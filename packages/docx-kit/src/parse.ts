import { createHash } from "node:crypto";
import { XMLParser } from "fast-xml-parser";
import JSZip, { type JSZipObject } from "jszip";
import { DocxKitError } from "./errors.js";
import {
  BLUEPRINT_ZIP_PATH,
  countSections,
  countWords,
  EmbeddedBlueprintPayload,
  extractBlueprintPlainText,
  MAX_BLOCKS,
  MAX_UNCOMPRESSED_ZIP_BYTES,
  MAX_ZIP_ENTRIES,
  parseBlueprint,
  SafeLinkUrl,
  type DocBlock,
  type DocBlueprint,
  type DocFidelity,
  type DocHighlight,
  type DocImportWarning,
  type DocRun,
  type DocTableCell,
  type DocTableRow,
  type DocTextAlign,
} from "./schema.js";

export interface ParsedDocx {
  readonly blueprint: DocBlueprint;
  readonly fidelity: DocFidelity;
  readonly warnings: readonly DocImportWarning[];
  readonly plainText: string;
  readonly wordCount: number;
  readonly sectionsCount: number;
  readonly sha256: string;
}

type OrderedXmlNode = Record<string, unknown> & {
  ":@"?: Record<string, string>;
};

const XML_PARSER = new XMLParser({
  processEntities: false,
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  preserveOrder: true,
  trimValues: false,
  parseTagValue: false,
  parseAttributeValue: false,
});

function sha256Hex(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function decodeBasicXmlEntities(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|quot|apos|amp);/g, (match, ent: string) => {
    switch (ent) {
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
      case "amp":
        return "&";
      default: {
        if (ent.startsWith("#x") || ent.startsWith("#X")) {
          const cp = Number.parseInt(ent.slice(2), 16);
          return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
        }
        if (ent.startsWith("#")) {
          const cp = Number.parseInt(ent.slice(1), 10);
          return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
        }
        return match;
      }
    }
  });
}

function isUnsafeZipPath(name: string): boolean {
  if (!name || name.includes("\0") || name.includes("\\")) return true;
  if (name.startsWith("/") || name.startsWith("~")) return true;
  const parts = name.split("/");
  return parts.some((seg) => seg === "..");
}

function readZipEntryWithGuard(
  file: JSZipObject,
  keepBytes: boolean,
  budget: { totalBytes: number; maxBytes: number },
): Promise<Uint8Array | null> {
  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    let settled = false;
    const stream = file.nodeStream("nodebuffer");

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      try {
        stream.pause();
      } catch {
        // ignore
      }
      reject(err);
    };

    stream.on("data", (chunk: Buffer | Uint8Array) => {
      if (settled) return;
      const u8 = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      budget.totalBytes += u8.byteLength;
      if (budget.totalBytes > budget.maxBytes) {
        fail(
          new DocxKitError(
            "ZIP_GUARD_EXCEEDED",
            `uncompressed archive size exceeds limit of ${budget.maxBytes} bytes`,
            { maxBytes: budget.maxBytes },
          ),
        );
        return;
      }
      if (keepBytes) {
        chunks.push(u8);
      }
    });

    stream.on("error", (err: unknown) => {
      fail(new DocxKitError("invalid_docx", `corrupt ZIP entry ${file.name}: ${err instanceof Error ? err.message : String(err)}`));
    });

    stream.on("end", () => {
      if (settled) return;
      settled = true;
      if (!keepBytes) {
        resolve(null);
        return;
      }
      const total = chunks.reduce((acc, c) => acc + c.byteLength, 0);
      const out = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        out.set(c, off);
        off += c.byteLength;
      }
      resolve(out);
    });

    stream.resume();
  });
}

function shouldKeepEntry(name: string): boolean {
  if (
    name === "word/document.xml" ||
    name === BLUEPRINT_ZIP_PATH ||
    name === "docProps/core.xml" ||
    name === "word/styles.xml" ||
    name === "word/numbering.xml" ||
    name === "word/_rels/document.xml.rels" ||
    name === "word/comments.xml"
  ) {
    return true;
  }
  if (/^word\/(header|footer)\d*\.xml$/.test(name)) return true;
  if (/^word\/media\/[^/]+\.(png|jpe?g|webp)$/i.test(name)) return true;
  return false;
}

function parseXmlSafe(xmlBytes: Uint8Array): OrderedXmlNode[] {
  const xmlText = Buffer.from(xmlBytes).toString("utf8");
  try {
    const parsed = XML_PARSER.parse(xmlText) as unknown;
    return Array.isArray(parsed) ? (parsed as OrderedXmlNode[]) : [];
  } catch (err) {
    throw new DocxKitError("invalid_docx", `failed to parse OOXML: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function nodeTag(node: OrderedXmlNode): string | undefined {
  for (const key of Object.keys(node)) {
    if (key !== ":@" && key !== "#text") return key;
  }
  return undefined;
}

function nodeChildren(node: OrderedXmlNode, tag?: string): OrderedXmlNode[] {
  const t = tag ?? nodeTag(node);
  if (!t) return [];
  const val = node[t];
  return Array.isArray(val) ? (val as OrderedXmlNode[]) : [];
}

function nodeAttrs(node: OrderedXmlNode): Record<string, string> {
  return node[":@"] ?? {};
}

function attr(node: OrderedXmlNode, name: string): string | undefined {
  const raw = nodeAttrs(node)[`@_${name}`];
  return raw === undefined ? undefined : decodeBasicXmlEntities(String(raw));
}

function findChild(nodes: readonly OrderedXmlNode[], tag: string): OrderedXmlNode | undefined {
  return nodes.find((n) => Object.prototype.hasOwnProperty.call(n, tag));
}

function findChildren(nodes: readonly OrderedXmlNode[], tag: string): OrderedXmlNode[] {
  return nodes.filter((n) => Object.prototype.hasOwnProperty.call(n, tag));
}

function collectText(nodes: readonly OrderedXmlNode[]): string {
  let out = "";
  for (const n of nodes) {
    if (typeof n["#text"] === "string") {
      out += decodeBasicXmlEntities(n["#text"]);
      continue;
    }
    const t = nodeTag(n);
    if (!t) continue;
    if (t === "w:tab") {
      out += "\t";
    } else if (t === "w:br") {
      out += "\n";
    } else {
      out += collectText(nodeChildren(n, t));
    }
  }
  return out;
}

function walkTree(nodes: readonly OrderedXmlNode[], visit: (tag: string, node: OrderedXmlNode) => void): void {
  for (const n of nodes) {
    const t = nodeTag(n);
    if (!t) continue;
    visit(t, n);
    walkTree(nodeChildren(n, t), visit);
  }
}

function parseCoreMeta(bytes: Uint8Array | undefined): { title?: string; subtitle?: string; author?: string; subject?: string } {
  if (!bytes) return {};
  const nodes = parseXmlSafe(bytes);
  const meta: { title?: string; subtitle?: string; author?: string; subject?: string } = {};
  walkTree(nodes, (tag, node) => {
    const text = collectText(nodeChildren(node, tag)).trim();
    if (!text) return;
    if (tag === "dc:title") meta.title = text.slice(0, 500);
    else if (tag === "dc:description") meta.subtitle = text.slice(0, 500);
    else if (tag === "dc:creator") meta.author = text.slice(0, 200);
    else if (tag === "dc:subject") meta.subject = text.slice(0, 500);
  });
  return meta;
}

function parseStylesMap(bytes: Uint8Array | undefined): Map<string, 1 | 2 | 3 | 4> {
  const headings = new Map<string, 1 | 2 | 3 | 4>();
  if (!bytes) return headings;
  const nodes = parseXmlSafe(bytes);
  walkTree(nodes, (tag, node) => {
    if (tag !== "w:style") return;
    const styleId = attr(node, "w:styleId");
    if (!styleId) return;
    const kids = nodeChildren(node, tag);
    const nameNode = findChild(kids, "w:name");
    const nameVal = nameNode ? attr(nameNode, "w:val") : undefined;
    const pPr = findChild(kids, "w:pPr");
    const outline = pPr ? findChild(nodeChildren(pPr, "w:pPr"), "w:outlineLvl") : undefined;
    const lvlRaw = outline ? attr(outline, "w:val") : undefined;
    if (lvlRaw !== undefined) {
      const n = Number.parseInt(lvlRaw, 10) + 1;
      if (n >= 1 && n <= 4) {
        headings.set(styleId, n as 1 | 2 | 3 | 4);
        return;
      }
    }
    const candidate = `${styleId} ${nameVal ?? ""}`;
    const m = /(?:heading|заголовок)\s*([1-4])/i.exec(candidate);
    if (m?.[1]) {
      headings.set(styleId, Number.parseInt(m[1], 10) as 1 | 2 | 3 | 4);
    }
  });
  return headings;
}

function parseNumberingMap(bytes: Uint8Array | undefined): Map<string, "bullet" | "ordered"> {
  const numMap = new Map<string, "bullet" | "ordered">();
  if (!bytes) return numMap;
  const nodes = parseXmlSafe(bytes);
  const abstractKind = new Map<string, "bullet" | "ordered">();

  walkTree(nodes, (tag, node) => {
    if (tag === "w:abstractNum") {
      const absId = attr(node, "w:abstractNumId");
      if (!absId) return;
      const lvl = findChild(nodeChildren(node, tag), "w:lvl");
      const fmt = lvl ? findChild(nodeChildren(lvl, "w:lvl"), "w:numFmt") : undefined;
      const val = fmt ? attr(fmt, "w:val") : undefined;
      abstractKind.set(absId, val === "bullet" ? "bullet" : "ordered");
    } else if (tag === "w:num") {
      const numId = attr(node, "w:numId");
      const absRef = findChild(nodeChildren(node, tag), "w:abstractNumId");
      const absId = absRef ? attr(absRef, "w:val") : undefined;
      if (numId && absId) {
        numMap.set(numId, abstractKind.get(absId) ?? "bullet");
      }
    }
  });
  return numMap;
}

interface RelEntry {
  readonly target: string;
  readonly type: string;
  readonly external: boolean;
}

function parseRels(bytes: Uint8Array | undefined): Map<string, RelEntry> {
  const rels = new Map<string, RelEntry>();
  if (!bytes) return rels;
  const nodes = parseXmlSafe(bytes);
  walkTree(nodes, (tag, node) => {
    if (tag !== "Relationship") return;
    const id = attr(node, "Id");
    const target = attr(node, "Target");
    const type = attr(node, "Type") ?? "";
    const mode = attr(node, "TargetMode");
    if (id && target) {
      rels.set(id, { target, type, external: mode === "External" });
    }
  });
  return rels;
}

function mapHighlight(val: string | undefined): DocHighlight | undefined {
  switch (val?.toLowerCase()) {
    case "yellow":
    case "darkyellow":
      return "yellow";
    case "green":
    case "darkgreen":
      return "green";
    case "cyan":
    case "blue":
    case "darkblue":
    case "darkcyan":
      return "blue";
    case "magenta":
    case "darkmagenta":
    case "red":
      return "pink";
    default:
      return undefined;
  }
}

function mapAlign(val: string | undefined): DocTextAlign | undefined {
  switch (val?.toLowerCase()) {
    case "left":
    case "start":
      return "left";
    case "center":
      return "center";
    case "right":
    case "end":
      return "right";
    case "both":
    case "distribute":
      return "justify";
    default:
      return undefined;
  }
}

function isToggleOn(parentChildren: readonly OrderedXmlNode[], tag: string): boolean {
  const el = findChild(parentChildren, tag);
  if (!el) return false;
  const val = attr(el, "w:val");
  return val === undefined || (val !== "0" && val.toLowerCase() !== "false" && val.toLowerCase() !== "none");
}

function isMonoFont(font: string | undefined): boolean {
  if (!font) return false;
  return /consolas|courier|menlo|monaco|mono|fira code|jetbrains/i.test(font);
}

function extractParagraphRunsAndImages(
  pChildren: readonly OrderedXmlNode[],
  rels: ReadonlyMap<string, RelEntry>,
  mediaFiles: ReadonlyMap<string, Uint8Array>,
): { runs: DocRun[]; images: Array<{ dataUri: string; alt?: string }>; hasPageBreak: boolean; hasTocField: boolean } {
  const runs: DocRun[] = [];
  const images: Array<{ dataUri: string; alt?: string }> = [];
  let hasPageBreak = false;
  let hasTocField = false;

  const processRunNode = (rNode: OrderedXmlNode, link?: string): void => {
    const kids = nodeChildren(rNode, "w:r");
    const rPr = findChild(kids, "w:rPr");
    const rPrKids = rPr ? nodeChildren(rPr, "w:rPr") : [];
    const bold = isToggleOn(rPrKids, "w:b");
    const italic = isToggleOn(rPrKids, "w:i");
    const underline = isToggleOn(rPrKids, "w:u");
    const strike = isToggleOn(rPrKids, "w:strike") || isToggleOn(rPrKids, "w:dstrike");
    const hlNode = findChild(rPrKids, "w:highlight");
    const highlight = mapHighlight(hlNode ? attr(hlNode, "w:val") : undefined);
    const fontsNode = findChild(rPrKids, "w:rFonts");
    const fontName = fontsNode ? (attr(fontsNode, "w:ascii") ?? attr(fontsNode, "w:hAnsi")) : undefined;
    const code = isMonoFont(fontName);

    let text = "";
    for (const child of kids) {
      const t = nodeTag(child);
      if (t === "w:t") {
        text += collectText(nodeChildren(child, t));
      } else if (t === "w:tab") {
        text += "\t";
      } else if (t === "w:br") {
        if (attr(child, "w:type") === "page") {
          hasPageBreak = true;
        } else {
          text += "\n";
        }
      } else if (t === "w:instrText") {
        const instr = collectText(nodeChildren(child, t));
        if (/\bTOC\b/i.test(instr)) hasTocField = true;
      } else if (t === "w:drawing") {
        // Extract inline raster images referenced by a:blip r:embed
        let embedId: string | undefined;
        let altText: string | undefined;
        walkTree(nodeChildren(child, t), (dTag, dNode) => {
          if (dTag === "a:blip") {
            embedId = attr(dNode, "r:embed");
          } else if (dTag === "wp:docPr") {
            altText = attr(dNode, "descr") ?? attr(dNode, "title") ?? attr(dNode, "name");
          }
        });
        if (embedId) {
          const rel = rels.get(embedId);
          if (rel) {
            const mediaPath = rel.target.startsWith("word/")
              ? rel.target
              : `word/${rel.target.replace(/^\/+/, "")}`;
            const raw = mediaFiles.get(mediaPath);
            if (raw && raw.byteLength > 0) {
              const ext = mediaPath.split(".").pop()?.toLowerCase();
              const mime = ext === "png" ? "png" : ext === "webp" ? "webp" : ext === "jpg" || ext === "jpeg" ? "jpeg" : undefined;
              if (mime) {
                images.push({
                  dataUri: `data:image/${mime};base64,${Buffer.from(raw).toString("base64")}`,
                  ...(altText ? { alt: altText.slice(0, 300) } : {}),
                });
              }
            }
          }
        }
      }
    }

    if (text.length > 0) {
      const safeLink = link && SafeLinkUrl.safeParse(link).success ? link : undefined;
      const run: DocRun = {
        text,
        ...(bold ? { bold: true } : {}),
        ...(italic ? { italic: true } : {}),
        ...(underline && !safeLink ? { underline: true } : {}),
        ...(strike ? { strike: true } : {}),
        ...(code ? { code: true } : {}),
        ...(highlight ? { highlight } : {}),
        ...(safeLink ? { link: safeLink } : {}),
      };
      runs.push(run);
    }
  };

  for (const child of pChildren) {
    const t = nodeTag(child);
    if (t === "w:r") {
      processRunNode(child);
    } else if (t === "w:hyperlink") {
      const rId = attr(child, "r:id");
      const target = rId ? rels.get(rId)?.target : undefined;
      for (const hChild of nodeChildren(child, t)) {
        if (nodeTag(hChild) === "w:r") {
          processRunNode(hChild, target);
        }
      }
    } else if (t === "w:ins") {
      // Preserve inserted text in imported fidelity while warning about track_changes
      for (const insChild of nodeChildren(child, t)) {
        if (nodeTag(insChild) === "w:r") {
          processRunNode(insChild);
        }
      }
    } else if (t === "w:fldSimple") {
      const instr = attr(child, "w:instr") ?? "";
      if (/\bTOC\b/i.test(instr)) hasTocField = true;
      for (const fChild of nodeChildren(child, t)) {
        if (nodeTag(fChild) === "w:r") {
          processRunNode(fChild);
        }
      }
    }
  }

  return { runs, images, hasPageBreak, hasTocField };
}

function parseTableNode(
  tblNode: OrderedXmlNode,
  rels: ReadonlyMap<string, RelEntry>,
  mediaFiles: ReadonlyMap<string, Uint8Array>,
  nextId: () => string,
): DocBlock | null {
  const kids = nodeChildren(tblNode, "w:tbl");
  const grid = findChild(kids, "w:tblGrid");
  const gridCols = grid ? findChildren(nodeChildren(grid, "w:tblGrid"), "w:gridCol") : [];
  const rawWidths = gridCols.map((gc) => {
    const w = Number.parseInt(attr(gc, "w:w") ?? "0", 10);
    return Number.isFinite(w) && w > 0 ? w : 1000;
  });

  const trNodes = findChildren(kids, "w:tr");
  if (trNodes.length === 0) return null;

  let headerRow = false;
  let maxCols = rawWidths.length;

  interface TempCell {
    cell: DocTableCell;
    gridCol: number;
    colSpan: number;
    vMerge?: "restart" | "continue";
  }

  const parsedRows: TempCell[][] = [];

  for (let r = 0; r < trNodes.length; r += 1) {
    const trKids = nodeChildren(trNodes[r]!, "w:tr");
    const trPr = findChild(trKids, "w:trPr");
    if (r === 0 && trPr && findChild(nodeChildren(trPr, "w:trPr"), "w:tblHeader")) {
      headerRow = true;
    }

    const tcNodes = findChildren(trKids, "w:tc");
    const rowCells: TempCell[] = [];
    let colCursor = 0;

    for (const tc of tcNodes) {
      const tcKids = nodeChildren(tc, "w:tc");
      const tcPr = findChild(tcKids, "w:tcPr");
      const tcPrKids = tcPr ? nodeChildren(tcPr, "w:tcPr") : [];
      const gsNode = findChild(tcPrKids, "w:gridSpan");
      const colSpan = Math.max(1, Number.parseInt(gsNode ? (attr(gsNode, "w:val") ?? "1") : "1", 10) || 1);

      const vmNode = findChild(tcPrKids, "w:vMerge");
      let vMerge: "restart" | "continue" | undefined;
      if (vmNode) {
        vMerge = attr(vmNode, "w:val") === "restart" ? "restart" : "continue";
      }

      const shdNode = findChild(tcPrKids, "w:shd");
      const fillRaw = shdNode ? attr(shdNode, "w:fill") : undefined;
      const shading = fillRaw && /^[0-9a-fA-F]{6}$/.test(fillRaw) && fillRaw.toUpperCase() !== "AUTO" ? fillRaw.toUpperCase() : undefined;

      const cellRuns: DocRun[] = [];
      let cellAlign: "left" | "center" | "right" | undefined;
      const pNodes = findChildren(tcKids, "w:p");
      for (let pi = 0; pi < pNodes.length; pi += 1) {
        const pKids = nodeChildren(pNodes[pi]!, "w:p");
        if (pi === 0) {
          const pPr = findChild(pKids, "w:pPr");
          const jc = pPr ? findChild(nodeChildren(pPr, "w:pPr"), "w:jc") : undefined;
          const mapped = mapAlign(jc ? attr(jc, "w:val") : undefined);
          if (mapped === "left" || mapped === "center" || mapped === "right") cellAlign = mapped;
        }
        const extracted = extractParagraphRunsAndImages(pKids, rels, mediaFiles);
        if (pi > 0 && cellRuns.length > 0 && extracted.runs.length > 0) {
          cellRuns.push({ text: "\n" });
        }
        cellRuns.push(...extracted.runs);
      }

      rowCells.push({
        gridCol: colCursor,
        colSpan,
        vMerge,
        cell: {
          runs: cellRuns.length > 0 ? cellRuns : [{ text: "" }],
          ...(colSpan > 1 ? { colSpan } : {}),
          ...(shading ? { shading } : {}),
          ...(cellAlign ? { align: cellAlign } : {}),
        },
      });
      colCursor += colSpan;
    }

    maxCols = Math.max(maxCols, colCursor);
    parsedRows.push(rowCells);
  }

  if (maxCols <= 0) return null;

  // Resolve vertical merges (rowSpan)
  const activeMergeByCol = new Map<number, DocTableCell>();
  const finalRows: DocTableRow[] = [];

  for (const rowCells of parsedRows) {
    const outCells: DocTableCell[] = [];
    for (const tc of rowCells) {
      if (tc.vMerge === "continue") {
        const starter = activeMergeByCol.get(tc.gridCol);
        if (starter) {
          starter.rowSpan = (starter.rowSpan ?? 1) + 1;
        }
        continue;
      }
      if (tc.vMerge === "restart") {
        activeMergeByCol.set(tc.gridCol, tc.cell);
      } else {
        activeMergeByCol.delete(tc.gridCol);
      }
      outCells.push(tc.cell);
    }
    if (outCells.length > 0) {
      finalRows.push({ cells: outCells });
    }
  }

  if (finalRows.length === 0) return null;

  const effectiveWidths =
    rawWidths.length === maxCols
      ? rawWidths
      : Array.from({ length: maxCols }, (_, i) => rawWidths[i] ?? 1000);
  const totalW = effectiveWidths.reduce((a, b) => a + b, 0);
  const columns = effectiveWidths.map((w) => ({
    widthPct: Math.max(1, Math.round((w / totalW) * 1000) / 10),
  }));
  // Normalize column widthPct sum to <= 100
  const pctSum = columns.reduce((a, c) => a + c.widthPct, 0);
  if (pctSum > 100) {
    const scale = 100 / pctSum;
    for (const c of columns) {
      c.widthPct = Math.max(0.5, Math.floor(c.widthPct * scale * 10) / 10);
    }
  }

  return {
    id: nextId(),
    type: "table",
    columns,
    headerRow,
    rows: finalRows,
  };
}

function detectWarnings(entryNames: readonly string[], docXml: string, docNodes: readonly OrderedXmlNode[]): DocImportWarning[] {
  const found = new Set<DocImportWarning>();

  for (const name of entryNames) {
    if (name.startsWith("word/diagrams/")) found.add("smartart");
    if (name === "word/vbaProject.bin" || /vbaProject/i.test(name)) found.add("macros");
    if (name === "word/comments.xml") found.add("comments");
    if (name.startsWith("word/charts/") || name.startsWith("word/embeddings/")) found.add("unsupported_elements");
  }

  if (docXml.includes("dgm:")) found.add("smartart");

  walkTree(docNodes, (tag) => {
    if (tag === "dgm:relIds" || tag.startsWith("dgm:")) {
      found.add("smartart");
    } else if (tag === "wp:anchor" || tag === "v:shape" || tag === "w:pict" || tag === "wps:wsp") {
      found.add("floating_shapes");
    } else if (tag === "w:ins" || tag === "w:del" || tag === "w:moveFrom" || tag === "w:moveTo") {
      found.add("track_changes");
    } else if (tag === "w:commentRangeStart" || tag === "w:commentReference") {
      found.add("comments");
    } else if (
      tag === "m:oMath" ||
      tag === "m:oMathPara" ||
      tag === "w:object" ||
      tag === "o:OLEObject" ||
      tag === "w:footnoteReference" ||
      tag === "w:endnoteReference" ||
      tag === "c:chart"
    ) {
      found.add("unsupported_elements");
    }
  });

  return [...found];
}

function parsePageSettings(bodyKids: readonly OrderedXmlNode[]): {
  size: "A4" | "Letter";
  orientation: "portrait" | "landscape";
  margins: "normal" | "narrow" | "wide";
  differentFirstPage: boolean;
} {
  const sectPr = findChild(bodyKids, "w:sectPr");
  if (!sectPr) {
    return { size: "A4", orientation: "portrait", margins: "normal", differentFirstPage: false };
  }
  const kids = nodeChildren(sectPr, "w:sectPr");
  const pgSz = findChild(kids, "w:pgSz");
  const w = Number.parseInt(pgSz ? (attr(pgSz, "w:w") ?? "11906") : "11906", 10);
  const h = Number.parseInt(pgSz ? (attr(pgSz, "w:h") ?? "16838") : "16838", 10);
  const orientAttr = pgSz ? attr(pgSz, "w:orient") : undefined;
  const orientation = orientAttr === "landscape" || w > h ? "landscape" : "portrait";
  const shortSide = Math.min(w, h);
  const longSide = Math.max(w, h);
  const size = Math.abs(shortSide - 12240) < 300 && Math.abs(longSide - 15840) < 300 ? "Letter" : "A4";

  const pgMar = findChild(kids, "w:pgMar");
  const leftMar = Number.parseInt(pgMar ? (attr(pgMar, "w:left") ?? "1440") : "1440", 10);
  const margins = leftMar <= 950 ? "narrow" : leftMar >= 1900 ? "wide" : "normal";
  const differentFirstPage = Boolean(findChild(kids, "w:titlePg"));

  return { size, orientation, margins, differentFirstPage };
}

function extractHeaderFooterInfo(
  kept: ReadonlyMap<string, Uint8Array>,
): { headerText?: string; footerText?: string; showPageNumbers: boolean } {
  let headerText: string | undefined;
  let footerText: string | undefined;
  let showPageNumbers = false;

  for (const [name, bytes] of kept) {
    if (/^word\/header\d*\.xml$/.test(name) && !headerText) {
      const nodes = parseXmlSafe(bytes);
      const t = collectText(nodes).replace(/\s+/g, " ").trim();
      if (t) headerText = t.slice(0, 300);
    } else if (/^word\/footer\d*\.xml$/.test(name)) {
      const xml = Buffer.from(bytes).toString("utf8");
      if (/\bPAGE\b/i.test(xml)) showPageNumbers = true;
      if (!footerText) {
        const nodes = parseXmlSafe(bytes);
        const t = collectText(nodes)
          .replace(/\b(PAGE|NUMPAGES)\b/gi, "")
          .replace(/\|/g, "")
          .replace(/\s+/g, " ")
          .trim();
        if (t) footerText = t.slice(0, 300);
      }
    }
  }

  return {
    ...(headerText ? { headerText } : {}),
    ...(footerText ? { footerText } : {}),
    showPageNumbers,
  };
}

/**
 * Safely parses a `.docx` binary buffer with pre-decompression ZIP-bomb and path-traversal guards.
 * Restores the exact original blueprint (`fidelity: "lossless"`) if `megabrain/blueprint.json` is
 * present and its `documentXmlSha256` matches `sha256(word/document.xml)`; otherwise imports from
 * OOXML (`fidelity: "imported"`) with typed `warnings[]`.
 */
export async function parseDocx(input: Uint8Array | ArrayBuffer): Promise<ParsedDocx> {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 0x03 || bytes[3] !== 0x04) {
    throw new DocxKitError("invalid_docx", "input is not a valid ZIP/.docx archive");
  }

  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(bytes);
  } catch (err) {
    throw new DocxKitError("invalid_docx", `corrupt ZIP archive: ${err instanceof Error ? err.message : String(err)}`);
  }

  const entryNames = Object.keys(zip.files);
  if (entryNames.length > MAX_ZIP_ENTRIES) {
    throw new DocxKitError(
      "ZIP_GUARD_EXCEEDED",
      `archive has ${entryNames.length} entries, exceeding maximum of ${MAX_ZIP_ENTRIES}`,
      { entryCount: entryNames.length, maxEntries: MAX_ZIP_ENTRIES },
    );
  }

  let declaredTotal = 0;
  for (const name of entryNames) {
    const entry = zip.files[name] as (JSZipObject & { _data?: { uncompressedSize?: number } }) | undefined;
    const rawName = entry?.unsafeOriginalName;
    if (isUnsafeZipPath(name) || (rawName !== undefined && isUnsafeZipPath(rawName))) {
      throw new DocxKitError("ZIP_GUARD_EXCEEDED", `unsafe archive entry path rejected: ${rawName ?? name}`, {
        entry: rawName ?? name,
      });
    }
    const declared = entry?._data?.uncompressedSize;
    if (typeof declared === "number" && declared > 0) {
      declaredTotal += declared;
      if (declaredTotal > MAX_UNCOMPRESSED_ZIP_BYTES) {
        throw new DocxKitError(
          "ZIP_GUARD_EXCEEDED",
          `declared uncompressed archive size exceeds limit of ${MAX_UNCOMPRESSED_ZIP_BYTES} bytes`,
          { maxBytes: MAX_UNCOMPRESSED_ZIP_BYTES },
        );
      }
    }
  }

  const kept = new Map<string, Uint8Array>();
  const budget = { totalBytes: 0, maxBytes: MAX_UNCOMPRESSED_ZIP_BYTES };

  for (const name of entryNames) {
    const file = zip.files[name];
    if (!file || file.dir) continue;
    const keep = shouldKeepEntry(name);
    const data = await readZipEntryWithGuard(file, keep, budget);
    if (keep && data) {
      kept.set(name, data);
    }
  }

  const docXmlBytes = kept.get("word/document.xml");
  if (!docXmlBytes) {
    throw new DocxKitError("invalid_docx", "missing word/document.xml in archive");
  }

  const actualDocXmlSha256 = sha256Hex(docXmlBytes);
  const archiveSha256 = sha256Hex(bytes);

  // Branch 1: Lossless restore from verified embedded megabrain/blueprint.json
  const embeddedBytes = kept.get(BLUEPRINT_ZIP_PATH);
  if (embeddedBytes) {
    try {
      const rawJson = JSON.parse(Buffer.from(embeddedBytes).toString("utf8")) as unknown;
      const parsed = EmbeddedBlueprintPayload.safeParse(rawJson);
      if (parsed.success && parsed.data.documentXmlSha256 === actualDocXmlSha256) {
        const blueprint = parsed.data.blueprint;
        const plainText = extractBlueprintPlainText(blueprint);
        return {
          blueprint,
          fidelity: "lossless",
          warnings: [],
          plainText,
          wordCount: countWords(plainText),
          sectionsCount: countSections(blueprint),
          sha256: archiveSha256,
        };
      }
    } catch {
      // Fall through to OOXML import if blueprint.json is corrupt
    }
  }

  // Branch 2: DOM-free OOXML import with warnings
  const docXmlString = Buffer.from(docXmlBytes).toString("utf8");
  const docNodes = parseXmlSafe(docXmlBytes);
  const warnings = detectWarnings(entryNames, docXmlString, docNodes);

  const coreMeta = parseCoreMeta(kept.get("docProps/core.xml"));
  const stylesMap = parseStylesMap(kept.get("word/styles.xml"));
  const numMap = parseNumberingMap(kept.get("word/numbering.xml"));
  const rels = parseRels(kept.get("word/_rels/document.xml.rels"));

  const mediaFiles = new Map<string, Uint8Array>();
  for (const [name, data] of kept) {
    if (name.startsWith("word/media/")) mediaFiles.set(name, data);
  }

  const docRoot = findChild(docNodes, "w:document");
  const bodyNode = docRoot ? findChild(nodeChildren(docRoot, "w:document"), "w:body") : undefined;
  const bodyKids = bodyNode ? nodeChildren(bodyNode, "w:body") : [];

  const pageSettings = parsePageSettings(bodyKids);
  const hfInfo = extractHeaderFooterInfo(kept);

  let idSeq = 0;
  const nextId = (): string => {
    idSeq += 1;
    return `b_${idSeq}`;
  };

  const blocks: DocBlock[] = [];
  const pushBlock = (b: DocBlock): void => {
    if (blocks.length < MAX_BLOCKS) blocks.push(b);
  };

  const appendListItem = (kind: "bulletList" | "orderedList", runs: DocRun[], level: number): void => {
    const prev = blocks[blocks.length - 1];
    if (prev && prev.type === kind && prev.items.length < 500) {
      prev.items.push({ runs, ...(level > 0 ? { level: Math.min(4, level) } : {}) });
    } else {
      pushBlock({
        id: nextId(),
        type: kind,
        items: [{ runs, ...(level > 0 ? { level: Math.min(4, level) } : {}) }],
      });
    }
  };

  const appendTaskItem = (checked: boolean, runs: DocRun[]): void => {
    const prev = blocks[blocks.length - 1];
    if (prev && prev.type === "taskList" && prev.items.length < 500) {
      prev.items.push({ checked, runs });
    } else {
      pushBlock({
        id: nextId(),
        type: "taskList",
        items: [{ checked, runs }],
      });
    }
  };

  const processBodyElement = (el: OrderedXmlNode): void => {
    const tag = nodeTag(el);
    if (!tag) return;

    if (tag === "w:sdt") {
      const content = findChild(nodeChildren(el, tag), "w:sdtContent");
      if (content) {
        for (const sub of nodeChildren(content, "w:sdtContent")) {
          processBodyElement(sub);
        }
      }
      return;
    }

    if (tag === "w:tbl") {
      const tbl = parseTableNode(el, rels, mediaFiles, nextId);
      if (tbl) pushBlock(tbl);
      return;
    }

    if (tag !== "w:p") return;

    const pKids = nodeChildren(el, "w:p");
    const pPr = findChild(pKids, "w:pPr");
    const pPrKids = pPr ? nodeChildren(pPr, "w:pPr") : [];
    const pStyleNode = findChild(pPrKids, "w:pStyle");
    const styleId = pStyleNode ? attr(pStyleNode, "w:val") : undefined;
    const jcNode = findChild(pPrKids, "w:jc");
    const align = mapAlign(jcNode ? attr(jcNode, "w:val") : undefined);
    const numPr = findChild(pPrKids, "w:numPr");
    const pBdr = findChild(pPrKids, "w:pBdr");
    const pBdrKids = pBdr ? nodeChildren(pBdr, "w:pBdr") : [];

    const extracted = extractParagraphRunsAndImages(pKids, rels, mediaFiles);

    // Emit inline images as image blocks
    for (const img of extracted.images) {
      pushBlock({
        id: nextId(),
        type: "image",
        dataUri: img.dataUri,
        ...(img.alt ? { alt: img.alt } : {}),
      });
    }

    if (extracted.hasTocField) {
      pushBlock({ id: nextId(), type: "toc", maxLevel: 3 });
      return;
    }

    const joined = extracted.runs.map((r) => r.text).join("");

    if (extracted.hasPageBreak && joined.trim().length === 0) {
      pushBlock({ id: nextId(), type: "pageBreak" });
      return;
    }

    if (joined.trim().length === 0 && findChild(pBdrKids, "w:bottom")) {
      pushBlock({ id: nextId(), type: "horizontalRule" });
      return;
    }

    if (joined.trim().length === 0) {
      if (extracted.hasPageBreak) {
        pushBlock({ id: nextId(), type: "pageBreak" });
      }
      return;
    }

    // Detect heading level
    let headingLevel: 1 | 2 | 3 | 4 | undefined = styleId ? stylesMap.get(styleId) : undefined;
    if (!headingLevel && styleId) {
      const m = /^(?:Heading|Заголовок)\s*([1-4])$/i.exec(styleId);
      if (m?.[1]) headingLevel = Number.parseInt(m[1], 10) as 1 | 2 | 3 | 4;
    }
    if (!headingLevel) {
      const outlineNode = findChild(pPrKids, "w:outlineLvl");
      if (outlineNode) {
        const n = Number.parseInt(attr(outlineNode, "w:val") ?? "", 10) + 1;
        if (n >= 1 && n <= 4) headingLevel = n as 1 | 2 | 3 | 4;
      }
    }

    if (headingLevel) {
      pushBlock({
        id: nextId(),
        type: "heading",
        level: headingLevel,
        runs: extracted.runs,
      });
    } else if (numPr) {
      const numKids = nodeChildren(numPr, "w:numPr");
      const numIdNode = findChild(numKids, "w:numId");
      const ilvlNode = findChild(numKids, "w:ilvl");
      const numId = numIdNode ? attr(numIdNode, "w:val") : undefined;
      const level = Math.max(0, Math.min(4, Number.parseInt(ilvlNode ? (attr(ilvlNode, "w:val") ?? "0") : "0", 10) || 0));
      const kind = (numId ? numMap.get(numId) : undefined) === "ordered" ? "orderedList" : "bulletList";
      appendListItem(kind, extracted.runs, level);
    } else if (/^[☐☑]\s*/.test(joined)) {
      const checked = joined.startsWith("☑");
      const first = extracted.runs[0]!;
      const strippedFirst: DocRun = { ...first, text: first.text.replace(/^[☐☑]\s*/, "") };
      const taskRuns = [strippedFirst, ...extracted.runs.slice(1)].filter((r) => r.text.length > 0);
      appendTaskItem(checked, taskRuns.length > 0 ? taskRuns : [{ text: "" }]);
    } else if (findChild(pBdrKids, "w:left")) {
      pushBlock({
        id: nextId(),
        type: "blockquote",
        runs: extracted.runs,
      });
    } else {
      pushBlock({
        id: nextId(),
        type: "paragraph",
        ...(align ? { align } : {}),
        runs: extracted.runs,
      });
    }

    if (extracted.hasPageBreak) {
      pushBlock({ id: nextId(), type: "pageBreak" });
    }
  };

  for (const el of bodyKids) {
    processBodyElement(el);
  }

  if (blocks.length === 0) {
    pushBlock({ id: nextId(), type: "paragraph", runs: [{ text: "" }] });
  }

  const firstHeading = blocks.find((b) => b.type === "heading");
  const inferredTitle =
    coreMeta.title ??
    (firstHeading && firstHeading.type === "heading"
      ? firstHeading.runs
          .map((r) => r.text)
          .join("")
          .trim()
          .slice(0, 500)
      : undefined) ??
    "Импортированный документ";

  const blueprint = parseBlueprint({
    version: 1,
    meta: {
      title: inferredTitle || "Импортированный документ",
      ...(coreMeta.subtitle ? { subtitle: coreMeta.subtitle } : {}),
      ...(coreMeta.author ? { author: coreMeta.author } : {}),
      ...(coreMeta.subject ? { subject: coreMeta.subject } : {}),
    },
    page: {
      size: pageSettings.size,
      orientation: pageSettings.orientation,
      margins: pageSettings.margins,
    },
    headerFooter: {
      ...(hfInfo.headerText ? { headerText: hfInfo.headerText } : {}),
      ...(hfInfo.footerText ? { footerText: hfInfo.footerText } : {}),
      showPageNumbers: hfInfo.showPageNumbers,
      differentFirstPage: pageSettings.differentFirstPage,
    },
    theme: "corporate",
    blocks,
  });

  const plainText = extractBlueprintPlainText(blueprint);
  return {
    blueprint,
    fidelity: "imported",
    warnings,
    plainText,
    wordCount: countWords(plainText),
    sectionsCount: countSections(blueprint),
    sha256: archiveSha256,
  };
}

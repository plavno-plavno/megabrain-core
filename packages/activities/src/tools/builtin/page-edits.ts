import { z } from "zod";
import { ToolError } from "../types.js";
import type { PageDraft } from "./page-session.js";

export const PageEdit = z.object({
  path: z.string().min(1).max(512),
  before: z.string().min(1).max(32_768),
  after: z.string().max(32_768),
});

function lineAt(text: string, offset: number) {
  let line = 1;
  for (let i = 0; i < offset; i++) if (text[i] === "\n") line++;
  return line;
}

export function readSource(text: string, query: { offset: number; find?: string; line?: number }) {
  let offset = query.offset;
  if (query.find) {
    const match = text.indexOf(query.find, offset);
    if (match < 0) throw new ToolError("not_found", "No matching text at or after this offset. Read the known path by line or offset without find. Do not guess more search strings.");
    offset = Math.max(offset, match - 600);
  } else if (query.line) {
    offset = 0;
    for (let i = 1; i < query.line; i++) {
      const end = text.indexOf("\n", offset);
      if (end < 0) throw new ToolError("not_found", "Line outside file");
      offset = end + 1;
    }
  }
  const content = text.slice(offset, offset + (query.find || query.line ? 2400 : 8192));
  return { untrusted: true, offset, line: lineAt(text, Math.min(offset, text.length)), content,
    total: text.length, truncated: offset + content.length < text.length };
}

/** Resolve all edits against the same revision before sending any files to Electron. */
export function applyPageEdits(draft: PageDraft | undefined, edits: z.infer<typeof PageEdit>[]) {
  const files: Record<string, string> = {};
  const changes: { path: string; firstLine: number; lastLine: number; replacementLines: number }[] = [];
  for (const path of new Set(edits.map(e => e.path))) {
    const text = draft?.files[path];
    if (typeof text !== "string") throw new ToolError("not_found", `No editable source at ${path}`);
    const ranges = edits.filter(e => e.path === path).map(({ before, after }) => {
      const start = text.indexOf(before);
      if (start < 0 || text.indexOf(before, start + 1) !== -1 || before === after) {
        throw new ToolError("invalid_input", `${path}: ${start < 0 ? "text not found" : before === after ? "no change" : "ambiguous text"}. Read with {read:{path,find}} and supply a unique before including context. No edits applied.`);
      }
      return { start, end: start + before.length, after };
    }).sort((a, b) => a.start - b.start);
    let cursor = 0;
    let output = "";
    for (const { start, end, after } of ranges) {
      if (start < cursor) throw new ToolError("invalid_input", `Overlapping edits in ${path}. No edits applied.`);
      output += text.slice(cursor, start) + after;
      cursor = end;
      changes.push({ path, firstLine: lineAt(text, start), lastLine: lineAt(text, end - 1),
        replacementLines: after.length ? lineAt(after, after.length - 1) : 0 });
    }
    files[path] = output + text.slice(cursor);
  }
  return { files, changes };
}

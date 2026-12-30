import type { ContextReadRequest } from "@megabrain/contracts";
import { htmlToText } from "./text-extract.js";

type Options = NonNullable<ContextReadRequest["file"]>;
export const FILE_NAV_BYTES = 8 * 1024 * 1024;

// Offsets are UTF-16 positions in the selected representation. A minified file can have just one line.
function boundary(value: string, index: number) {
  const i = Math.min(value.length, Math.max(0, index));
  return /[\uDC00-\uDFFF]/.test(value.charAt(i)) ? i - 1 : i;
}

export function navigateFile(source: string, html: boolean, file: Options, maxChars: number) {
  const limit = Math.min(8000, maxChars);
  const view = file.view ?? "text";
  const rendered =
    html && view === "text" ? htmlToText(source.replace(/<\/t[dh]\s*>/gi, " | ").replace(/<t[dh]\b[^>]*>/gi, " "), FILE_NAV_BYTES * 2) : undefined;
  const value = rendered?.text ?? source;
  const start = boundary(value, file.from ?? 0);
  const info = { view, totalChars: value.length, from: start };
  if (file.mode === "find") {
    const q = file.needle!.trim();
    const search = new RegExp(q.replace(/[.*+?^$()|[\]\\]/g, "\\$&"), "giu");
    search.lastIndex = start;
    let text = "";
    const positions: number[] = [];
    for (let hit = search.exec(value); hit; hit = search.exec(value)) {
      const left = boundary(value, hit.index - 120);
      const right = boundary(value, search.lastIndex + 180);
      const prefix = "[" + hit.index + "] ";
      const room = limit - text.length - prefix.length - 1;
      if (positions.length >= 8 || (positions.length > 0 && room < right - left)) {
        return { ...info, text, positions, next: hit.index, truncated: true };
      }
      const a = room < right - left ? hit.index : left;
      text += prefix + value.slice(a, boundary(value, Math.min(right, a + room))) + "\n";
      positions.push(hit.index);
    }
    return { ...info, text, positions, truncated: false };
  }
  if (file.mode === "outline") {
    const hints: string[] = [];
    if (html) {
      hints.push("HTML. Tables: " + (source.match(/<table\b/gi)?.length ?? 0) + ". Scripts: " + (source.match(/<script\b/gi)?.length ?? 0) + ".");
      if (rendered?.title) hints.push(rendered.title.slice(0, 140));
      if (rendered && /<script\b/i.test(source)) hints.push("Embedded data may require find with view=source. Scripts were not executed.");
    }
    const offset = Math.max(1, Math.floor(limit / 5));
    const parts = new Set([0, 0.25, 0.5, 0.75, 1].map((f) => boundary(value, Math.floor((value.length - offset) * f))));
    const text = value.length < limit / 2 ? value : [...parts].map((i) => "[" + i + "] " + value.slice(i, boundary(value, i + offset))).join("\n");
    return {
      ...info,
      from: 0,
      text: [...hints, text].join("\n").slice(0, limit),
      truncated: value.length >= limit / 2 || hints.join("\n").length + 1 + text.length > limit,
    };
  }
  const end = boundary(value, start + limit);
  return { ...info, text: value.slice(start, end), ...(end < value.length ? { next: end } : {}), truncated: end < value.length };
}

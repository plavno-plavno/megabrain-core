import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, isAbsolute } from "node:path";
import { z } from "zod";
import mammoth from "mammoth";

export const mediaKinds = z
  .array(z.enum(["document", "image", "voice"]))
  .max(3)
  .default([]);
export type MediaKind = z.infer<typeof mediaKinds>[number];
export type Attachment = { kind: MediaKind; id: string; size: number; name: string };
export type Extracted = { text: string; bytes: Buffer; mime: string };
export const maxBytes = 8 * 1024 * 1024;
const file = z.object({
  file_id: z.string(),
  file_size: z.number().int().positive(),
  file_name: z.string().optional(),
});
const native = z.object({ id: z.number().int().positive(), size: z.number().int().positive() });
const bot = z.object({ document: file.optional(), voice: file.optional(), photo: z.array(file).optional() });
const td = z.object({
  document: z.object({ document: native, file_name: z.string() }).optional(),
  voice_note: z.object({ voice: native }).optional(),
  photo: z.object({ sizes: z.array(z.object({ photo: native })) }).optional(),
});
function make(kind: MediaKind, id: string, size: number, name?: string): Attachment | undefined {
  if (size > maxBytes) return;
  return {
    kind,
    id,
    size,
    name: (name || (kind === "voice" ? "voice.ogg" : "image.jpg")).replace(/[\\/\p{Cc}]/gu, "_").slice(-180),
  };
}
export function attachment(raw: unknown, mode: "account" | "bot"): Attachment | undefined {
  if (mode === "bot") {
    const b = bot.safeParse(raw).data;
    const f = b?.voice ?? b?.document ?? b?.photo?.at(-1);
    if (f) return make(b?.voice ? "voice" : b?.document ? "document" : "image", f.file_id, f.file_size, f.file_name);
  } else {
    const b = td.safeParse(raw).data;
    const f = b?.voice_note?.voice ?? b?.document?.document ?? b?.photo?.sizes.at(-1)?.photo;
    if (f)
      return make(
        b?.voice_note ? "voice" : b?.document ? "document" : "image",
        String(f.id),
        f.size,
        b?.document?.file_name,
      );
  }
}
const exec = promisify(execFile);
export async function extract(a: Attachment, bytes: Buffer): Promise<Extracted> {
  if (!bytes.length || bytes.length > maxBytes) throw new Error("invalid_size");
  const dir = await mkdtemp(join(tmpdir(), "meridian-media-"));
  const path = join(dir, "input");
  const run = async (program: string, args: string[]) =>
    (await exec(program, args, { timeout: 90000, maxBuffer: 1024 * 1024, encoding: "utf8", cwd: dir })).stdout;
  const ocr = (file: string) => run("tesseract", [file, "stdout", "-l", process.env.MB_OCR_LANGS || "rus+eng"]);
  try {
    await writeFile(path, bytes, { mode: 0o600 });
    let text: string,
      mime = "text/plain";
    if (a.kind === "voice") {
      const model = process.env.MB_CONNECTORS_WHISPER_MODEL;
      if (!model || !isAbsolute(model) || bytes.subarray(0, 4).toString() !== "OggS")
        throw new Error("voice_unavailable");
      await run("whisper", [
        path,
        "--model",
        model,
        "--output_format",
        "txt",
        "--output_dir",
        dir,
        "--verbose",
        "False",
      ]);
      text = await readFile(join(dir, "input.txt"), "utf8");
      mime = "audio/ogg";
    } else if (a.kind === "image") {
      mime = bytes[0] === 0x89 ? "image/png" : "image/jpeg";
      text = await ocr(path);
    } else if (/\.pdf$/i.test(a.name)) {
      text = await run("pdftotext", ["-l", "60", path, "-"]);
      if (!text.trim()) {
        await run("pdftoppm", ["-l", "8", "-scale-to", "1800", "-png", path, "page"]);
        const { readdir } = await import("node:fs/promises");
        for (const page of (await readdir(dir)).filter((n) => n.endsWith(".png")).sort())
          text += "\n" + (await ocr(join(dir, page)));
      }
    } else if (/\.docx$/i.test(a.name)) {
      text = (await mammoth.extractRawText({ buffer: bytes })).value;
    } else if (/\.(txt|md|csv|tsv)$/i.test(a.name)) text = bytes.toString("utf8");
    else throw new Error("unsupported_file");
    return { text: text.replaceAll("\0", "").trim().slice(0, 60000), bytes, mime };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

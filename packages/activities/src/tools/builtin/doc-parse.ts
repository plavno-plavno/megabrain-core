import mammoth from "mammoth";
import { extractText, getDocumentProxy } from "unpdf";
import { z } from "zod";
import { ToolError, type ToolCallContext, type ToolHandler } from "../types.js";

/** Откуда взять документ: ссылка хранилища платформы или файл пространства пользователя. */
export const DocParseInput = z.union([
  z.object({ ref: z.string().regex(/^blob:\/\//) }),
  z.object({ path: z.string().min(1) }),
]);
export type DocParseInput = z.infer<typeof DocParseInput>;

export interface DocumentBytes {
  readonly bytes: Uint8Array;
  readonly name: string;
  readonly mediaType?: string;
}

/** Получение байтов документа; путь пространства разрешает Space-сервис с правами запуска. */
export type DocumentSource = (input: DocParseInput, ctx: ToolCallContext) => Promise<DocumentBytes>;

export interface DocParseResult {
  readonly name: string;
  readonly format: "pdf" | "docx" | "text";
  readonly pages?: number;
  readonly text: string;
  readonly truncated: boolean;
}

const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46]; // %PDF
const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04]; // PK..

function startsWith(bytes: Uint8Array, magic: readonly number[]): boolean {
  return magic.every((b, i) => bytes[i] === b);
}

/** Встроенный инструмент `doc.parse` в очереди `docs` (задача 6.5): текст из PDF, DOCX и текстовых файлов. */
export function docParseTool(source: DocumentSource, opts: { maxChars?: number } = {}): ToolHandler {
  const maxChars = opts.maxChars ?? 500_000;
  return {
    name: "doc.parse",
    async execute(_key, rawInput, ctx): Promise<DocParseResult> {
      const input = DocParseInput.safeParse(rawInput);
      if (!input.success) throw new ToolError("invalid_input", "expected { ref } or { path }");
      const doc = await source(input.data, ctx);
      ctx.heartbeat();
      let format: DocParseResult["format"];
      let text: string;
      let pages: number | undefined;
      if (startsWith(doc.bytes, PDF_MAGIC)) {
        format = "pdf";
        const pdf = await getDocumentProxy(new Uint8Array(doc.bytes));
        const res = await extractText(pdf, { mergePages: true });
        text = res.text;
        pages = res.totalPages;
      } else if (startsWith(doc.bytes, ZIP_MAGIC) && (/\.docx$/i.test(doc.name) || /wordprocessingml/i.test(doc.mediaType ?? ""))) {
        format = "docx";
        const res = await mammoth.extractRawText({ buffer: Buffer.from(doc.bytes) });
        text = res.value;
      } else if (/^text\/|json|xml|csv/i.test(doc.mediaType ?? "") || /\.(txt|md|csv|json|xml)$/i.test(doc.name)) {
        format = "text";
        text = new TextDecoder().decode(doc.bytes);
      } else {
        throw new ToolError("unsupported_format", `cannot parse ${doc.name}`);
      }
      const truncated = text.length > maxChars;
      return { name: doc.name, format, ...(pages !== undefined ? { pages } : {}), text: truncated ? text.slice(0, maxChars) : text, truncated };
    },
  };
}

/** Источник документов из хранилища платформы (`blob://`). */
export function blobDocumentSource(blobs: { getBytes(ref: string): Promise<Uint8Array> }): DocumentSource {
  return async (input) => {
    if (!("ref" in input)) throw new ToolError("unsupported_source", "space paths need the Space service");
    return { bytes: await blobs.getBytes(input.ref), name: input.ref.split("/").pop() ?? input.ref };
  };
}

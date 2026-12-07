/**
 * Аргументы и результаты локальных инструментов этапа 1 (`device.call` / `device.result`).
 * Файл адресуется парой «открытая папка + относительный путь»: клиент сам проверяет, что путь
 * не выходит за пределы папки (спека клиента `local-access-security`).
 */
import { z } from "zod";
import type { LocalToolName } from "./protocol.js";

const rootId = z.string().min(1).max(200);
/** Путь относительно открытой папки, через `/`. Пустая строка — сама папка. */
const relPath = z.string().max(4096);

export const FsListArgs = z.object({
  root: rootId,
  path: relPath.default(""),
  /** Курсор следующей страницы из прошлого ответа. */
  page: z.string().max(200).optional(),
});
export const FsEntry = z.object({
  name: z.string(),
  path: relPath,
  kind: z.enum(["file", "dir"]),
  size: z.number().int().nonnegative().optional(),
  modifiedAt: z.iso.datetime().optional(),
});
export const FsListResult = z.object({ entries: z.array(FsEntry).max(1000), nextPage: z.string().max(200).optional() });

export const FsStatArgs = z.object({ root: rootId, path: relPath });
export const FsStatResult = FsEntry;

export const FsSearchArgs = z.object({
  root: rootId,
  query: z.string().min(1).max(1000),
  path: relPath.default(""),
  /** Искать в содержимом, а не только в именах. */
  content: z.boolean().default(false),
  limit: z.number().int().min(1).max(200).default(50),
});
export const FsSearchResult = z.object({
  matches: z
    .array(z.object({ path: relPath, kind: z.enum(["file", "dir"]), snippet: z.string().max(1000).optional() }))
    .max(200),
  truncated: z.boolean(),
});

export const FsReadArgs = z.object({
  root: rootId,
  path: relPath.min(1),
  /** Смещение в символах извлечённого текста. */
  offset: z.number().int().nonnegative().default(0),
  /** Сколько символов вернуть; клиент ограничивает сверху своим пределом. */
  length: z.number().int().positive().max(262_144).optional(),
});
export const FsReadResult = z.object({
  text: z.string(),
  offset: z.number().int().nonnegative(),
  /** Полная длина извлечённого текста, если известна. */
  total: z.number().int().nonnegative().optional(),
  truncated: z.boolean(),
  mediaType: z.string().max(200).optional(),
});

export const FsUploadArgs = z.object({
  root: rootId,
  path: relPath.min(1),
  /** Временная ссылка Space-сервиса на загрузку ровно одного объекта (PUT). */
  uploadUrl: z.url(),
  /** Путь объекта в пространстве пользователя, только внутри `inbox/`. */
  targetPath: z.string().startsWith("inbox/").max(1024),
  /** Срок действия ссылки (ISO 8601). */
  expiresAt: z.iso.datetime(),
  maxBytes: z.number().int().positive(),
});
/** Клиент сообщает только размер и хэш; загрузку в Space подтверждает платформа (design, решение 10). */
export const FsUploadResult = z.object({
  size: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

export const LOCAL_TOOL_SCHEMAS = {
  "fs.list": { args: FsListArgs, result: FsListResult },
  "fs.stat": { args: FsStatArgs, result: FsStatResult },
  "fs.search": { args: FsSearchArgs, result: FsSearchResult },
  "fs.read": { args: FsReadArgs, result: FsReadResult },
  "fs.upload": { args: FsUploadArgs, result: FsUploadResult },
} as const satisfies Record<LocalToolName, { args: z.ZodType; result: z.ZodType }>;

export type FsListArgs = z.input<typeof FsListArgs>;
export type FsReadArgs = z.input<typeof FsReadArgs>;
export type FsReadResult = z.infer<typeof FsReadResult>;
export type FsUploadArgs = z.infer<typeof FsUploadArgs>;
export type FsUploadResult = z.infer<typeof FsUploadResult>;

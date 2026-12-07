import { createHash } from "node:crypto";

/**
 * Нормализация текста страницы перед хэшем (design, решение 11): несущественное — метки времени,
 * счётчики просмотров, лишние пробелы — не должно менять хэш и будить модель.
 */
export function normalizeForHash(text: string): string {
  return text
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?\b/g, " ")
    .replace(/\b\d{1,2}:\d{2}(:\d{2})?\b/g, " ")
    // \b в JavaScript не знает кириллицы — граница слова через Unicode-классы.
    .replace(/(?<![\p{L}\p{N}])(просмотр\p{L}*|views?|обновлено|updated)\s*:?\s*\d+[\d\s]*/giu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export function contentHash(text: string): string {
  return createHash("sha256").update(normalizeForHash(text)).digest("hex");
}

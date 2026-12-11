import { createHash } from "node:crypto";

/**
 * Page text normalization before hashing (design, decision 11): noise — timestamps,
 * view counters, extra whitespace — should not change the hash and wake the model.
 */
export function normalizeForHash(text: string): string {
  return text
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?\b/g, " ")
    .replace(/\b\d{1,2}:\d{2}(:\d{2})?\b/g, " ")
    // \b in JavaScript does not recognize Cyrillic — use Unicode property classes for word boundaries.
    .replace(/(?<![\p{L}\p{N}])(просмотр\p{L}*|views?|обновлено|updated)\s*:?\s*\d+[\d\s]*/giu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export function contentHash(text: string): string {
  return createHash("sha256").update(normalizeForHash(text)).digest("hex");
}

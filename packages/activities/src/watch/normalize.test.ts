import { describe, expect, it } from "vitest";
import { htmlToText } from "../tools/builtin/html-text.js";
import { contentHash, normalizeForHash } from "./normalize.js";

// Task 12.4: normalization before hashing.
describe("watches: Дешёвая проверка по хэшу", () => {
  it("watches: Содержимое не изменилось — хэш тот же", () => {
    expect(contentHash("Цена 100 ₽")).toBe(contentHash("Цена 100 ₽"));
  });

  it("watches: Изменилась только несущественная разметка — хэш тот же", () => {
    const a = htmlToText('<html><head><script>track(1)</script><style>.a{}</style></head><body><div class="x" data-ts="1"><p>Цена 100</p></div><span>Обновлено: 12:31</span></body></html>');
    const b = htmlToText('<html><head><script>track(2)</script></head><body><div class="y"><p>Цена   100</p></div><span>Обновлено: 18:02</span><!-- c --></body></html>');
    expect(contentHash(`${a.title}\n${a.text}`)).toBe(contentHash(`${b.title}\n${b.text}`));
  });

  it("watches: существенное изменение меняет хэш", () => {
    expect(contentHash("Цена 100")).not.toBe(contentHash("Цена 90"));
  });

  it("метки времени и счётчики просмотров убираются", () => {
    expect(normalizeForHash("Акция 2026-12-07T10:00:00Z просмотров: 1 234 до 23:59")).toBe("акция до");
  });
});

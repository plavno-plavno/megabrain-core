const MASK = "[secret]";

/** Вырезает значения секретов из текста (спека `tool-execution`, «Изоляция секретов»). Короткие значения не трогает. */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of secrets) {
    if (s.length < 6) continue;
    out = out.split(s).join(MASK);
    // Секрет может прийти экранированным внутри JSON.
    const escaped = JSON.stringify(s).slice(1, -1);
    if (escaped !== s) out = out.split(escaped).join(MASK);
  }
  return out;
}

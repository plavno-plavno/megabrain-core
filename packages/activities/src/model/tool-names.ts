/**
 * Имена инструментов для провайдера. Ключи платформы содержат `:`, `/`, `.`, `@`, а провайдеры допускают
 * только `[a-zA-Z0-9_-]{1,64}`. Перевод однозначный: в таблице хранится соответствие в обе стороны.
 */
export class ToolNameMap {
  private readonly toProvider = new Map<string, string>();
  private readonly toKey = new Map<string, string>();

  constructor(keys: readonly string[]) {
    for (const key of keys) {
      let base = key.replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 60) || "tool";
      let name = base;
      for (let i = 2; this.toKey.has(name); i += 1) name = `${base.slice(0, 57)}_${i}`;
      base = name;
      this.toProvider.set(key, base);
      this.toKey.set(base, key);
    }
  }

  providerName(key: string): string {
    const n = this.toProvider.get(key);
    if (!n) throw new Error(`unknown tool key ${key}`);
    return n;
  }

  /** Ключ платформы по имени от модели; `undefined` — модель назвала инструмент, которого ей не давали. */
  key(providerName: string): string | undefined {
    return this.toKey.get(providerName);
  }
}

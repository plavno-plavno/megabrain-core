const MASK = "[secret]";

/** Strips secret values from text (spec `tool-execution`, "Secret isolation"). Leaves short values untouched. */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of secrets) {
    if (s.length < 6) continue;
    out = out.split(s).join(MASK);
    // A secret may arrive escaped inside JSON.
    const escaped = JSON.stringify(s).slice(1, -1);
    if (escaped !== s) out = out.split(escaped).join(MASK);
  }
  return out;
}

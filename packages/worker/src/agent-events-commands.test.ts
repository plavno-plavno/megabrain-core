import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Спека `agent-events`, «Команды не идут через шину»: ядро только публикует в mb.agent.events и ничего из него не читает.
const root = fileURLToPath(new URL("../../", import.meta.url));
const sources = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = join(dir, d.name);
    if (d.isDirectory()) return d.name === "node_modules" || d.name === "dist" ? [] : sources(p);
    return p.endsWith(".ts") && !p.endsWith(".test.ts") ? [p] : [];
  });

describe("agent-events: Команды не идут через шину", () => {
  it("agent-events: Постороннее сообщение в топике — потребителя mb.agent.events в ядре нет, запуск по нему невозможен", () => {
    const files = sources(root).filter((f) => /AGENT_EVENTS_TOPIC|mb\.agent\.events/.test(readFileSync(f, "utf8")));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const text = readFileSync(f, "utf8");
      // Топик упоминается только у производителя: никаких Consumer/subscribe рядом с ним.
      expect(/new Consumer|\.consume\(|subscribe\(/.test(text) && /AGENT_EVENTS_TOPIC/.test(text), f).toBe(false);
    }
  });
});

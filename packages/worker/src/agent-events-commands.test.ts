import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Spec `agent-events`, "Commands do not go through the bus": core only publishes to mb.agent.events and never reads from it.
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
      // The topic is referenced only on the producer side: no Consumer/subscribe anywhere near it.
      expect(/new Consumer|\.consume\(|subscribe\(/.test(text) && /AGENT_EVENTS_TOPIC/.test(text), f).toBe(false);
    }
  });
});

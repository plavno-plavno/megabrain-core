import assert from "node:assert/strict";
import test from "node:test";
import { buildAgentContext, loadSkill, MemoryBlobStore } from "@megabrain/activities";
import { AgentSpec } from "@megabrain/contracts";
import { atlasHelp } from "./index.ts";

test("Atlas advertises the guide but loads its body only on request", async () => {
  const blobs = new MemoryBlobStore();
  const other = { name: "other", description: "Existing skill", ref: "blob://other" };
  const cfg = await atlasHelp(blobs, "Original instructions", [other]);
  const spec = AgentSpec.parse({
    id: "harness", version: 1, tools: [], owner: { tenant: "acme", createdBy: "user:1" },
    model: { provider: "deepseek", id: "deepseek-flash" },
    limits: { maxSteps: 30, maxTokens: 200000, timeout: "10m" }, ...cfg,
  });
  const { system, skills } = await buildAgentContext(spec, blobs);
  assert.deepEqual(skills.map((s) => s.name), ["other", "meridian-help"]);
  assert.match(system, /^Original instructions/);
  assert.match(system, /skill\.load/);
  assert.match(system, /базовая функция в любом чате/);
  assert.match(system, /Новый диалог/);
  assert.doesNotMatch(system, /Орбита/);
  const guide = await loadSkill(spec, "meridian-help", blobs);
  assert.ok(guide);
  for (const label of ["Орбита", "Новый ответ в ветке", "Наблюдатель", "Подключить контекст", "Отменить поручение", "Аккаунт по QR", "Новый диалог", "Перекинь меня в новый диалог", "#mac-help"]) {
    assert.ok(guide.includes(label), label);
  }
  assert.doesNotMatch(guide, /Навигация с Атласом/);
  const text = await blobs.getText(cfg.instructions);
  assert.deepEqual(await atlasHelp(blobs, text, cfg.skills), cfg);
  const next = await atlasHelp(blobs, "Changed instructions", cfg.skills);
  assert.notEqual(next.instructions, cfg.instructions);
  assert.equal(await blobs.getText(cfg.instructions), text);
  assert.deepEqual(next.skills, cfg.skills);
});

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentSpec } from "@megabrain/contracts";
import { afterEach, describe, expect, it } from "vitest";
import {
  getPageBuilderAgentSkills,
  KIND_TO_SKILL,
  loadFoundationBlock,
  loadPageBuilderInstructions,
  loadPageSkills,
  loadThirdPartyNotices,
  PACKAGE_NAME,
  packageRootDir,
  PAGE_KINDS,
  PAGE_SKILL_NAMES,
  pageBuilderSpecBlobs,
} from "./index.js";

const syncScript = path.join(packageRootDir(), "scripts", "sync-skills.mjs");
const tmpDirs: string[] = [];

function makeTempCopy(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-page-skills-"));
  tmpDirs.push(dir);
  for (const rel of ["package.json", "THIRD_PARTY_NOTICES", "blocks", "skills", "instructions"]) {
    fs.cpSync(path.join(packageRootDir(), rel), path.join(dir, rel), { recursive: true });
  }
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("page-skills-pack: Семь адаптированных платформенных скиллов генерации страниц", () => {
  it("экспортирует ровно 7 скиллов, соответствующих каждому kind, и валидных для AgentSpec.skills", () => {
    expect(PACKAGE_NAME).toBe("@megabrain/page-skills");
    const skills = loadPageSkills();
    expect(skills.map((s) => s.name)).toEqual([...PAGE_SKILL_NAMES]);
    for (const kind of PAGE_KINDS) {
      const skillName = KIND_TO_SKILL[kind];
      const skill = skills.find((s) => s.name === skillName);
      expect(skill).toBeDefined();
      expect(skill?.kind).toBe(kind);
      expect(skill?.description.length).toBeGreaterThan(20);
      expect(skill?.description.length).toBeLessThanOrEqual(1000);
    }

    const index = getPageBuilderAgentSkills();
    const spec = AgentSpec.parse({
      id: "page-builder",
      version: 1,
      owner: { tenant: "acme", createdBy: "platform" },
      model: { provider: "deepseek", id: "deepseek-chat" },
      instructions: "blob://specs/page-builder/1/instructions.md",
      skills: [...index],
      tools: [
        { ref: "registry:page.write_files@1", approval: "never" },
        { ref: "registry:page.load_data@1", approval: "never" },
        { ref: "registry:page.build@1", approval: "never" },
        { ref: "registry:page.behave@1", approval: "never" },
        { ref: "registry:page.check@1", approval: "never" },
        { ref: "registry:page.review@1", approval: "never" },
        { ref: "registry:page.snapshot@1", approval: "never" },
      ],
      limits: { maxSteps: 80, maxTokens: 8_000_000, timeout: "15m" },
    });
    expect(spec.skills).toHaveLength(7);

    const blobs = pageBuilderSpecBlobs(1);
    expect(Object.keys(blobs)).toHaveLength(8);
    expect(blobs["blob://specs/page-builder/1/instructions.md"]).toContain("analyze");
    expect(blobs["blob://specs/page-builder/1/instructions.md"]).toContain("page.snapshot@1");
  });

  it("инструкции page-builder описывают критерии приёмки, решения по результату и инструменты", () => {
    const instr = loadPageBuilderInstructions();
    for (const token of [
      "analyze",
      "plan",
      "generate",
      "behavior",
      "check",
      "visual",
      "acceptanceCriteria",
      "edits",
      "restore:true",
      "position",
      "до 8 сборок",
      "repair",
      "refine",
      "accept",
      "RUNTIME_ERROR",
      "snapshot",
      "page.load_data@1",
      "page.write_files@1",
      "page.build@1",
      "page.behave@1",
      "page.check@1",
      "page.review@1",
      "page.snapshot@1",
      "skill.load",
    ]) {
      expect(instr).toContain(token);
    }
  });
});

describe("page-skills-pack: Единый блок фундамента, контроль дрифта и атрибуция MIT", () => {
  it("Синхронизированные блоки проходят проверку CI (sync-skills.mjs --check)", () => {
    const out = execFileSync(process.execPath, [syncScript, "--check"], { encoding: "utf8" });
    expect(out).toContain("OK: 7 page skills");
    const foundation = loadFoundationBlock();
    for (const skill of loadPageSkills()) {
      expect(skill.content).toContain(`<!-- block:foundation -->\n${foundation}\n<!-- /block:foundation -->`);
    }
  });

  it("Обнаружение расхождения в одном из скиллов при ручном изменении блока foundation", () => {
    const copy = makeTempCopy();
    const target = path.join(copy, "skills", "page-report", "SKILL.md");
    const mutated = fs
      .readFileSync(target, "utf8")
      .replace("<!-- block:foundation -->\n", "<!-- block:foundation -->\nDRIFTED LINE\n");
    fs.writeFileSync(target, mutated, "utf8");

    let failed = false;
    let stderr = "";
    try {
      execFileSync(process.execPath, [syncScript, "--check", "--root", copy], { encoding: "utf8", stdio: "pipe" });
    } catch (err) {
      failed = true;
      stderr = String((err as { stderr?: string }).stderr ?? "");
    }
    expect(failed).toBe(true);
    expect(stderr).toContain("skills/page-report/SKILL.md");
    expect(stderr).toContain("drifted");
  });

  it("Лицензионная атрибуция исходного пакета присутствует в THIRD_PARTY_NOTICES", () => {
    const notices = loadThirdPartyNotices();
    expect(notices).toContain("MIT License");
    expect(notices).toContain("f-labs-io/agent-html-skills");
    expect(notices).toContain("Fiverr Labs");
    expect(notices).toContain("Copyright (c) 2026 f-labs-io");
  });
});

describe("page-skills-pack: Полное удаление Claude-Code-специфичных и сетевых механизмов", () => {
  it("Автоматическая проверка текстов скиллов на запрещённые механизмы отклоняет маркеры Claude Code, CDN и localStorage", () => {
    const forbiddenSamples = [
      "Pre-flight",
      "html-skills-listen",
      "html-skills-stop",
      "Monitor",
      "AskUserQuestion",
      "Publish to Claude.ai",
      "$TMPDIR",
      "Google Fonts",
      "https://cdn.jsdelivr.net/npm/chart.js",
      "localStorage",
      "clipboard fallback",
    ];
    for (const sample of forbiddenSamples) {
      const copy = makeTempCopy();
      const target = path.join(copy, "skills", "page-analytics", "SKILL.md");
      fs.appendFileSync(target, `\nNote: ${sample}\n`, "utf8");
      let failed = false;
      try {
        execFileSync(process.execPath, [syncScript, "--check", "--root", copy], { encoding: "utf8", stdio: "pipe" });
      } catch {
        failed = true;
      }
      expect(failed, `expected sync-skills --check to reject forbidden marker "${sample}"`).toBe(true);
    }
  });
});

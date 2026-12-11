import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PACKAGE_NAME = "@megabrain/page-skills";

export const PAGE_KINDS = ["report", "presentation", "dashboard", "diagram", "timeline", "comparison", "spec"] as const;
export type PageKind = (typeof PAGE_KINDS)[number];

export const PAGE_SKILL_NAMES = [
  "page-report",
  "page-presentation",
  "page-analytics",
  "page-diagrams",
  "page-timeline",
  "page-comparison",
  "page-spec",
] as const;
export type PageSkillName = (typeof PAGE_SKILL_NAMES)[number];

export const KIND_TO_SKILL: Readonly<Record<PageKind, PageSkillName>> = {
  report: "page-report",
  presentation: "page-presentation",
  dashboard: "page-analytics",
  diagram: "page-diagrams",
  timeline: "page-timeline",
  comparison: "page-comparison",
  spec: "page-spec",
};

export interface PageSkillEntry {
  readonly name: PageSkillName;
  readonly description: string;
  readonly kind: PageKind;
  readonly version: string;
  readonly ref: string;
  readonly content: string;
  readonly filePath: string;
}

export interface AgentSkillIndexEntry {
  readonly name: PageSkillName;
  readonly description: string;
  readonly ref: string;
}

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FRONTMATTER_RE = /^---\n([\s\S]*?)\n---\n/;

function parseSimpleFrontmatter(fmText: string): { name: string; description: string; version: string; kind: PageKind } {
  const lines = fmText.split("\n");
  const data: Record<string, string | Record<string, string>> = {};
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (!line.trim() || line.trimStart().startsWith("#")) {
      i += 1;
      continue;
    }
    const m = /^([A-Za-z_][\w-]*):(.*)$/.exec(line);
    if (!m) {
      i += 1;
      continue;
    }
    const key = m[1]!;
    const rest = m[2]!.trim();
    if (rest === ">" || rest === ">-" || rest === "|" || rest === "|-") {
      const block: string[] = [];
      i += 1;
      while (i < lines.length && ((lines[i] ?? "").startsWith("  ") || !(lines[i] ?? "").trim())) {
        const ln = lines[i] ?? "";
        block.push(ln.startsWith("  ") ? ln.slice(2) : "");
        i += 1;
      }
      while (block.length > 0 && !block[block.length - 1]?.trim()) block.pop();
      data[key] = rest.startsWith(">") ? block.map((s) => s.trim()).filter(Boolean).join(" ") : block.join("\n");
      continue;
    }
    if (rest === "") {
      const sub: Record<string, string> = {};
      i += 1;
      while (i < lines.length && (lines[i] ?? "").startsWith("  ")) {
        const sm = /^ {2}([A-Za-z_][\w-]*):\s*(.*)$/.exec(lines[i] ?? "");
        if (sm) sub[sm[1]!] = sm[2]!.trim().replace(/^["']|["']$/g, "");
        i += 1;
      }
      data[key] = sub;
      continue;
    }
    data[key] = rest.replace(/^["']|["']$/g, "");
    i += 1;
  }
  const meta = (typeof data.metadata === "object" ? data.metadata : {}) as Record<string, string>;
  return {
    name: String(data.name ?? ""),
    description: String(data.description ?? ""),
    version: String(meta.version ?? "0.1.0"),
    kind: (meta.kind as PageKind) ?? "report",
  };
}

export function packageRootDir(): string {
  return PACKAGE_ROOT;
}

/** Loads all 7 platform page-generation skills from disk. */
export function loadPageSkills(specVersion = 1): readonly PageSkillEntry[] {
  return PAGE_SKILL_NAMES.map((skillName) => {
    const filePath = path.join(PACKAGE_ROOT, "skills", skillName, "SKILL.md");
    const content = fs.readFileSync(filePath, "utf8");
    const match = FRONTMATTER_RE.exec(content);
    if (!match?.[1]) {
      throw new Error(`page skill ${skillName} is missing YAML frontmatter`);
    }
    const fm = parseSimpleFrontmatter(match[1]);
    return {
      name: skillName,
      description: fm.description,
      kind: fm.kind,
      version: fm.version,
      ref: `blob://specs/page-builder/${specVersion}/skills/${skillName}.md`,
      content,
      filePath,
    };
  });
}

/** Loads a single platform page skill by name. */
export function getPageSkill(name: PageSkillName, specVersion = 1): PageSkillEntry {
  const found = loadPageSkills(specVersion).find((s) => s.name === name);
  if (!found) throw new Error(`unknown page skill: ${name}`);
  return found;
}

/** Returns the AgentSpec.skills index entries for the `page-builder` system agent. */
export function getPageBuilderAgentSkills(specVersion = 1): readonly AgentSkillIndexEntry[] {
  return loadPageSkills(specVersion).map(({ name, description, ref }) => ({ name, description, ref }));
}

/** Loads the system instructions for the `page-builder` agent. */
export function loadPageBuilderInstructions(): string {
  return fs.readFileSync(path.join(PACKAGE_ROOT, "instructions", "page-builder.md"), "utf8");
}

/** Loads the single-sourced HTML output foundation block. */
export function loadFoundationBlock(): string {
  return fs.readFileSync(path.join(PACKAGE_ROOT, "blocks", "foundation.md"), "utf8").trim();
}

/** Loads the MIT attribution notice file. */
export function loadThirdPartyNotices(): string {
  return fs.readFileSync(path.join(PACKAGE_ROOT, "THIRD_PARTY_NOTICES"), "utf8");
}

/** Returns all blob entries needed to seed `page-builder` instructions and 7 skills into a BlobStore. */
export function pageBuilderSpecBlobs(specVersion = 1): Readonly<Record<string, string>> {
  const out: Record<string, string> = {
    [`blob://specs/page-builder/${specVersion}/instructions.md`]: loadPageBuilderInstructions(),
  };
  for (const skill of loadPageSkills(specVersion)) {
    out[skill.ref] = skill.content;
  }
  return out;
}

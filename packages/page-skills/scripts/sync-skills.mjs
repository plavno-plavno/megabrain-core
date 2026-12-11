#!/usr/bin/env node
/**
 * Synchronize and validate @megabrain/page-skills SKILL.md files.
 *
 * Usage:
 *   node packages/page-skills/scripts/sync-skills.mjs --write [--root <dir>]
 *   node packages/page-skills/scripts/sync-skills.mjs --check [--root <dir>]
 */
import console from "node:console";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const EXPECTED_SKILLS = [
  "page-report",
  "page-presentation",
  "page-analytics",
  "page-diagrams",
  "page-timeline",
  "page-comparison",
  "page-spec",
];

export const DESCRIPTION_LIMIT = 1000;

export const FORBIDDEN_PATTERNS = [
  { label: "Pre-flight", re: /pre-flight/i },
  { label: "html-skills-listen", re: /html-skills-listen/i },
  { label: "html-skills-stop", re: /html-skills-stop/i },
  { label: "Monitor", re: /\bMonitor\b/ },
  { label: "AskUserQuestion", re: /AskUserQuestion/ },
  { label: "Publish to Claude.ai", re: /Publish to Claude\.ai/i },
  { label: "submitToClaude", re: /submitToClaude/ },
  { label: "__CLAUDE_SUBMIT_URL__", re: /__CLAUDE_SUBMIT_URL__/ },
  { label: "CLAUDE_PLUGIN_ROOT", re: /CLAUDE_PLUGIN_ROOT/ },
  { label: "$TMPDIR", re: /\$TMPDIR/ },
  { label: "Google Fonts", re: /google\s+fonts/i },
  { label: "fonts.googleapis.com", re: /fonts\.googleapis\.com/i },
  { label: "fonts.gstatic.com", re: /fonts\.gstatic\.com/i },
  { label: "CDN", re: /\bCDN\b|cdn\.jsdelivr\.net|unpkg\.com|cdnjs\.cloudflare\.com/i },
  { label: "localStorage", re: /\blocalStorage\b/ },
  { label: "sessionStorage", re: /\bsessionStorage\b/ },
  { label: "clipboard fallback", re: /clipboard\s+fallback|copyToClipboard|submit-handler\.js|\bexecCommand\b/i },
];

const FRONTMATTER_RE = /^---\n([\s\S]*?)\n---\n/;
const BLOCK_RE = /<!-- block:([a-z-]+) -->\n([\s\S]*?)\n<!-- \/block:\1 -->/g;

function unquote(raw) {
  const s = raw.trim();
  if (s.length >= 2 && s[0] === s[s.length - 1] && (s[0] === '"' || s[0] === "'")) {
    return s.slice(1, -1);
  }
  return s;
}

export function parseFrontmatter(fmText) {
  const lines = fmText.split("\n");
  const data = {};
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim() || line.trimStart().startsWith("#")) {
      i += 1;
      continue;
    }
    const m = /^([A-Za-z_][\w-]*):(.*)$/.exec(line);
    if (!m) throw new Error(`line ${i + 1}: expected 'key: value', got ${JSON.stringify(line)}`);
    const key = m[1];
    const rest = m[2].trim();
    if (rest === ">" || rest === ">-" || rest === "|" || rest === "|-") {
      const block = [];
      i += 1;
      while (i < lines.length && (lines[i].startsWith("  ") || !lines[i].trim())) {
        block.push(lines[i].startsWith("  ") ? lines[i].slice(2) : "");
        i += 1;
      }
      while (block.length > 0 && !block[block.length - 1].trim()) block.pop();
      let value;
      if (rest.startsWith(">")) {
        const paragraphs = [];
        let cur = [];
        for (const ln of block) {
          if (ln.trim()) {
            cur.push(ln.trim());
          } else {
            paragraphs.push(cur.join(" "));
            cur = [];
          }
        }
        paragraphs.push(cur.join(" "));
        value = paragraphs.join("\n");
      } else {
        value = block.join("\n");
      }
      data[key] = rest.endsWith("-") ? value : `${value}\n`;
      continue;
    }
    if (rest === "") {
      const sub = {};
      i += 1;
      while (i < lines.length && lines[i].startsWith("  ")) {
        const sm = /^ {2}([A-Za-z_][\w-]*):\s*(.*)$/.exec(lines[i]);
        if (!sm) throw new Error(`line ${i + 1}: expected nested 'key: value', got ${JSON.stringify(lines[i])}`);
        sub[sm[1]] = unquote(sm[2]);
        i += 1;
      }
      data[key] = sub;
      continue;
    }
    data[key] = unquote(rest);
    i += 1;
  }
  return data;
}

function readPackageVersion(rootDir) {
  const pkgPath = path.join(rootDir, "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  if (!/^\d+\.\d+\.\d+$/.test(pkg.version ?? "")) {
    throw new Error(`${pkgPath}: invalid semver version ${JSON.stringify(pkg.version)}`);
  }
  return pkg.version;
}

function readBlockTemplates(rootDir) {
  const blocksDir = path.join(rootDir, "blocks");
  const templates = {};
  if (!fs.existsSync(blocksDir)) return templates;
  for (const entry of fs.readdirSync(blocksDir).sort()) {
    if (!entry.endsWith(".md")) continue;
    const name = entry.slice(0, -3);
    templates[name] = fs.readFileSync(path.join(blocksDir, entry), "utf8").trim();
  }
  return templates;
}

function listSkillFiles(rootDir) {
  const skillsDir = path.join(rootDir, "skills");
  if (!fs.existsSync(skillsDir)) return [];
  const files = [];
  for (const dir of fs.readdirSync(skillsDir).sort()) {
    const skillPath = path.join(skillsDir, dir, "SKILL.md");
    if (fs.existsSync(skillPath)) files.push(skillPath);
  }
  return files;
}

function wrapBlock(name, content) {
  return `<!-- block:${name} -->\n${content}\n<!-- /block:${name} -->`;
}

function checkForbidden(label, text, errors) {
  for (const { label: marker, re } of FORBIDDEN_PATTERNS) {
    if (re.test(text)) {
      errors.push(`${label}: contains forbidden marker "${marker}"`);
    }
  }
}

export function checkSkills(rootDir = DEFAULT_ROOT) {
  const errors = [];
  const version = readPackageVersion(rootDir);
  const templates = readBlockTemplates(rootDir);

  if (!templates.foundation) {
    errors.push("blocks/foundation.md: missing required foundation block template");
  } else {
    checkForbidden("blocks/foundation.md", templates.foundation, errors);
  }

  const noticesPath = path.join(rootDir, "THIRD_PARTY_NOTICES");
  if (!fs.existsSync(noticesPath)) {
    errors.push("THIRD_PARTY_NOTICES: file is missing");
  } else {
    const notices = fs.readFileSync(noticesPath, "utf8");
    if (!notices.includes("MIT License")) errors.push("THIRD_PARTY_NOTICES: missing MIT License text");
    if (!notices.includes("f-labs-io/agent-html-skills")) errors.push("THIRD_PARTY_NOTICES: missing f-labs-io/agent-html-skills attribution");
    if (!notices.includes("Fiverr Labs")) errors.push("THIRD_PARTY_NOTICES: missing Fiverr Labs attribution");
  }

  const instrPath = path.join(rootDir, "instructions", "page-builder.md");
  if (!fs.existsSync(instrPath)) {
    errors.push("instructions/page-builder.md: file is missing");
  }

  const files = listSkillFiles(rootDir);
  const foundDirs = new Set(files.map((f) => path.basename(path.dirname(f))));
  for (const expected of EXPECTED_SKILLS) {
    if (!foundDirs.has(expected)) {
      errors.push(`skills/${expected}/SKILL.md: missing expected platform skill`);
    }
  }

  for (const filePath of files) {
    const rel = path.relative(rootDir, filePath);
    const dirName = path.basename(path.dirname(filePath));
    const text = fs.readFileSync(filePath, "utf8");
    const fmMatch = FRONTMATTER_RE.exec(text);
    if (!fmMatch) {
      errors.push(`${rel}: missing YAML frontmatter block`);
      continue;
    }
    const fmText = fmMatch[1];
    let fm;
    try {
      fm = parseFrontmatter(fmText);
    } catch (err) {
      errors.push(`${rel}: invalid frontmatter (${err instanceof Error ? err.message : String(err)})`);
      continue;
    }
    for (const key of ["name", "description", "license"]) {
      if (!fm[key]) errors.push(`${rel}: frontmatter must define "${key}"`);
    }
    if (fm.name && fm.name !== dirName) {
      errors.push(`${rel}: frontmatter name "${fm.name}" does not match directory "${dirName}"`);
    }
    if (typeof fm.description === "string" && fm.description.length > DESCRIPTION_LIMIT) {
      errors.push(`${rel}: description is ${fm.description.length} chars (limit ${DESCRIPTION_LIMIT})`);
    }
    const metaVersion = fm.metadata && typeof fm.metadata === "object" ? fm.metadata.version : undefined;
    if (!metaVersion) {
      errors.push(`${rel}: missing metadata.version (expected "${version}")`);
    } else if (metaVersion !== version) {
      errors.push(`${rel}: metadata.version "${metaVersion}" != package version "${version}" — run sync-skills.mjs --write`);
    }

    const body = text.slice(fmMatch[0].length);
    checkForbidden(rel, text, errors);

    const foundBlocks = {};
    BLOCK_RE.lastIndex = 0;
    let match;
    while ((match = BLOCK_RE.exec(body)) !== null) {
      const blockName = match[1];
      const blockContent = match[2];
      if (blockName in foundBlocks) {
        errors.push(`${rel}: block "${blockName}" appears more than once`);
      }
      foundBlocks[blockName] = blockContent;
      if (!(blockName in templates)) {
        errors.push(`${rel}: block "${blockName}" has no template in blocks/`);
      } else if (blockContent.trim() !== templates[blockName]) {
        errors.push(`${rel}: block "${blockName}" drifted from blocks/${blockName}.md — run sync-skills.mjs --write`);
      }
    }
    if (!("foundation" in foundBlocks)) {
      errors.push(`${rel}: missing required block "foundation"`);
    }
  }

  return { ok: errors.length === 0, errors, count: files.length, version };
}

export function writeSkills(rootDir = DEFAULT_ROOT) {
  const version = readPackageVersion(rootDir);
  const templates = readBlockTemplates(rootDir);
  const files = listSkillFiles(rootDir);
  const changed = [];

  for (const filePath of files) {
    const text = fs.readFileSync(filePath, "utf8");
    const fmMatch = FRONTMATTER_RE.exec(text);
    if (!fmMatch) {
      throw new Error(`${path.relative(rootDir, filePath)}: missing YAML frontmatter`);
    }
    let newFm = fmMatch[1];
    if (/^metadata:/m.test(newFm)) {
      if (/^ {2}version: /m.test(newFm)) {
        newFm = newFm.replace(/^ {2}version: .*$/m, `  version: "${version}"`);
      } else {
        newFm = newFm.replace(/^metadata:$/m, `metadata:\n  version: "${version}"`);
      }
    } else {
      newFm = `${newFm}\nmetadata:\n  version: "${version}"`;
    }
    const body = text.slice(fmMatch[0].length);
    const newBody = body.replace(
      /<!-- block:([a-z-]+) -->[\s\S]*?<!-- \/block:\1 -->/g,
      (full, blockName) => (blockName in templates ? wrapBlock(blockName, templates[blockName]) : full),
    );
    const newText = `---\n${newFm}\n---\n${newBody}`;
    if (newText !== text) {
      fs.writeFileSync(filePath, newText, "utf8");
      changed.push(path.relative(rootDir, filePath));
    }
  }

  const verification = checkSkills(rootDir);
  return { ...verification, changed };
}

function runCli() {
  const args = process.argv.slice(2);
  let mode = null;
  let rootDir = DEFAULT_ROOT;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--check") mode = "check";
    else if (args[i] === "--write") mode = "write";
    else if (args[i] === "--root" && args[i + 1]) {
      rootDir = path.resolve(args[i + 1]);
      i += 1;
    } else {
      console.error(`Unknown argument: ${args[i]}`);
      process.exit(2);
    }
  }
  if (!mode) {
    console.error("Usage: sync-skills.mjs (--check | --write) [--root <dir>]");
    process.exit(2);
  }
  if (mode === "write") {
    const res = writeSkills(rootDir);
    if (!res.ok) {
      for (const err of res.errors) console.error(`ERROR: ${err}`);
      process.exit(1);
    }
    if (res.changed.length > 0) {
      console.log(`Updated ${res.changed.length} skill file(s): ${res.changed.join(", ")}`);
    } else {
      console.log(`Already in sync (${res.count} skills at version "${res.version}")`);
    }
    process.exit(0);
  }
  const res = checkSkills(rootDir);
  if (!res.ok) {
    for (const err of res.errors) console.error(`ERROR: ${err}`);
    process.exit(1);
  }
  console.log(`OK: ${res.count} page skills at version "${res.version}", foundation blocks in sync`);
  process.exit(0);
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) runCli();

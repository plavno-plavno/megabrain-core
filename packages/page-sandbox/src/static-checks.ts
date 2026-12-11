/**
 * Static safety, document shell, air-gap network, storage, secret hygiene, and bundle-size checks.
 * Pure Node module (zero Electron dependency) so both unit tests and the sandbox server share it.
 */
import { MAX_BUNDLE_BYTES, type StaticCheckIssue } from "./types.js";

const ALLOWED_XML_NS = new Set([
  "http://www.w3.org/2000/svg",
  "http://www.w3.org/1999/xhtml",
  "http://www.w3.org/1999/xlink",
  "http://www.w3.org/XML/1998/namespace",
]);

/** Validates complete HTML document shell ordering (`doc-shell`). */
export function checkDocShell(html: string): StaticCheckIssue[] {
  const issues: StaticCheckIssue[] = [];
  const trimmed = html.trimStart();
  if (!/^<!doctype\s+html>/i.test(trimmed)) {
    issues.push({ rule: "doc-shell", severity: "error", file: "index.html", detail: "missing <!doctype html> declaration" });
  }
  if (!/<html\b[^>]*\blang\s*=\s*["'][a-z]{2,}(?:-[a-z0-9]+)*["']/i.test(html)) {
    issues.push({ rule: "doc-shell", severity: "error", file: "index.html", detail: "missing <html lang=\"...\"> attribute" });
  }
  const headMatch = /<head\b[^>]*>([\s\S]*?)<\/head>/i.exec(html);
  if (!headMatch?.[1]) {
    issues.push({ rule: "doc-shell", severity: "error", file: "index.html", detail: "missing <head> section" });
    return issues;
  }
  const head = headMatch[1];
  const charsetIdx = head.search(/<meta\b[^>]*charset\s*=\s*["']?utf-8["']?/i);
  const viewportIdx = head.search(/<meta\b[^>]*name\s*=\s*["']viewport["']/i);
  const titleIdx = head.search(/<title\b[^>]*>[^<]+<\/title>/i);
  const firstScriptOrStyle = head.search(/<(?:script|style)\b/i);

  if (charsetIdx < 0) {
    issues.push({ rule: "doc-shell", severity: "error", file: "index.html", detail: "missing <meta charset=\"utf-8\"> in <head>" });
  } else if (firstScriptOrStyle >= 0 && charsetIdx > firstScriptOrStyle) {
    issues.push({ rule: "doc-shell", severity: "error", file: "index.html", detail: "<meta charset> must appear before <script>/<style>" });
  }
  if (viewportIdx < 0) {
    issues.push({ rule: "doc-shell", severity: "error", file: "index.html", detail: "missing <meta name=\"viewport\"> in <head>" });
  } else if (firstScriptOrStyle >= 0 && viewportIdx > firstScriptOrStyle) {
    issues.push({ rule: "doc-shell", severity: "error", file: "index.html", detail: "<meta name=\"viewport\"> must appear before <script>/<style>" });
  }
  if (titleIdx < 0) {
    issues.push({ rule: "doc-shell", severity: "error", file: "index.html", detail: "missing non-empty <title> in <head>" });
  } else if (firstScriptOrStyle >= 0 && titleIdx > firstScriptOrStyle) {
    issues.push({ rule: "doc-shell", severity: "error", file: "index.html", detail: "<title> must appear before <script>/<style>" });
  }
  return issues;
}

function isSkippedSource(file: string): boolean {
  return file.startsWith("src/kit/") || file === "src/main.tsx" || (file.startsWith("src/data/") && file.endsWith(".json"));
}

function isScriptSource(file: string): boolean {
  return /\.(?:tsx?|jsx?|mjs|cjs)$/i.test(file);
}

/** Checks HTML & user source files for external network resource references (`net-none`). */
export function checkNetNone(html: string, sources: Readonly<Record<string, string>>): StaticCheckIssue[] {
  const issues: StaticCheckIssue[] = [];

  // 1. HTML tags referencing external network resources (script/link/img/iframe/source/audio/video/object/embed).
  const attrUrlRe = /<(?:script|link|img|iframe|source|audio|video|object|embed)\b[^>]*?\b(?:src|href|data)\s*=\s*["']((?:https?:|wss?:|\/\/)[^"']+)["']/gi;
  let m: RegExpExecArray | null;
  while ((m = attrUrlRe.exec(html)) !== null) {
    const url = m[1]!;
    if (ALLOWED_XML_NS.has(url)) continue;
    issues.push({ rule: "net-none", severity: "error", file: "index.html", detail: `external resource reference in HTML: ${url.slice(0, 120)}`, match: url.slice(0, 120) });
  }

  // 2. CSS url(...) or @import pointing to external http(s) resources.
  const cssUrlRe = /(?:@import\s+(?:url\()?["']?|url\(["']?)((?:https?:|\/\/)[^"')\s]+)/gi;
  while ((m = cssUrlRe.exec(html)) !== null) {
    const url = m[1]!;
    if (ALLOWED_XML_NS.has(url)) continue;
    issues.push({ rule: "net-none", severity: "error", file: "index.html", detail: `external CSS resource reference: ${url.slice(0, 120)}`, match: url.slice(0, 120) });
  }

  // 3. User source files: fetch/WebSocket/XHR/external font/CDN URLs.
  const srcNetPatterns: { label: string; re: RegExp }[] = [
    { label: "fetch() to external URL", re: /\bfetch\s*\(\s*["'`](?:https?:|\/\/)[^"'`]+/g },
    { label: "WebSocket to external URL", re: /\bnew\s+WebSocket\s*\(\s*["'`]wss?:\/\/[^"'`]+/g },
    { label: "external script/font/CDN URL", re: /https?:\/\/(?:fonts\.googleapis\.com|fonts\.gstatic\.com|cdn\.jsdelivr\.net|unpkg\.com|cdnjs\.cloudflare\.com)[^\s"'`)]*/gi },
    { label: "external img/iframe/script src", re: /\b(?:src|href)\s*=\s*[{"'`](?:https?:|\/\/)[^}"'`]+/gi },
  ];

  for (const [file, content] of Object.entries(sources)) {
    if (isSkippedSource(file)) continue;
    for (const { label, re } of srcNetPatterns) {
      re.lastIndex = 0;
      let sm: RegExpExecArray | null;
      while ((sm = re.exec(content)) !== null) {
        const hit = sm[0];
        if ([...ALLOWED_XML_NS].some((ns) => hit.includes(ns))) continue;
        // Allow plain anchor `<a href="https://...">` only? No: spec says external resources/fetches; flag <img/script/link/iframe src=...>, allow citation text.
        if (label === "external img/iframe/script src" && /^href\s*=/i.test(hit)) continue;
        issues.push({ rule: "net-none", severity: "error", file, detail: `${label}: ${hit.slice(0, 120)}`, match: hit.slice(0, 120) });
      }
    }
  }

  return issues;
}

const REDACTED_MARKER_RE = /(?:<REDACTED|&lt;REDACTED|\[REDACTED|REDACTED:)/i;

const SECRET_PATTERNS: readonly { readonly name: string; readonly re: RegExp }[] = [
  { name: "PEM private key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
  { name: "AWS access key", re: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: "Google API key", re: /\bAIza[0-9A-Za-z_-]{35,}\b/g },
  { name: "GitHub token", re: /\b(?:gh[po]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{20,})\b/g },
  { name: "Slack token", re: /\bxox[baprse]-[A-Za-z0-9-]{10,}\b/g },
  { name: "API secret key (sk-)", re: /\bsk-(?:live_|proj_|test_)?[A-Za-z0-9_-]{20,}\b/g },
  { name: "JWT", re: /\beyJ[A-Za-z0-9_-]{12,}\.eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\b/g },
  { name: "URL credentials (userinfo)", re: /[a-z][a-z0-9+.-]{1,15}:\/\/[^/\s:@"'<>]{1,64}:[^@\s<>&"'][^@\s<>"']{2,128}@[a-z0-9.-]+/gi },
  {
    name: "Secret assignment",
    re: /\b(?:PASSWORD|PASSWD|SECRET|API_?KEY|ACCESS_TOKEN|PRIVATE_KEY|CLIENT_SECRET|AUTH_TOKEN)\b["']?\s*[:=]\s*["']?([^\s"'`<,&)}\]]{8,})/g,
  },
];

function scanSecretsInText(file: string, text: string, issues: StaticCheckIssue[]): void {
  for (const { name, re } of SECRET_PATTERNS) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const full = m[0];
      const captured = m[1] ?? full;
      if (REDACTED_MARKER_RE.test(full) || REDACTED_MARKER_RE.test(captured)) continue;
      // Avoid matching obvious placeholder strings like "your-api-key" or "example_token" or TS type names.
      if (/^(?:string|number|boolean|undefined|null|process\.env\.|REDACTED)/i.test(captured)) continue;
      issues.push({
        rule: "secrets-grep",
        severity: "error",
        file,
        detail: `possible unredacted secret (${name}) — replace with <REDACTED:KIND>`,
        match: `${full.slice(0, 12)}…`,
      });
      if (issues.length >= 25) return;
    }
  }
}

/** Scans user source files and built HTML for unredacted secrets (`secrets-grep`). */
export function checkSecretsGrep(html: string, sources: Readonly<Record<string, string>>): StaticCheckIssue[] {
  const issues: StaticCheckIssue[] = [];
  for (const [file, content] of Object.entries(sources)) {
    if (isSkippedSource(file)) continue;
    scanSecretsInText(file, content, issues);
  }
  // Also scan the built HTML for strong unambiguous credential patterns (PEM, AKIA, AIza, gh[po]_, xox, sk-, JWT, URL userinfo).
  const htmlPatterns = SECRET_PATTERNS.slice(0, 8);
  for (const { name, re } of htmlPatterns) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(html)) !== null) {
      const full = m[0];
      if (REDACTED_MARKER_RE.test(full)) continue;
      issues.push({
        rule: "secrets-grep",
        severity: "error",
        file: "index.html",
        detail: `possible unredacted secret in built HTML (${name}) — replace with <REDACTED:KIND>`,
        match: `${full.slice(0, 12)}…`,
      });
      if (issues.length >= 25) break;
    }
  }
  return issues;
}

/** Scans user source files for dangerous raw HTML injection or eval APIs (`no-dangerous-html`). */
export function checkNoDangerousHtml(sources: Readonly<Record<string, string>>): StaticCheckIssue[] {
  const issues: StaticCheckIssue[] = [];
  const patterns: { label: string; re: RegExp }[] = [
    { label: "dangerouslySetInnerHTML", re: /\bdangerouslySetInnerHTML\b/g },
    { label: ".innerHTML assignment", re: /\.innerHTML\s*[+]?=/g },
    { label: ".outerHTML assignment", re: /\.outerHTML\s*=/g },
    { label: "document.write()", re: /\bdocument\.write(?:ln)?\s*\(/g },
    { label: "eval()", re: /(?<![.\w$])eval\s*\(/g },
    { label: "new Function()", re: /\bnew\s+Function\s*\(/g },
  ];
  for (const [file, content] of Object.entries(sources)) {
    if (isSkippedSource(file) || !isScriptSource(file)) continue;
    for (const { label, re } of patterns) {
      re.lastIndex = 0;
      if (re.test(content)) {
        issues.push({ rule: "no-dangerous-html", severity: "error", file, detail: `forbidden unsafe DOM/code API: ${label}` });
      }
    }
  }
  return issues;
}

/** Scans user source files for forbidden Web Storage usage (`no-local-storage`). */
export function checkNoLocalStorage(sources: Readonly<Record<string, string>>): StaticCheckIssue[] {
  const issues: StaticCheckIssue[] = [];
  const re = /\b(?:localStorage|sessionStorage)\b/g;
  for (const [file, content] of Object.entries(sources)) {
    if (isSkippedSource(file) || !isScriptSource(file)) continue;
    re.lastIndex = 0;
    const m = re.exec(content);
    if (m) {
      issues.push({
        rule: "no-local-storage",
        severity: "error",
        file,
        detail: `forbidden Web Storage API (${m[0]}): keep state in React memory only`,
      });
    }
  }
  return issues;
}

/** Enforces the 10 MiB single-file HTML bundle size cap (`BUNDLE_TOO_LARGE`). */
export function checkBundleSize(bytes: number): StaticCheckIssue[] {
  if (bytes > MAX_BUNDLE_BYTES) {
    return [
      {
        rule: "BUNDLE_TOO_LARGE",
        severity: "error",
        file: "index.html",
        detail: `single-file HTML size ${bytes} bytes exceeds 10 MiB limit (${MAX_BUNDLE_BYTES} bytes)`,
      },
    ];
  }
  return [];
}

/** Runs all static safety, shell, network, secret, and size checks. */
export function runStaticChecks(params: {
  readonly html: string;
  readonly bytes: number;
  readonly sources: Readonly<Record<string, string>>;
}): StaticCheckIssue[] {
  return [
    ...checkBundleSize(params.bytes),
    ...checkDocShell(params.html),
    ...checkNetNone(params.html, params.sources),
    ...checkSecretsGrep(params.html, params.sources),
    ...checkNoDangerousHtml(params.sources),
    ...checkNoLocalStorage(params.sources),
  ];
}

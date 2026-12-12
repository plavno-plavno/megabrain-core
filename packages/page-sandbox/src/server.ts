/**
 * Electron 45.7.0 headless main process of `@megabrain/page-sandbox`.
 *
 * Routes (serialized one request at a time over UDS or internal TCP with Bearer auth):
 *   GET  /health
 *   POST /files       { files?, delete?, reset?, maxIterations? }
 *   POST /build       {}
 *   POST /restore     { hash }
 *   POST /check       { kind?, viewports? }
 *   POST /behave      { kind?, scenarios }
 *   POST /gate/review (trusted worker route: Bearer SANDBOX_REVIEW_TOKEN / SANDBOX_TOKEN)
 *   POST /snapshot    { force?, kind? }
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BaseWindow } from "electron";
import { AgentPreview, registerPreviewScheme, type BuildFiles, type PreviewEvent } from "./agent-preview.js";
import { runBehaveScenarios } from "./behave.js";
import { drawOverlay, pageChecks, printChecks, removeOverlay, type PageCheckEvalResult } from "./checks.js";
import { clampMaxIterations, hasBehaviorEvidence, SandboxGateMachine } from "./gates.js";
import { runStaticChecks } from "./static-checks.js";
import {
  BEHAVE_REQUIRED_KINDS,
  DEFAULT_MAX_ITERATIONS,
  FOOTER_REQUIRED_KINDS,
  MAX_BUNDLE_BYTES,
  type AxeViolation,
  type BehaveScenario,
  type BuildResponse,
  type CheckIssue,
  type CheckResponse,
  type ConsoleErrorEntry,
  type HealthResponse,
  type PageKind,
  type PreviewRuntimeEvent,
  type SnapshotResponse,
  type ViewportCheckResult,
  type ViewportSpec,
} from "./types.js";

const env = (k: string, d: string) => process.env[k] ?? d;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const CFG = {
  socket: env("SANDBOX_SOCKET", "/run/sandbox/api.sock"),
  tcpPort: process.env.SANDBOX_TCP_PORT ? Number(process.env.SANDBOX_TCP_PORT) : undefined,
  token: process.env.SANDBOX_TOKEN,
  reviewToken: process.env.SANDBOX_REVIEW_TOKEN ?? process.env.SANDBOX_TOKEN,
  templateDir: env("SANDBOX_TEMPLATE_DIR", path.join(ROOT, "template")),
  nodeModules: env("SANDBOX_NODE_MODULES", path.join(ROOT, "node_modules")),
  appDir: env("SANDBOX_APP_DIR", "/workspace/app"),
  buildDir: env("SANDBOX_BUILD_DIR", "/workspace/build"),
  outDir: env("SANDBOX_OUT_DIR", "/workspace/out"),
  nodeBin: env("SANDBOX_NODE_BIN", "node"),
  buildTimeoutMs: Number(env("SANDBOX_BUILD_TIMEOUT_MS", "90000")),
  settleMs: Number(env("SANDBOX_SETTLE_MS", "250")),
  maxIterations: clampMaxIterations(
    process.env.SANDBOX_MAX_ITERATIONS ? Number(process.env.SANDBOX_MAX_ITERATIONS) : DEFAULT_MAX_ITERATIONS,
  ),
  maxBodyBytes: 20 * 1024 * 1024,
};

/** Protected template files restored before every build (plus the entire `src/kit/` directory). */
const PROTECTED_FILES = ["index.html", "vite.config.ts", "tsconfig.json", "src/main.tsx"] as const;
const ALLOWED_PATH = /^src\/(?!main\.tsx$|kit(?:\/|$))[A-Za-z0-9_\-./]+\.(tsx|ts|jsx|js|css|json|svg|png|jpg|jpeg|webp|woff2)$/;

const STANDARD_VIEWPORTS: readonly ViewportSpec[] = [
  { name: "mobile", width: 375, height: 812, deviceScaleFactor: 2, mobile: true },
  { name: "narrow", width: 699, height: 900, deviceScaleFactor: 1, mobile: true },
  { name: "tablet", width: 768, height: 1024, deviceScaleFactor: 2, mobile: true },
  { name: "desktop", width: 1440, height: 900, deviceScaleFactor: 1, mobile: false },
];

const PRESENTATION_VIEWPORTS: readonly ViewportSpec[] = [
  { name: "deck", width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false },
  { name: "mobile", width: 375, height: 812, deviceScaleFactor: 2, mobile: true },
];

// ------------------------------------------------------------------ Chromium flags (before ready)

app.disableHardwareAcceleration();
app.commandLine.appendSwitch("force-color-profile", "srgb");
app.commandLine.appendSwitch("font-render-hinting", "none");
app.commandLine.appendSwitch("disable-features", "Translate,MediaRouter,OptimizationHints");
app.commandLine.appendSwitch("disable-component-update");
app.commandLine.appendSwitch("disable-background-networking");
app.commandLine.appendSwitch("disable-domain-reliability");
app.commandLine.appendSwitch("no-pings");
if (process.env.SANDBOX_HEADLESS !== "0") app.commandLine.appendSwitch("ozone-platform", "headless");
registerPreviewScheme();

// ------------------------------------------------------------------ Session state

let win: BaseWindow;
let buildSeq = 0;
let lastBuildFiles: { thumbnail?: string; files: BuildFiles; html: string; bytes: number; hash: string; sha256: string } | undefined;
const gates = new SandboxGateMachine(CFG.maxIterations);
const savedSrc = path.join(CFG.outDir, "checked-src");
let checkpoint: { bundle: NonNullable<typeof lastBuildFiles>; build: NonNullable<typeof gates.lastBuild> } | undefined;

async function restoreCheckedBuild(hash: unknown): Promise<object> {
  if (!checkpoint || checkpoint.build.hash !== hash) throw httpError(409, "No matching checked build");
  const src = path.join(CFG.appDir, "src");
  gates.invalidateBuild();
  lastBuildFiles = undefined;
  await fs.rm(src, { recursive: true, force: true });
  await fs.cp(savedSrc, src, { recursive: true });
  lastBuildFiles = checkpoint.bundle;
  // The artifact and its sources are recovered together. All publication gates must run again.
  gates.recordBuildSuccess(checkpoint.build);
  return { ok: true, hash, thumbnail: lastBuildFiles.thumbnail, iterations: gates.iterations, maxIterations: gates.maxIterations };
}

let queue: Promise<unknown> = Promise.resolve();
const serial = <T>(fn: () => Promise<T>): Promise<T> => {
  const p = queue.then(fn, fn);
  queue = p.catch(() => {});
  return p;
};

// ------------------------------------------------------------------ Workspace & protection

function httpError(status: number, message: string, extra?: Record<string, unknown>) {
  return Object.assign(new Error(message), { status, extra });
}

function validateAllowedPath(rel: string): void {
  if (!ALLOWED_PATH.test(rel) || rel.includes("..") || rel.startsWith("/") || rel.includes("\\")) {
    throw httpError(400, `path not allowed: ${rel}`);
  }
}

async function resetApp(maxIterations?: number): Promise<void> {
  await fs.rm(CFG.appDir, { recursive: true, force: true });
  await fs.cp(CFG.templateDir, CFG.appDir, {
    recursive: true,
    filter: (src) => path.basename(src) !== "node_modules" && path.basename(src) !== "dist",
  });
  await fs.symlink(CFG.nodeModules, path.join(CFG.appDir, "node_modules"), "dir");
  lastBuildFiles = undefined;
  checkpoint = undefined;
  gates.resetSession(maxIterations);
}

async function restoreProtected(): Promise<void> {
  for (const f of PROTECTED_FILES) {
    const dest = path.join(CFG.appDir, f);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.copyFile(path.join(CFG.templateDir, f), dest);
  }
  const kitDest = path.join(CFG.appDir, "src", "kit");
  await fs.rm(kitDest, { recursive: true, force: true });
  await fs.cp(path.join(CFG.templateDir, "src", "kit"), kitDest, { recursive: true });
}

async function readUserSources(dir: string, base = CFG.appDir, acc: Record<string, string> = {}): Promise<Record<string, string>> {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    const abs = path.join(dir, e.name);
    const rel = path.relative(base, abs).split(path.sep).join("/");
    if (e.isDirectory()) {
      if (rel === "src/kit") continue;
      await readUserSources(abs, base, acc);
    } else if (/\.(tsx|ts|jsx|js|css|json|svg)$/i.test(e.name) && rel !== "src/main.tsx" && !(rel.startsWith("src/data/") && rel.endsWith(".json"))) {
      acc[rel] = await fs.readFile(abs, "utf8");
    }
  }
  return acc;
}

async function writeFiles(body: Record<string, unknown>): Promise<object> {
  if (body.maxIterations !== undefined) {
    try {
      gates.setMaxIterations(Number(body.maxIterations));
    } catch (err) {
      throw httpError(400, err instanceof Error ? err.message : String(err));
    }
  }
  if (body.reset) {
    await resetApp(body.maxIterations !== undefined ? Number(body.maxIterations) : undefined);
  }
  const files = (body.files ?? {}) as Record<string, string | { base64?: string }>;
  if (Object.keys(files).length || (Array.isArray(body.delete) && body.delete.length)) {
    const can = gates.canStartBuild();
    if (!can.allowed) throw httpError(409, can.message, { code: can.code });
    lastBuildFiles = undefined;
    gates.invalidateBuild();
  }
  const written: string[] = [];
  for (const [rel, val] of Object.entries(files)) {
    validateAllowedPath(rel);
    const abs = path.join(CFG.appDir, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    const data = typeof val === "string" ? val : Buffer.from(String(val?.base64 ?? ""), "base64");
    await fs.writeFile(abs, data);
    written.push(rel);
  }
  const toDelete = Array.isArray(body.delete) ? (body.delete as string[]) : [];
  for (const rel of toDelete) {
    validateAllowedPath(rel);
    await fs.rm(path.join(CFG.appDir, rel), { force: true });
  }
  return { ok: true, written, deleted: toDelete, iterations: gates.iterations, maxIterations: gates.maxIterations };
}

// ------------------------------------------------------------------ Build

function runProcess(cmd: string, args: string[], cwd: string, extraEnv: Record<string, string>, timeoutMs: number) {
  return new Promise<{ code: number | null; out: string }>((resolve) => {
    const child = spawn(cmd, args, { cwd, env: { ...process.env, ...extraEnv } });
    let out = "";
    const add = (b: Buffer) => {
      out = (out + b.toString()).slice(-20_000);
    };
    child.stdout.on("data", add);
    child.stderr.on("data", add);
    const t = setTimeout(() => {
      out += `\n[sandbox] build killed after ${timeoutMs} ms`;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.on("close", (code) => {
      clearTimeout(t);
      resolve({ code, out });
    });
  });
}

async function readTree(dir: string, base = dir, acc: BuildFiles = new Map()): Promise<BuildFiles> {
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) await readTree(abs, base, acc);
    else acc.set("/" + path.relative(base, abs).split(path.sep).join("/"), await fs.readFile(abs));
  }
  return acc;
}

function hashFiles(files: BuildFiles): string {
  const h = createHash("sha256");
  for (const k of [...files.keys()].sort()) {
    h.update(k).update("\0").update(files.get(k)!).update("\0");
  }
  return h.digest("hex");
}

/** A preview is not evidence of a passing check. Never include it in the model's tool result. */
async function firstFrame(files: BuildFiles, kind: unknown): Promise<string | undefined> {
  const preview = new AgentPreview({
    buildId: `draft-${++buildSeq}`,
    files,
    onEvent: () => {},
    hangTimeoutMs: 3000,
    offscreen: process.env.SANDBOX_OFFSCREEN !== "0",
  });
  win.contentView.addChildView(preview.view);
  try {
    const vp = kind === "presentation" ? PRESENTATION_VIEWPORTS[0]! : STANDARD_VIEWPORTS[3]!;
    preview.view.setBounds({ x: 0, y: 0, width: vp.width, height: vp.height });
    await preview.init();
    await preview.setViewport(vp);
    await preview.load("/index.html", 5000);
    await new Promise(resolve => setTimeout(resolve, CFG.settleMs));
    const bytes = await preview.progressImage();
    if (bytes && bytes.length <= 512 * 1024) return "data:image/jpeg;base64," + bytes.toString("base64");
  } finally {
    win.contentView.removeChildView(preview.view);
    await preview.dispose();
  }
}

async function build(kind?: unknown): Promise<BuildResponse> {
  const can = gates.canStartBuild();
  if (!can.allowed) {
    throw httpError(409, can.message, {
      code: can.code,
      iterations: gates.iterations,
      maxIterations: gates.maxIterations,
    });
  }
  const iteration = gates.consumeIteration();
  lastBuildFiles = undefined;
  gates.invalidateBuild();
  await restoreProtected();

  const t0 = Date.now();
  const vite = path.join(CFG.nodeModules, "vite", "bin", "vite.js");
  const tsc = path.join(CFG.nodeModules, "typescript", "bin", "tsc");
  const viteCache = path.join(CFG.outDir, ".vite-cache");
  const [types, res] = await Promise.all([
    runProcess(CFG.nodeBin, [tsc, "-p", "tsconfig.json"], CFG.appDir, {}, CFG.buildTimeoutMs),
    runProcess(
      CFG.nodeBin,
      [vite, "build"],
      CFG.appDir,
      { SANDBOX_OUT_DIR: CFG.buildDir, SANDBOX_VITE_CACHE: viteCache },
      CFG.buildTimeoutMs,
    ),
  ]);
  const durationMs = Date.now() - t0;
  const typeErrors = types.code === 0 ? [] : types.out.split("\n").filter((l) => /error TS\d+/.test(l)).slice(0, 30);

  if (types.code !== 0 && !typeErrors.length) typeErrors.push(types.out.trim().slice(-1000) || "TypeScript check failed");

  if (res.code !== 0) {
    gates.recordBuildFailure();
    return {
      ok: false,
      code: "BUILD_FAILED",
      durationMs,
      iterations: iteration,
      maxIterations: gates.maxIterations,
      log: res.out.trim().slice(-6000),
      typeErrors,
    };
  }

  const files = await readTree(CFG.buildDir);
  const indexBuf = files.get("/index.html");
  if (!indexBuf) {
    gates.recordBuildFailure();
    return {
      ok: false,
      code: "BUILD_FAILED",
      durationMs,
      iterations: iteration,
      maxIterations: gates.maxIterations,
      log: "Vite single-file build did not produce /index.html",
      typeErrors,
    };
  }

  const bytes = Buffer.byteLength(indexBuf);
  if (bytes > MAX_BUNDLE_BYTES) {
    gates.recordBuildFailure();
    return {
      ok: false,
      code: "BUNDLE_TOO_LARGE",
      durationMs,
      iterations: iteration,
      maxIterations: gates.maxIterations,
      bytes,
      maxBytes: MAX_BUNDLE_BYTES,
      typeErrors,
      log: `Single-file HTML bundle (${bytes} bytes) exceeds 10 MiB limit (${MAX_BUNDLE_BYTES} bytes)`,
    };
  }

  const html = typeof indexBuf === "string" ? indexBuf : Buffer.from(indexBuf).toString("utf8");
  const hash = hashFiles(files);
  const sha256 = createHash("sha256").update(indexBuf).digest("hex");
  const warnings = res.out.trim().slice(-3000) || undefined;

  const thumbnail = typeErrors.length ? undefined : await firstFrame(files, kind).catch(() => undefined);
  lastBuildFiles = { files, html, bytes, hash, sha256, ...(thumbnail ? { thumbnail } : {}) };
  gates.recordBuildSuccess({ hash, bytes, durationMs, typeErrors, ...(warnings ? { warnings } : {}) });

  return {
    ok: true,
    durationMs,
    iterations: iteration,
    maxIterations: gates.maxIterations,
    hash,
    files: [...files.keys()],
    ...(thumbnail ? { thumbnail } : {}),
    bytes,
    maxBytes: MAX_BUNDLE_BYTES,
    typeErrors,
    ...(warnings ? { warnings } : {}),
  };
}

// ------------------------------------------------------------------ Focus-visible tab-walk

async function runFocusVisibleTabWalk(preview: AgentPreview): Promise<CheckIssue[]> {
  const count = await preview.evaluate<number>(
    `Array.from(document.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'))
      .filter((el) => {
        const cs = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0;
      }).length`,
    3000,
  );
  if (count === 0) return [];

  const maxSteps = Math.min(count, 10);
  const issues: CheckIssue[] = [];
  const seen = new Set<string>();
  let nextId = 1000;

  for (let i = 0; i < maxSteps; i += 1) {
    await preview.dispatchKey("Tab");
    const state = await preview.evaluate<{
      tag: string;
      id: string;
      selector: string;
      visibleIndicator: boolean;
      outline: string;
      boxShadow: string;
      rect: { x: number; y: number; w: number; h: number };
    } | null>(
      `(() => {
        const el = document.activeElement;
        if (!el || el === document.body || el === document.documentElement) return null;
        const cs = getComputedStyle(el);
        const ow = parseFloat(cs.outlineWidth) || 0;
        const hasOutline = cs.outlineStyle !== 'none' && ow > 0;
        const hasShadow = cs.boxShadow && cs.boxShadow !== 'none';
        const r = el.getBoundingClientRect();
        const selector = el.id ? '#' + CSS.escape(el.id) : el.tagName.toLowerCase();
        return {
          tag: el.tagName.toLowerCase(),
          id: el.id || (selector + ':' + Math.round(r.left) + ':' + Math.round(r.top)),
          selector,
          visibleIndicator: hasOutline || hasShadow,
          outline: cs.outlineWidth + ' ' + cs.outlineStyle,
          boxShadow: cs.boxShadow || 'none',
          rect: { x: Math.round(r.left + window.scrollX), y: Math.round(r.top + window.scrollY), w: Math.round(r.width), h: Math.round(r.height) },
        };
      })()`,
      2000,
    );
    if (!state) continue;
    if (seen.has(state.id)) break;
    seen.add(state.id);
    if (!state.visibleIndicator) {
      issues.push({
        id: nextId++,
        rule: "focus-visible",
        severity: "error",
        selector: state.selector,
        rect: state.rect,
        detail: `keyboard-focused <${state.tag}> has no visible focus indicator (outline=${state.outline}, box-shadow=${state.boxShadow})`,
      });
    }
  }
  return issues;
}

// ------------------------------------------------------------------ Check

async function check(body: Record<string, unknown>): Promise<CheckResponse> {
  if (!lastBuildFiles) {
    throw httpError(409, "nothing built yet (or the last build failed): call /build first");
  }
  const kind = typeof body.kind === "string" ? (body.kind as PageKind) : undefined;
  // Extra diagnostic sizes may extend the matrix but cannot replace the required viewports.
  const viewports = [...(kind === "presentation" ? PRESENTATION_VIEWPORTS : STANDARD_VIEWPORTS)];
  for (const extra of (body.viewports ?? []) as ViewportSpec[]) {
    if (!/^[a-zA-Z0-9_-]{1,40}$/.test(extra.name)) throw httpError(400, "invalid viewport name");
    if (viewports.some((vp) => vp.name === extra.name)) continue;
    if (viewports.length >= 8) throw httpError(400, "at most 8 viewports including standard sizes");
    viewports.push(extra);
  }

  const shotDir = path.join(CFG.outDir, "checks", `${Date.now()}-${lastBuildFiles.hash.slice(0, 12)}`);
  await fs.mkdir(shotDir, { recursive: true });

  const userSources = await readUserSources(path.join(CFG.appDir, "src"));
  const staticIssues = runStaticChecks({
    html: lastBuildFiles.html,
    bytes: lastBuildFiles.bytes,
    sources: userSources,
  });

  const axeSource = await fs.readFile(path.join(CFG.nodeModules, "axe-core", "axe.min.js"), "utf8");
  const results: ViewportCheckResult[] = [];
  let maxInteractiveControls = 0;
  let printResult: { pass: boolean; issues: CheckIssue[] } = { pass: true, issues: [] };
  const primaryDesktopName = kind === "presentation" ? "deck" : "desktop";

  for (const vp of viewports) {
    if (results.some((r) => r.fatal && /crash|hang|blocked|timed out/.test(r.fatal))) {
      results.push({
        viewport: vp.name,
        width: vp.width,
        height: vp.height,
        pass: false,
        errors: 0,
        warnings: 0,
        interactiveControls: 0,
        issues: [],
        consoleErrors: [],
        runtime: [],
        axe: [],
        skipped: "previous viewport hung or crashed",
      });
      continue;
    }

    const events: PreviewEvent[] = [];
    const preview = new AgentPreview({
      buildId: `b${++buildSeq}-${lastBuildFiles.hash.slice(0, 12)}`,
      files: lastBuildFiles.files,
      onEvent: (e) => events.push(e),
      hangTimeoutMs: 3000,
      offscreen: process.env.SANDBOX_OFFSCREEN !== "0",
    });
    win.contentView.addChildView(preview.view);
    preview.view.setBounds({ x: 0, y: 0, width: vp.width, height: vp.height });

    try {
      await preview.init();
      await preview.setViewport(vp);
      await preview.load();
      await new Promise((r) => setTimeout(r, CFG.settleMs));

      if (!(await preview.eventLoopAlive())) {
        events.push({ kind: "hang" });
        throw new Error("page event loop is blocked (infinite loop or long synchronous work in render)");
      }

      const requireFooterUpdated =
        vp.name === primaryDesktopName && kind !== undefined && FOOTER_REQUIRED_KINDS.has(kind);

      const evalRes = await preview.evaluate<PageCheckEvalResult>(
        `(${pageChecks.toString()})(${JSON.stringify({
          minFontPx: vp.mobile ? 12 : 11,
          maxIssues: 60,
          kind,
          viewportName: vp.name,
          requireFooterUpdated,
        })})`,
        10_000,
      );
      const issues: CheckIssue[] = [...evalRes.issues];
      maxInteractiveControls = Math.max(maxInteractiveControls, evalRes.interactiveControls);

      // Focus-visible keyboard tab-walk on primary desktop/deck viewport.
      if (vp.name === primaryDesktopName) {
        const focusIssues = await runFocusVisibleTabWalk(preview);
        issues.push(...focusIssues);
      }

      // axe-core WCAG 2 A/AA audit.
      await preview.evaluate(`${axeSource}; 0`, 10_000);
      const axe = await preview.evaluate<AxeViolation[]>(
        `axe.run(document, { resultTypes: ['violations'], runOnly: ['wcag2a','wcag2aa','best-practice'] })
           .then(r => r.violations.map(v => ({ id: v.id, impact: v.impact, help: v.help,
              nodes: v.nodes.slice(0, 5).map(n => n.target.join(' ')) })))`,
        20_000,
      );

      // Clean and annotated screenshots.
      const plain = path.join(shotDir, `${vp.name}.png`);
      const full = await preview.screenshot({ fullPage: true });
      await fs.writeFile(plain, full);
      let thumbnail: string | undefined;
      // Keep the full PNG for inspection. Only the compact raster travels in page.progress.
      if (vp.name === primaryDesktopName && full.byteLength > 512 * 1024) {
        try {
          const jpeg = await preview.progressImage();
          if (jpeg && jpeg.byteLength <= 512 * 1024) {
            const file = path.join(shotDir, "preview.jpg");
            await fs.writeFile(file, jpeg);
            thumbnail = file;
          }
        } catch {
          // The optional preview must not change check results.
        }
      }
      let annotated: string | undefined;
      if (issues.length > 0) {
        await preview.evaluate(`(${drawOverlay.toString()})(${JSON.stringify(issues)}); 0`, 5000);
        annotated = path.join(shotDir, `${vp.name}.annotated.png`);
        await fs.writeFile(annotated, await preview.screenshot({ fullPage: true }));
        await preview.evaluate(`(${removeOverlay.toString()})(); 0`, 3000);
      }

      // Print media check on primary desktop/deck viewport.
      if (vp.name === primaryDesktopName) {
        await preview.setEmulatedMedia("print");
        const printIssues = await preview.evaluate<CheckIssue[]>(
          `(${printChecks.toString()})(${JSON.stringify({ kind })})`,
          5000,
        );
        printResult = {
          pass: printIssues.filter((i) => i.severity === "error").length === 0,
          issues: printIssues,
        };
        await preview.setEmulatedMedia("screen");
      }

      const consoleErrors: ConsoleErrorEntry[] = events
        .filter((e): e is Extract<PreviewEvent, { kind: "console" }> => e.kind === "console" && e.level === "error")
        .map((e) => ({ message: e.message.slice(0, 500), source: e.source, line: e.line }));
      const runtime: PreviewRuntimeEvent[] = events.filter((e): e is PreviewRuntimeEvent => e.kind !== "console");

      // Fail on critical axe violations AND serious color-contrast violations (`page-sandbox` spec).
      const failingAxeCount = axe.filter(
        (v) => v.impact === "critical" || (v.id === "color-contrast" && v.impact === "serious"),
      ).length;
      const runtimeErrors = runtime.filter(
        (e) =>
          e.kind === "exception" ||
          e.kind === "crash" ||
          e.kind === "hang" ||
          e.kind === "network-blocked" || e.kind === "dialog" || e.kind === "navigation-blocked",
      ).length;

      const errors =
        issues.filter((i) => i.severity === "error").length +
        consoleErrors.length +
        runtimeErrors +
        failingAxeCount;
      const warnings = issues.filter((i) => i.severity === "warning").length;

      results.push({
        viewport: vp.name,
        width: vp.width,
        height: vp.height,
        pass: errors === 0,
        errors,
        warnings,
        interactiveControls: evalRes.interactiveControls,
        visibleText: evalRes.visibleText,
        issues,
        consoleErrors,
        runtime,
        axe,
        screenshot: plain,
        ...(thumbnail ? { thumbnail } : {}),
        ...(annotated ? { annotated } : {}),
      });
    } catch (err) {
      const runtime: PreviewRuntimeEvent[] = events.filter((e): e is PreviewRuntimeEvent => e.kind !== "console");
      results.push({
        viewport: vp.name,
        width: vp.width,
        height: vp.height,
        pass: false,
        errors: 1,
        warnings: 0,
        interactiveControls: 0,
        issues: [],
        consoleErrors: [],
        runtime,
        axe: [],
        fatal: err instanceof Error ? err.message : String(err),
      });
    } finally {
      win.contentView.removeChildView(preview.view);
      await preview.dispose();
    }
  }

  const staticErrors = staticIssues.filter((i) => i.severity === "error").length;
  const staticWarnings = staticIssues.filter((i) => i.severity === "warning").length;
  const printErrors = printResult.issues.filter((i) => i.severity === "error").length;
  const totalErrors = staticErrors + printErrors + results.reduce((sum, r) => sum + r.errors, 0);
  const totalWarnings = staticWarnings + results.reduce((sum, r) => sum + r.warnings, 0);
  const pass = totalErrors === 0 && results.every((r) => r.pass) && printResult.pass;

  if (pass && gates.lastBuild && !gates.lastBuild.typeErrors.length) {
    checkpoint = undefined;
    await fs.rm(savedSrc, { recursive: true, force: true });
    await fs.cp(path.join(CFG.appDir, "src"), savedSrc, { recursive: true });
    checkpoint = { bundle: lastBuildFiles, build: gates.lastBuild };
  }
  gates.recordCheck({
    hash: lastBuildFiles.hash,
    pass,
    errors: totalErrors,
    warnings: totalWarnings,
    interactiveControls: maxInteractiveControls,
    ...(kind ? { kind } : {}),
  });

  const payload: CheckResponse = {
    hash: lastBuildFiles.hash,
    pass,
    errors: totalErrors,
    warnings: totalWarnings,
    interactiveControls: maxInteractiveControls,
    reportDir: shotDir,
    staticIssues,
    print: printResult,
    results,
  };
  await fs.writeFile(path.join(shotDir, "report.json"), JSON.stringify(payload, null, 2));
  return payload;
}

// ------------------------------------------------------------------ Behave

async function behave(body: Record<string, unknown>): Promise<object> {
  if (!lastBuildFiles) {
    throw httpError(409, "nothing built yet (or the last build failed): call /build first");
  }
  const kind = typeof body.kind === "string" ? (body.kind as PageKind) : undefined;
  const scenarios = body.scenarios as BehaveScenario[];
  const res = await runBehaveScenarios(
    {
      win,
      files: lastBuildFiles.files,
      buildHash: lastBuildFiles.hash,
      outDir: CFG.outDir,
      ...(kind ? { kind } : {}),
      offscreen: process.env.SANDBOX_OFFSCREEN !== "0",
      nextBuildId: () => `bh${++buildSeq}-${lastBuildFiles!.hash.slice(0, 12)}`,
    },
    scenarios,
  );
  // Static pages may also use assertion-only scenarios to verify their content.
  const testedKind = gates.lastCheck?.kind ?? kind;
  const staticPage = gates.lastCheck?.interactiveControls === 0 &&
    (!testedKind || !BEHAVE_REQUIRED_KINDS.has(testedKind));
  const verifiedInteraction = hasBehaviorEvidence(scenarios);
  if (res.pass && !verifiedInteraction && !staticPage) {
    gates.recordBehave({ hash: lastBuildFiles.hash, pass: false, scenarios: scenarios.length, failed: 1 });
    throw httpError(400, "Verify an interaction: perform a user action then assert its expected effect in the same scenario", {
      code: "INVALID_SCENARIO",
    });
  }
  gates.recordBehave({
    hash: lastBuildFiles.hash,
    pass: res.pass,
    verifiedInteraction,
    scenarios: res.scenarios.length,
    failed: res.scenarios.filter((s) => !s.pass).length,
  });
  return res;
}

// ------------------------------------------------------------------ Trusted review gate

async function recordReviewGate(body: Record<string, unknown>, req: http.IncomingMessage): Promise<object> {
  if (CFG.reviewToken && req.headers.authorization !== `Bearer ${CFG.reviewToken}`) {
    throw httpError(401, "unauthorized: trusted review token required");
  }
  const buildHash = typeof body.buildHash === "string" ? body.buildHash : "";
  const overall = Number(body.overall);
  const minScore = Number(body.minScore);
  const kindChecksPassed = body.kindChecksPassed === true;
  const decision = body.decision;
  if ((decision !== "accept" && decision !== "refine" && decision !== "repair") || typeof body.briefSatisfied !== "boolean") {
    throw httpError(400, "review must include a decision and briefSatisfied");
  }
  if (buildHash !== gates.lastBuild?.hash) throw httpError(409, "review is for a stale build", { code: "GATE_NOT_MET" });
  const scores = (body.scores && typeof body.scores === "object" ? body.scores : {}) as Record<string, number>;
  if (!buildHash || !Number.isFinite(overall) || !Number.isFinite(minScore)) {
    throw httpError(400, "invalid review verdict payload: expected { buildHash, overall, minScore, scores, kindChecksPassed }");
  }
  const verdict = gates.recordReview({
    buildHash,
    overall,
    minScore,
    scores,
    kindChecksPassed,
    decision,
    briefSatisfied: body.briefSatisfied,
    ...(typeof body.model === "string" ? { model: body.model } : {}),
    ...(Array.isArray(body.issues) ? { issues: body.issues.map(String) } : {}),
  });
  return { ok: true, verdict };
}

// ------------------------------------------------------------------ Snapshot

async function snapshot(body: Record<string, unknown>): Promise<SnapshotResponse> {
  const force = body.force === true;
  const kind = typeof body.kind === "string" ? (body.kind as PageKind) : undefined;
  const evalGate = gates.evaluateSnapshot({ force, ...(kind ? { kind } : {}) });
  if (!evalGate.allowed || !lastBuildFiles) {
    throw httpError(409, evalGate.reasons.join("; ") || "snapshot gate not met", {
      code: evalGate.code ?? "GATE_NOT_MET",
      missing: evalGate.missing,
      reasons: evalGate.reasons,
    });
  }

  // A fresh normal-motion load catches startup errors hidden by reduced motion, helper files,
  // viewport emulation, or an error boundary that catches a late React exception.
  const events: PreviewEvent[] = [];
  const preview = new AgentPreview({
    buildId: `delivery-${++buildSeq}-${lastBuildFiles.hash.slice(0, 12)}`,
    files: new Map([["/index.html", lastBuildFiles.html]]),
    normalMotion: true,
    offscreen: process.env.SANDBOX_OFFSCREEN !== "0",
    onEvent: (event) => events.push(event),
  });
  win.contentView.addChildView(preview.view);
  try {
    const viewport = { width: 832, height: 900 };
    preview.view.setBounds({ x: 0, y: 0, ...viewport });
    await preview.init();
    // WebContentsView bounds alone do not reliably set innerWidth in headless Electron.
    await preview.setViewport(viewport);
    await preview.load();
    if (!await preview.evaluate<boolean>("innerWidth === 832 && innerHeight === 900")) {
      throw new Error("Final preview viewport was not applied");
    }
    await new Promise((resolve) => setTimeout(resolve, Math.max(1000, CFG.settleMs)));
    const rendered = await preview.evaluate<boolean>(`(() => {
      const root = document.getElementById('root');
      return !!root && !document.querySelector('[data-sandbox-error]') &&
        !!(root.innerText.trim() || root.querySelector('svg,canvas,img,video'));
    })()`);
    const error = events.find((event) => event.kind !== "console" || event.level === "error");
    if (error) throw new Error(JSON.stringify(error).slice(0, 800));
    if (!rendered) throw new Error("blank page or React error boundary");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (checkpoint?.build.hash === lastBuildFiles.hash) checkpoint = undefined;
    gates.invalidateBuild();
    lastBuildFiles = undefined;
    throw httpError(409, `Final HTML failed on startup at 832x900. Fix and rebuild: ${message}`, { code: "RUNTIME_ERROR" });
  } finally {
    win.contentView.removeChildView(preview.view);
    await preview.dispose();
  }

  const dir = path.join(CFG.outDir, "snapshots", lastBuildFiles.sha256);
  await fs.mkdir(dir, { recursive: true });
  const htmlPath = path.join(dir, "index.html");
  await fs.writeFile(htmlPath, lastBuildFiles.html, "utf8");

  const createdAt = new Date().toISOString();
  const response: SnapshotResponse = {
    ok: true,
    status: evalGate.status!,
    dir,
    htmlPath,
    hash: lastBuildFiles.hash,
    sha256: lastBuildFiles.sha256,
    bytes: lastBuildFiles.bytes,
    iterations: gates.iterations,
    electron: process.versions.electron,
    chromium: process.versions.chrome,
    createdAt,
    gates: {
      runtime: true,
      check: evalGate.checkPassed,
      behaveRequired: evalGate.behaveRequired,
      behave: evalGate.behavePassed,
      review: evalGate.reviewPassed,
      forced: evalGate.forced,
      missing: evalGate.missing,
    },
  };
  await fs.writeFile(path.join(dir, "manifest.json"), JSON.stringify(response, null, 2));
  return response;
}

// ------------------------------------------------------------------ HTTP server

async function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
    size += buf.length;
    if (size > CFG.maxBodyBytes) throw httpError(413, "body too large");
    chunks.push(buf);
  }
  if (!size) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
  } catch {
    throw httpError(400, "invalid JSON");
  }
}

const routes: Record<string, (body: Record<string, unknown>, req: http.IncomingMessage) => Promise<object>> = {
  "POST /files": (body) => writeFiles(body),
  "POST /build": (body) => build(body.kind),
  "POST /restore": (body) => restoreCheckedBuild(body.hash),
  "POST /check": (body) => check(body),
  "POST /behave": (body) => behave(body),
  "POST /gate/review": (body, req) => recordReviewGate(body, req),
  "POST /snapshot": (body) => snapshot(body),
  "GET /health": async (): Promise<HealthResponse> => ({
    ok: true,
    electron: process.versions.electron,
    chromium: process.versions.chrome,
    iterations: gates.iterations,
    maxIterations: gates.maxIterations,
    ...(lastBuildFiles ? { lastBuild: lastBuildFiles.hash } : {}),
    gates: {
      ...(gates.lastCheck
        ? {
            check: {
              hash: gates.lastCheck.hash,
              pass: gates.lastCheck.pass,
              interactiveControls: gates.lastCheck.interactiveControls,
            },
          }
        : {}),
      ...(gates.lastBehave ? { behave: { hash: gates.lastBehave.hash, pass: gates.lastBehave.pass } } : {}),
      ...(gates.lastReview
        ? {
            review: {
              hash: gates.lastReview.buildHash,
              pass: gates.lastReview.pass,
              overall: gates.lastReview.overall,
              minScore: gates.lastReview.minScore,
            },
          }
        : {}),
    },
  }),
};

async function main(): Promise<void> {
  await app.whenReady();
  await resetApp();
  await fs.mkdir(CFG.outDir, { recursive: true });
  win = new BaseWindow({ width: 1920, height: 1080, show: true });

  const server = http.createServer(async (req, res) => {
    const key = `${req.method} ${(req.url ?? "").split("?")[0]}`;
    const route = routes[key];
    const send = (status: number, obj: object) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    if (key !== "POST /gate/review" && CFG.token && req.headers.authorization !== `Bearer ${CFG.token}`) {
      return send(401, { error: "unauthorized" });
    }
    if (!route) return send(404, { error: "not found" });
    try {
      const body = await readBody(req);
      send(200, await serial(() => route(body, req)));
    } catch (err) {
      const e = err as { status?: number; message?: string; extra?: Record<string, unknown> };
      send(e?.status ?? 500, { error: String(e?.message ?? err), ...(e?.extra ?? {}) });
    }
  });

  const shutdown = () => {
    server.close(() => app.exit(0));
    setTimeout(() => app.exit(0), 2000).unref();
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);

  if (CFG.tcpPort) {
    if (!CFG.token) throw new Error("SANDBOX_TCP_PORT requires SANDBOX_TOKEN");
    server.listen(CFG.tcpPort, "0.0.0.0", () => console.log(`[sandbox] listening on tcp :${CFG.tcpPort}`));
  } else {
    await fs.mkdir(path.dirname(CFG.socket), { recursive: true });
    await fs.rm(CFG.socket, { force: true });
    server.listen(CFG.socket, () => console.log(`[sandbox] listening on ${CFG.socket}`));
  }
}

app.on("window-all-closed", () => {});
main().catch((err) => {
  console.error("[sandbox] fatal", err);
  app.exit(1);
});

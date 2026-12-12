/**
 * Interactive behavioral scenario runner (`POST /behave`) for `@megabrain/page-sandbox`.
 *
 * Guarantees:
 * - Max 12 scenarios, max 30 steps each, <= 5000 ms per step, <= 45 000 ms total.
 * - Fresh in-memory `AgentPreview` per scenario (zero state bleed).
 * - Re-runs deterministic `pageChecks` at every step with `checkpoint: true` and at the final state.
 * - Captures an annotated failure screenshot when any step, assertion, or check fails.
 */
import fs from "node:fs/promises";
import path from "node:path";
import type { BaseWindow } from "electron";
import { AgentPreview, type BuildFiles, type PreviewEvent } from "./agent-preview.js";
import { drawOverlay, pageChecks, removeOverlay, type PageCheckEvalResult } from "./checks.js";
import type {
  BehaveAssertion,
  BehaveResponse,
  BehaveScenario,
  BehaveScenarioResult,
  BehaveStep,
  CheckIssue,
  ConsoleErrorEntry,
  PageKind,
  PreviewRuntimeEvent,
  ViewportSpec,
} from "./types.js";

export const MAX_SCENARIOS = 12;
export const MAX_STEPS_PER_SCENARIO = 30;
export const MAX_STEP_TIMEOUT_MS = 5_000;
export const MAX_TOTAL_BEHAVE_MS = 45_000;

const DEFAULT_VIEWPORT: ViewportSpec = {
  name: "desktop",
  width: 1440,
  height: 900,
  deviceScaleFactor: 1,
  mobile: false,
};

export interface RunBehaveDeps {
  readonly win: BaseWindow;
  readonly files: BuildFiles;
  readonly buildHash: string;
  readonly outDir: string;
  readonly kind?: PageKind;
  readonly offscreen: boolean;
  readonly nextBuildId: () => string;
}

function sanitizeName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "scenario";
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForSelector(preview: AgentPreview, selector: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    const found = await preview.evaluate<boolean>(`Boolean(document.querySelector(${JSON.stringify(selector)}))`, 2000);
    if (found) return;
    await delay(50);
  }
  throw new Error(`selector not found within ${timeoutMs}ms: ${selector}`);
}

async function evaluateAssertion(preview: AgentPreview, selector: string, expect: BehaveAssertion, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastReason = "assertion not satisfied";
  while (Date.now() <= deadline) {
    const check = await preview.evaluate<{ ok: boolean; reason: string }>(
      `(() => {
        const els = Array.from(document.querySelectorAll(${JSON.stringify(selector)}));
        const exp = ${JSON.stringify(expect)};
        const isVis = (el) => {
          const cs = getComputedStyle(el);
          const r = el.getBoundingClientRect();
          return cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity) > 0.01 && r.width > 0 && r.height > 0;
        };
        if (exp.count !== undefined && els.length !== exp.count) {
          return { ok: false, reason: 'expected count ' + exp.count + ', got ' + els.length };
        }
        if (exp.hidden === true) {
          const anyVis = els.some(isVis);
          if (anyVis) return { ok: false, reason: 'expected selector to be hidden, but visible match found' };
          return { ok: true, reason: '' };
        }
        if (exp.count === 0 && els.length === 0) return { ok: true, reason: '' };
        if (els.length === 0) {
          return { ok: false, reason: 'no element matched selector ' + ${JSON.stringify(selector)} };
        }
        const first = els[0];
        if (exp.visible === true && !isVis(first)) {
          return { ok: false, reason: 'element exists but is not visible' };
        }
        if (exp.textContains !== undefined) {
          const combined = els.map((e) => e.textContent || '').join(' ');
          if (!combined.includes(exp.textContains)) {
            return { ok: false, reason: 'expected text containing ' + JSON.stringify(exp.textContains) + ', got ' + JSON.stringify(combined.trim().slice(0, 140)) };
          }
        }
        if (exp.attr !== undefined) {
          const actual = first.getAttribute(exp.attr.name);
          if (actual !== exp.attr.value) {
            return { ok: false, reason: 'expected attr ' + exp.attr.name + '=' + JSON.stringify(exp.attr.value) + ', got ' + JSON.stringify(actual) };
          }
        }
        return { ok: true, reason: '' };
      })()`,
      Math.min(timeoutMs, 3000),
    );
    if (check.ok) return;
    lastReason = check.reason;
    await delay(60);
  }
  throw new Error(`assert(${selector}) failed: ${lastReason}`);
}

async function runStep(preview: AgentPreview, step: BehaveStep, currentVp: ViewportSpec): Promise<ViewportSpec> {
  const stepTimeout = Math.min(Math.max(step.timeoutMs ?? MAX_STEP_TIMEOUT_MS, 200), MAX_STEP_TIMEOUT_MS);

  switch (step.action) {
    case "click":
    case "hover": {
      const offset = step.offsetX !== undefined || step.offsetY !== undefined;
      const position = offset ? { x: step.offsetX, y: step.offsetY } : step.position;
      if ((offset && step.position !== undefined) ||
          (position !== undefined && (!position || !Number.isFinite(position.x) || !Number.isFinite(position.y))) ||
          "x" in step || "y" in step) {
        throw new Error("Use position:{x,y} or offsetX and offsetY in CSS pixels relative to the selector");
      }
      await waitForSelector(preview, step.selector, stepTimeout);
      const pt = await preview.evaluate<{ ok: boolean; x: number; y: number; reason?: string }>(
        `(() => {
          const el = document.querySelector(${JSON.stringify(step.selector)});
          if (!el) return { ok: false, x: 0, y: 0 };
          el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
          const r = el.getBoundingClientRect();
          const hit = (x, y) => {
            const target = document.elementFromPoint(x, y);
            return target && (target === el || el.contains(target));
          };
          const position = ${JSON.stringify(position ?? null)};
          if (position) {
            const { x, y } = position;
            const bounds = Math.round(r.width) + '×' + Math.round(r.height);
            if (x < 0 || y < 0 || x >= r.width || y >= r.height) {
              return { ok: false, reason: 'position outside ' + bounds + ' CSS pixels' };
            }
            if (!hit(r.left + x, r.top + y)) return { ok: false, reason: 'position misses target within ' + bounds };
            return { ok: true, x: r.left + x, y: r.top + y };
          }
          const x = r.left + r.width / 2, y = r.top + r.height / 2;
          if (hit(x, y)) return { ok: true, x, y };
          // SVG arcs, including dashed circles, often have an empty bounding-box centre.
          if (typeof el.getTotalLength === 'function' && el.getScreenCTM()) {
            const matrix = el.getScreenCTM();
            const length = el.getTotalLength();
            for (let i = 0; i < 96; i++) {
              const p = el.getPointAtLength(length * (i + 0.5) / 96).matrixTransform(matrix);
              if (hit(p.x, p.y)) return { ok: true, x: p.x, y: p.y };
            }
          }
          for (let row = 1; row < 10; row++) for (let col = 1; col < 10; col++) {
            const x = r.left + r.width * col / 10, y = r.top + r.height * row / 10;
            if (hit(x, y)) return { ok: true, x, y };
          }
          return { ok: false };
        })()`,
        stepTimeout,
      );
      if (!pt.ok) throw new Error(`${step.action} failed: ${pt.reason ?? "no visible hit target"} for ${step.selector}`);
      if (step.action === "click") await preview.dispatchMouseClick(pt.x, pt.y);
      else await preview.dispatchHover(pt.x, pt.y);
      await delay(step.action === "click" ? 80 : 60);
      return currentVp;
    }
    case "type": {
      await waitForSelector(preview, step.selector, stepTimeout);
      const ok = await preview.evaluate<boolean>(
        `(() => {
          const el = document.querySelector(${JSON.stringify(step.selector)});
          if (!el) return false;
          el.focus();
          const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const desc = Object.getOwnPropertyDescriptor(proto, 'value');
          const next = ${step.clear !== false ? JSON.stringify(step.text) : `(el.value || '') + ${JSON.stringify(step.text)}`};
          if (desc && desc.set) desc.set.call(el, next);
          else el.value = next;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        })()`,
        stepTimeout,
      );
      if (!ok) throw new Error(`type failed: ${step.selector}`);
      await delay(80);
      return currentVp;
    }
    case "select": {
      await waitForSelector(preview, step.selector, stepTimeout);
      const ok = await preview.evaluate<boolean>(
        `(() => {
          const el = document.querySelector(${JSON.stringify(step.selector)});
          if (!el) return false;
          el.focus();
          const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
          const desc = Object.getOwnPropertyDescriptor(proto, 'value');
          if (desc && desc.set) desc.set.call(el, ${JSON.stringify(step.value)});
          else el.value = ${JSON.stringify(step.value)};
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        })()`,
        stepTimeout,
      );
      if (!ok) throw new Error(`select failed: ${step.selector}`);
      await delay(80);
      return currentVp;
    }
    case "press": {
      if (step.selector) {
        await waitForSelector(preview, step.selector, stepTimeout);
        await preview.evaluate(`document.querySelector(${JSON.stringify(step.selector)})?.focus?.(); 0`, stepTimeout);
      }
      await preview.dispatchKey(step.key);
      await delay(80);
      return currentVp;
    }
    case "scroll": {
      await preview.evaluate(
        `(() => {
          const sel = ${JSON.stringify(step.selector ?? null)};
          if (sel) {
            const el = document.querySelector(sel);
            if (!el) throw new Error('scroll selector not found: ' + sel);
            el.scrollTo(${step.x ?? 0}, ${step.y ?? 0});
          } else {
            window.scrollTo(${step.x ?? 0}, ${step.y ?? 0});
          }
          return 0;
        })()`,
        stepTimeout,
      );
      await delay(60);
      return currentVp;
    }
    case "resize": {
      const nextVp: ViewportSpec = {
        name: `resize-${step.width}x${step.height}`,
        width: step.width,
        height: step.height,
        deviceScaleFactor: step.mobile ? 2 : 1,
        mobile: step.mobile ?? step.width <= 768,
      };
      await preview.setViewport(nextVp);
      await delay(80);
      return nextVp;
    }
    case "wait": {
      if (step.selector) {
        await waitForSelector(preview, step.selector, stepTimeout);
      } else {
        await delay(Math.min(step.ms ?? 200, stepTimeout));
      }
      return currentVp;
    }
    case "assert": {
      await evaluateAssertion(preview, step.selector, step.expect, stepTimeout);
      return currentVp;
    }
    default:
      throw new Error("unknown scenario action");
  }
}

export async function runBehaveScenarios(
  deps: RunBehaveDeps,
  scenarios: readonly BehaveScenario[],
): Promise<BehaveResponse> {
  if (!Array.isArray(scenarios) || scenarios.length === 0) {
    throw Object.assign(new Error("behave requires a non-empty scenarios array"), { status: 400 });
  }
  if (scenarios.length > MAX_SCENARIOS) {
    throw Object.assign(new Error(`too many scenarios (${scenarios.length} > max ${MAX_SCENARIOS})`), { status: 400 });
  }
  for (const sc of scenarios) {
    if (!sc.name || !Array.isArray(sc.steps)) {
      throw Object.assign(new Error("each scenario requires name and steps[]"), { status: 400 });
    }
    if (sc.steps.length > MAX_STEPS_PER_SCENARIO) {
      throw Object.assign(
        new Error(`scenario "${sc.name}" has ${sc.steps.length} steps (max ${MAX_STEPS_PER_SCENARIO})`),
        { status: 400 },
      );
    }
  }

  const startedAt = Date.now();
  const shotDir = path.join(deps.outDir, "behave", `${startedAt}-${deps.buildHash.slice(0, 12)}`);
  await fs.mkdir(shotDir, { recursive: true });
  const results: BehaveScenarioResult[] = [];
  let proofCount = 0;

  for (let scIdx = 0; scIdx < scenarios.length; scIdx += 1) {
    const sc = scenarios[scIdx]!;
    if (Date.now() - startedAt > MAX_TOTAL_BEHAVE_MS) {
      results.push({
        name: sc.name,
        pass: false,
        stepsCompleted: 0,
        totalSteps: sc.steps.length,
        durationMs: 0,
        error: `total behave timeout exceeded (${MAX_TOTAL_BEHAVE_MS}ms)`,
        issues: [],
        consoleErrors: [],
        runtime: [],
      });
      continue;
    }

    const scStart = Date.now();
    let hoverStep: number | undefined;
    let hoverProof: BehaveScenarioResult["hoverProof"];
    const events: PreviewEvent[] = [];
    const defaultVp: ViewportSpec =
      sc.viewport ??
      (deps.kind === "presentation"
        ? { name: "deck", width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false }
        : DEFAULT_VIEWPORT);

    const preview = new AgentPreview({
      buildId: deps.nextBuildId(),
      files: deps.files,
      onEvent: (e) => events.push(e),
      hangTimeoutMs: 3000,
      offscreen: deps.offscreen,
    });

    deps.win.contentView.addChildView(preview.view);
    preview.view.setBounds({ x: 0, y: 0, width: defaultVp.width, height: defaultVp.height });

    let stepsCompleted = 0;
    let failedStepIndex: number | undefined;
    let errorMsg: string | undefined;
    let latestIssues: CheckIssue[] = [];
    let currentVp = defaultVp;

    const runCheckpoint = async (): Promise<CheckIssue[]> => {
      if (!(await preview.eventLoopAlive(250))) {
        events.push({ kind: "hang" });
        throw new Error("event loop blocked during behavioral step");
      }
      const res = await preview.evaluate<PageCheckEvalResult>(
        `(${pageChecks.toString()})(${JSON.stringify({
          minFontPx: currentVp.mobile ? 12 : 11,
          maxIssues: 40,
          kind: deps.kind,
          viewportName: currentVp.name,
          requireFooterUpdated: false,
        })})`,
        5000,
      );
      return res.issues;
    };

    try {
      await preview.init();
      await preview.setViewport(currentVp);
      await preview.load();
      await delay(150);

      for (let i = 0; i < sc.steps.length; i += 1) {
        if (Date.now() - startedAt > MAX_TOTAL_BEHAVE_MS) {
          failedStepIndex = i;
          throw new Error(`total behave budget exceeded (${MAX_TOTAL_BEHAVE_MS}ms)`);
        }
        const step = sc.steps[i]!;
        try {
          currentVp = await runStep(preview, step, currentVp);
          if (step.action === "resize") {
            preview.view.setBounds({ x: 0, y: 0, width: currentVp.width, height: currentVp.height });
          }
          if (step.checkpoint) {
            latestIssues = await runCheckpoint();
            const errs = latestIssues.filter((x) => x.severity === "error");
            if (errs.length > 0) {
              failedStepIndex = i;
              throw new Error(`checkpoint failed at step ${i} (${step.action}): ${errs[0]!.rule} — ${errs[0]!.detail}`);
            }
          }
          if (step.action === "hover") hoverStep = i;
          else if (step.action !== "assert" && step.action !== "wait") hoverStep = undefined;
          if (step.action === "assert" && hoverStep !== undefined && step.expect.visible === true &&
              !step.expect.hidden && step.expect.count !== 0 && !hoverProof && proofCount < 4) {
            // Capture before the next action can dismiss the tooltip. A failed scenario
            // never contributes a proof to the reviewer.
            const file = path.join(shotDir, `${scIdx + 1}-hover.png`);
            await fs.writeFile(file, await preview.screenshot());
            hoverProof = { path: file, hoverStep, assertStep: i };
            proofCount++;
          }
          stepsCompleted = i + 1;
        } catch (err) {
          failedStepIndex = i;
          throw err;
        }
      }

      // Let scheduled effects and promise rejections surface after the last interaction.
      await new Promise((resolve) => setTimeout(resolve, 250));
      // Final deterministic check on the resulting state of the scenario.
      latestIssues = await runCheckpoint();
      const finalErrs = latestIssues.filter((x) => x.severity === "error");
      if (finalErrs.length > 0) {
        throw new Error(`final state check failed: ${finalErrs[0]!.rule} — ${finalErrs[0]!.detail}`);
      }
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : String(err);
    }

    const consoleErrors: ConsoleErrorEntry[] = events
      .filter((e): e is Extract<PreviewEvent, { kind: "console" }> => e.kind === "console" && e.level === "error")
      .map((e) => ({ message: e.message.slice(0, 500), source: e.source, line: e.line }));
    const runtime: PreviewRuntimeEvent[] = events.filter((e): e is PreviewRuntimeEvent => e.kind !== "console");
    const runtimeFatal = runtime.some(
      (e) => e.kind === "exception" || e.kind === "crash" || e.kind === "hang" || e.kind === "network-blocked" || e.kind === "dialog" || e.kind === "navigation-blocked",
    );
    const hasErrors =
      Boolean(errorMsg) ||
      latestIssues.some((x) => x.severity === "error") ||
      consoleErrors.length > 0 ||
      runtimeFatal;

    if (!errorMsg && (consoleErrors.length > 0 || runtimeFatal)) {
      errorMsg = consoleErrors[0]?.message ?? `runtime error: ${runtime[0]?.kind ?? "unknown"}`;
    }

    let failureShot: string | undefined;
    if (hasErrors) {
      try {
        if (latestIssues.length > 0) {
          await preview.evaluate(`(${drawOverlay.toString()})(${JSON.stringify(latestIssues)}); 0`, 3000);
        }
        failureShot = path.join(shotDir, `${scIdx + 1}-${sanitizeName(sc.name)}.failed.png`);
        await fs.writeFile(failureShot, await preview.screenshot({ fullPage: true }));
        if (latestIssues.length > 0) {
          await preview.evaluate(`(${removeOverlay.toString()})(); 0`, 2000).catch(() => {});
        }
      } catch {
        // Renderer may have crashed or hung; skip screenshot gracefully.
      }
    }

    deps.win.contentView.removeChildView(preview.view);
    await preview.dispose();

    results.push({
      name: sc.name,
      pass: !hasErrors,
      stepsCompleted,
      totalSteps: sc.steps.length,
      durationMs: Date.now() - scStart,
      ...(errorMsg ? { error: errorMsg } : {}),
      ...(failedStepIndex !== undefined ? { failedStepIndex } : {}),
      issues: latestIssues,
      consoleErrors,
      runtime,
      ...(failureShot ? { screenshot: failureShot } : {}),
      ...(!hasErrors && hoverProof ? { hoverProof } : {}),
    });
  }

  return {
    hash: deps.buildHash,
    pass: results.every((r) => r.pass),
    scenarios: results,
    totalDurationMs: Date.now() - startedAt,
  };
}

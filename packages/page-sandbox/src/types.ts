/** Shared types and constants for `@megabrain/page-sandbox` (no Electron runtime dependency). */

export const SANDBOX_ELECTRON_VERSION = "45.7.0";
export const MAX_BUNDLE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_ITERATIONS = 8;
export const MIN_MAX_ITERATIONS = 1;
export const MAX_MAX_ITERATIONS = 8;

export type PageKind = "report" | "presentation" | "dashboard" | "diagram" | "timeline" | "comparison" | "spec";

export const BEHAVE_REQUIRED_KINDS: ReadonlySet<PageKind> = new Set<PageKind>([
  "presentation",
  "dashboard",
  "comparison",
]);

export const FOOTER_REQUIRED_KINDS: ReadonlySet<PageKind> = new Set<PageKind>([
  "report",
  "spec",
  "diagram",
  "timeline",
  "comparison",
  "dashboard",
]);

export type Severity = "error" | "warning";

export type CheckRule =
  | "page-horizontal-overflow"
  | "off-viewport"
  | "text-clipped"
  | "text-truncated"
  | "overlap"
  | "image-broken"
  | "collapsed-text"
  | "text-too-small"
  | "react-error"
  | "doc-shell"
  | "net-none"
  | "svg-text-fit"
  | "mobile-collapse"
  | "print-layout"
  | "focus-visible"
  | "status-not-color-only"
  | "footer-updated"
  | "progress-block"
  | "anchor-scroll-margin"
  | "chart-axes"
  | "data-truncation"
  | "secrets-grep"
  | "no-dangerous-html"
  | "no-local-storage"
  | "deck-fit"
  | "empty-page"
  | "BUNDLE_TOO_LARGE";

export interface CheckRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface CheckIssue {
  readonly id: number;
  readonly rule: CheckRule;
  readonly severity: Severity;
  readonly selector: string;
  readonly other?: string;
  readonly text?: string;
  readonly rect: CheckRect;
  readonly detail: string;
}

export interface StaticCheckIssue {
  readonly rule: CheckRule;
  readonly severity: Severity;
  readonly file: string;
  readonly detail: string;
  readonly match?: string;
}

export interface ViewportSpec {
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly deviceScaleFactor?: number;
  readonly mobile?: boolean;
}

export interface AxeViolation {
  readonly id: string;
  readonly impact: string;
  readonly help: string;
  readonly nodes: readonly string[];
}

export interface ConsoleErrorEntry {
  readonly message: string;
  readonly source: string;
  readonly line: number;
}

export type PreviewRuntimeEvent =
  | { readonly kind: "exception"; readonly text: string; readonly url?: string; readonly line?: number; readonly stack?: string }
  | { readonly kind: "network-blocked"; readonly url: string }
  | { readonly kind: "navigation-blocked"; readonly url: string }
  | { readonly kind: "dialog"; readonly type: string; readonly message: string }
  | { readonly kind: "hang" }
  | { readonly kind: "crash"; readonly reason: string };

export interface ViewportCheckResult {
  readonly viewport: string;
  readonly visibleText?: string;
  readonly width: number;
  readonly height: number;
  readonly pass: boolean;
  readonly errors: number;
  readonly warnings: number;
  readonly interactiveControls: number;
  readonly issues: readonly CheckIssue[];
  readonly consoleErrors: readonly ConsoleErrorEntry[];
  readonly runtime: readonly PreviewRuntimeEvent[];
  readonly axe: readonly AxeViolation[];
  readonly thumbnail?: string;
  readonly screenshot?: string;
  readonly annotated?: string;
  readonly fatal?: string;
  readonly skipped?: string;
}

export interface PrintCheckResult {
  readonly pass: boolean;
  readonly issues: readonly CheckIssue[];
}

export interface CheckResponse {
  readonly hash: string;
  readonly pass: boolean;
  readonly errors: number;
  readonly warnings: number;
  readonly interactiveControls: number;
  readonly reportDir: string;
  readonly staticIssues: readonly StaticCheckIssue[];
  readonly print: PrintCheckResult;
  readonly results: readonly ViewportCheckResult[];
}

export interface BehaveAssertion {
  readonly visible?: boolean;
  readonly hidden?: boolean;
  readonly textContains?: string;
  readonly count?: number;
  readonly attr?: { readonly name: string; readonly value: string };
}

export type BehaveStep =
  | {
      readonly action: "click" | "hover";
      readonly selector: string;
      /** CSS pixels from the top left of the rendered bounding box. */
      readonly position?: { readonly x: number; readonly y: number };
      readonly offsetX?: number;
      readonly offsetY?: number;
      readonly checkpoint?: boolean;
      readonly timeoutMs?: number;
    }
  | { readonly action: "type"; readonly selector: string; readonly text: string; readonly clear?: boolean; readonly checkpoint?: boolean; readonly timeoutMs?: number }
  | { readonly action: "select"; readonly selector: string; readonly value: string; readonly checkpoint?: boolean; readonly timeoutMs?: number }
  | { readonly action: "press"; readonly key: string; readonly selector?: string; readonly checkpoint?: boolean; readonly timeoutMs?: number }
  | { readonly action: "scroll"; readonly selector?: string; readonly x?: number; readonly y?: number; readonly checkpoint?: boolean; readonly timeoutMs?: number }
  | { readonly action: "resize"; readonly width: number; readonly height: number; readonly mobile?: boolean; readonly checkpoint?: boolean; readonly timeoutMs?: number }
  | { readonly action: "wait"; readonly ms?: number; readonly selector?: string; readonly checkpoint?: boolean; readonly timeoutMs?: number }
  | { readonly action: "assert"; readonly selector: string; readonly expect: BehaveAssertion; readonly checkpoint?: boolean; readonly timeoutMs?: number };

export interface BehaveScenario {
  readonly name: string;
  readonly viewport?: ViewportSpec;
  readonly steps: readonly BehaveStep[];
}

export interface BehaveScenarioResult {
  readonly name: string;
  readonly pass: boolean;
  readonly stepsCompleted: number;
  readonly totalSteps: number;
  readonly durationMs: number;
  readonly error?: string;
  readonly failedStepIndex?: number;
  readonly issues: readonly CheckIssue[];
  readonly consoleErrors: readonly ConsoleErrorEntry[];
  readonly runtime: readonly PreviewRuntimeEvent[];
  readonly screenshot?: string;
  readonly hoverProof?: { readonly path: string; readonly hoverStep: number; readonly assertStep: number };
}

export interface BehaveResponse {
  readonly hash: string;
  readonly pass: boolean;
  readonly scenarios: readonly BehaveScenarioResult[];
  readonly totalDurationMs: number;
}

export interface ReviewGateVerdict {
  readonly buildHash: string;
  readonly overall: number;
  readonly minScore: number;
  readonly scores: Readonly<Record<string, number>>;
  readonly kindChecksPassed: boolean;
  readonly briefSatisfied: boolean;
  readonly decision: "accept" | "refine" | "repair";
  readonly pass: boolean;
  readonly model?: string;
  readonly issues?: readonly string[];
}

export type PageDeliveryStatus = "passed" | "passed_with_warnings" | "best_effort";

export interface BuildResponse {
  readonly thumbnail?: string;
  readonly ok: boolean;
  readonly code?: "MAX_ITERATIONS_EXCEEDED" | "BUNDLE_TOO_LARGE" | "BUILD_FAILED";
  readonly durationMs: number;
  readonly iterations: number;
  readonly maxIterations: number;
  readonly hash?: string;
  readonly files?: readonly string[];
  readonly bytes?: number;
  readonly maxBytes?: number;
  readonly typeErrors: readonly string[];
  readonly log?: string;
  readonly warnings?: string;
}

export interface SnapshotResponse {
  readonly ok: true;
  readonly status: PageDeliveryStatus;
  readonly dir: string;
  readonly htmlPath: string;
  readonly hash: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly iterations: number;
  readonly electron: string;
  readonly chromium: string;
  readonly createdAt: string;
  readonly gates: {
    readonly runtime: boolean;
    readonly check: boolean;
    readonly behaveRequired: boolean;
    readonly behave: boolean;
    readonly review: boolean;
    readonly forced: boolean;
    readonly missing: readonly string[];
  };
}

export interface HealthResponse {
  readonly ok: true;
  readonly electron: string;
  readonly chromium: string;
  readonly iterations: number;
  readonly maxIterations: number;
  readonly lastBuild?: string;
  readonly gates: {
    readonly check?: { readonly hash: string; readonly pass: boolean; readonly interactiveControls: number };
    readonly behave?: { readonly hash: string; readonly pass: boolean };
    readonly review?: { readonly hash: string; readonly pass: boolean; readonly overall: number; readonly minScore: number };
  };
}

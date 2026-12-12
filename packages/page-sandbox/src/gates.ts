/**
 * Hard quality gate state machine for `@megabrain/page-sandbox`.
 * Enforces `maxIterations` on `/build` and buildHash-bound `check`, `behave`, and `review` gates on `/snapshot`.
 */
import {
  BEHAVE_REQUIRED_KINDS,
  DEFAULT_MAX_ITERATIONS,
  MAX_MAX_ITERATIONS,
  MIN_MAX_ITERATIONS,
  type BehaveScenario,
  type PageDeliveryStatus,
  type PageKind,
  type ReviewGateVerdict,
} from "./types.js";

export interface BuildGateRecord {
  readonly hash: string;
  readonly bytes: number;
  readonly durationMs: number;
  readonly typeErrors: readonly string[];
  readonly warnings?: string;
}

export interface CheckGateRecord {
  readonly hash: string;
  readonly pass: boolean;
  readonly errors: number;
  readonly warnings: number;
  readonly interactiveControls: number;
  readonly kind?: PageKind;
}

export interface BehaveGateRecord {
  readonly hash: string;
  readonly pass: boolean;
  readonly verifiedInteraction?: boolean;
  readonly scenarios: number;
  readonly failed: number;
}

export interface SnapshotGateEvaluation {
  readonly allowed: boolean;
  readonly code?: "NO_BUILD" | "GATE_NOT_MET";
  readonly status?: PageDeliveryStatus;
  readonly missing: readonly ("build" | "check" | "behave" | "review")[];
  readonly reasons: readonly string[];
  readonly checkPassed: boolean;
  readonly behaveRequired: boolean;
  readonly behavePassed: boolean;
  readonly reviewPassed: boolean;
  readonly forced: boolean;
}

export function clampMaxIterations(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_MAX_ITERATIONS;
  const n = Math.trunc(value);
  if (n < MIN_MAX_ITERATIONS || n > MAX_MAX_ITERATIONS) {
    throw new Error(`maxIterations must be an integer between ${MIN_MAX_ITERATIONS} and ${MAX_MAX_ITERATIONS}, got ${value}`);
  }
  return n;
}

export function isReviewPassing(verdict: {
  readonly overall: number;
  readonly minScore: number;
  readonly kindChecksPassed: boolean;
  readonly briefSatisfied: boolean;
  readonly decision: ReviewGateVerdict["decision"];
}): boolean {
  return verdict.decision === "accept" && verdict.briefSatisfied && verdict.kindChecksPassed &&
    verdict.overall >= 4 && verdict.minScore >= 3;
}

/** Initial-state assertions may supplement, but cannot replace, a verified interaction. */
export function hasBehaviorEvidence(scenarios: readonly BehaveScenario[]): boolean {
  return scenarios.some(({ steps }) => {
    let acted = false;
    return steps.some((step) => {
      if (["click", "type", "select", "hover", "press", "scroll"].includes(step.action)) acted = true;
      if (!acted || step.action !== "assert" || !step.selector?.trim() || !step.expect) return false;
      const { visible, hidden, textContains, count, attr } = step.expect;
      return visible === true || hidden === true || Boolean(textContains?.trim()) ||
        (typeof count === "number" && Number.isInteger(count) && count >= 0) ||
        Boolean(attr?.name?.trim() && typeof attr.value === "string");
    });
  });
}

export class SandboxGateMachine {
  private _maxIterations: number;
  private _iterations = 0;
  private _build?: BuildGateRecord;
  private _check?: CheckGateRecord;
  private _behave?: BehaveGateRecord;
  private _review?: ReviewGateVerdict;

  constructor(maxIterations = DEFAULT_MAX_ITERATIONS) {
    this._maxIterations = clampMaxIterations(maxIterations);
  }

  get maxIterations(): number {
    return this._maxIterations;
  }

  setMaxIterations(value: number): void {
    this._maxIterations = clampMaxIterations(value);
  }

  get iterations(): number {
    return this._iterations;
  }

  get lastBuild(): BuildGateRecord | undefined {
    return this._build;
  }

  get lastCheck(): CheckGateRecord | undefined {
    return this._check;
  }

  get lastBehave(): BehaveGateRecord | undefined {
    return this._behave;
  }

  get lastReview(): ReviewGateVerdict | undefined {
    return this._review;
  }

  resetSession(maxIterations?: number): void {
    if (maxIterations !== undefined) this._maxIterations = clampMaxIterations(maxIterations);
    this._iterations = 0;
    this._build = undefined;
    this._check = undefined;
    this._behave = undefined;
    this._review = undefined;
  }

  /** Checks whether another build is permitted within `maxIterations`. */
  canStartBuild(): { readonly allowed: true } | { readonly allowed: false; readonly code: "MAX_ITERATIONS_EXCEEDED"; readonly message: string } {
    if (this._iterations >= this._maxIterations) {
      return {
        allowed: false,
        code: "MAX_ITERATIONS_EXCEEDED",
        message: `build iteration budget exhausted (${this._iterations}/${this._maxIterations}); only verified pages can be published`,
      };
    }
    return { allowed: true };
  }

  /** Consumes one build iteration (whether it succeeds or fails). */
  consumeIteration(): number {
    this._iterations += 1;
    return this._iterations;
  }

  /** A source edit or failed build must never leave an older checked bundle publishable. */
  invalidateBuild(): void {
    this._build = undefined;
    this._check = undefined;
    this._behave = undefined;
    this._review = undefined;
  }

  recordBuildSuccess(record: BuildGateRecord): void {
    this.invalidateBuild();
    this._build = record;
  }

  recordBuildFailure(): void {
    this.invalidateBuild();
  }

  recordCheck(record: CheckGateRecord): void {
    this._review = undefined;
    this._check = record;
  }

  recordBehave(record: BehaveGateRecord): void {
    this._review = undefined;
    this._behave = record;
  }

  recordReview(verdict: Omit<ReviewGateVerdict, "pass">): ReviewGateVerdict {
    const pass = isReviewPassing(verdict);
    const full: ReviewGateVerdict = { ...verdict, pass };
    this._review = full;
    return full;
  }

  evaluateSnapshot(opts: { readonly force?: boolean; readonly kind?: PageKind } = {}): SnapshotGateEvaluation {
    if (!this._build) {
      return {
        allowed: false,
        code: "NO_BUILD",
        missing: ["build"],
        reasons: ["nothing built yet: call /build first"],
        checkPassed: false,
        behaveRequired: false,
        behavePassed: false,
        reviewPassed: false,
        forced: Boolean(opts.force),
      };
    }

    const hash = this._build.hash;
    const effectiveKind = opts.kind ?? this._check?.kind;
    const checkMatches = this._check?.hash === hash;
    const checkPassed = Boolean(checkMatches && this._check?.pass && this._check.errors === 0 &&
      (!opts.kind || !this._check.kind || this._check.kind === opts.kind));

    const interactiveControls = checkMatches ? (this._check?.interactiveControls ?? 0) : 0;
    const behaveRequired =
      interactiveControls > 0 || (effectiveKind !== undefined && BEHAVE_REQUIRED_KINDS.has(effectiveKind));
    const behaveMatches = this._behave?.hash === hash;
    const behavePassed = behaveMatches
      ? Boolean(this._behave?.pass && this._behave.scenarios > 0 && this._behave.failed === 0 &&
          (!behaveRequired || this._behave.verifiedInteraction === true))
      : !behaveRequired;

    const reviewMatches = this._review?.buildHash === hash;
    const reviewPassed = Boolean(reviewMatches && this._review && isReviewPassing(this._review));

    const missing: SnapshotGateEvaluation["missing"][number][] = [];
    const reasons: string[] = [];

    if (this._build.typeErrors.length > 0) {
      missing.push("build");
      reasons.push(`TypeScript failed: ${this._build.typeErrors[0]}`);
    }
    if (!checkPassed) {
      missing.push("check");
      reasons.push(checkMatches ? `check failed (${this._check?.errors ?? 0} error(s))` : "check not run for current buildHash");
    }
    if (!behavePassed) {
      missing.push("behave");
      reasons.push(
        behaveMatches
          ? `behave failed (${this._behave?.failed ?? 0}/${this._behave?.scenarios ?? 0} scenario(s) failed)`
          : `behave is required (${interactiveControls > 0 ? `${interactiveControls} interactive controls` : `kind=${effectiveKind}`}) and not run for current buildHash`,
      );
    }
    if (!reviewPassed) {
      missing.push("review");
      reasons.push(
        reviewMatches && this._review
          ? `review requires ${this._review.decision}: ${this._review.issues?.[0] ?? "inspect page.review"}`
          : "trusted visual review verdict missing for current buildHash",
      );
    }

    if (missing.length === 0) {
      const status: PageDeliveryStatus = (this._check?.warnings ?? 0) > 0 ? "passed_with_warnings" : "passed";
      return {
        allowed: true,
        status,
        missing: [],
        reasons: [],
        checkPassed,
        behaveRequired,
        behavePassed,
        reviewPassed,
        forced: false,
      };
    }

    // An exhausted budget can waive only a cosmetic refinement explicitly identified by the reviewer.
    if (opts.force && this._iterations >= this.maxIterations && missing.length === 1 && missing[0] === "review" &&
        reviewMatches && this._review?.decision === "refine" && this._review.briefSatisfied &&
        this._review.kindChecksPassed && this._review.minScore >= 3) {
      return {
        allowed: true,
        status: "best_effort",
        missing,
        reasons,
        checkPassed,
        behaveRequired,
        behavePassed,
        reviewPassed,
        forced: true,
      };
    }

    return {
      allowed: false,
      code: "GATE_NOT_MET",
      missing,
      reasons,
      checkPassed,
      behaveRequired,
      behavePassed,
      reviewPassed,
      forced: false,
    };
  }
}

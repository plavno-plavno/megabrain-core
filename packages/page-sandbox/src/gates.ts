/**
 * Hard quality gate state machine for `@megabrain/page-sandbox`.
 * Enforces `maxIterations` on `/build` and buildHash-bound `check`, `behave`, and `review` gates on `/snapshot`.
 */
import {
  BEHAVE_REQUIRED_KINDS,
  DEFAULT_MAX_ITERATIONS,
  MAX_MAX_ITERATIONS,
  MIN_MAX_ITERATIONS,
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
}): boolean {
  return verdict.overall >= 4 && verdict.minScore >= 3 && verdict.kindChecksPassed;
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
        message: `build iteration budget exhausted (${this._iterations}/${this._maxIterations}); pass force:true to /snapshot for best_effort delivery or abort`,
      };
    }
    return { allowed: true };
  }

  /** Consumes one build iteration (whether it succeeds or fails). */
  consumeIteration(): number {
    this._iterations += 1;
    return this._iterations;
  }

  /** Records a successful build and invalidates any previous build's gates. */
  recordBuildSuccess(record: BuildGateRecord): void {
    this._build = record;
    if (this._check?.hash !== record.hash) this._check = undefined;
    if (this._behave?.hash !== record.hash) this._behave = undefined;
    if (this._review?.buildHash !== record.hash) this._review = undefined;
  }

  recordBuildFailure(): void {
    // Keep previous successful build intact for optional force:true best_effort?
    // Wait: spec says "либо публикует лучший собранный вариант через force:true".
    // Keeping _build intact if a prior good build exists lets force:true still publish it if needed,
    // while gates remain bound to _build.hash! If no prior build exists, _build stays undefined.
  }

  recordCheck(record: CheckGateRecord): void {
    this._check = record;
  }

  recordBehave(record: BehaveGateRecord): void {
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
    const checkPassed = Boolean(checkMatches && this._check?.pass);

    const interactiveControls = checkMatches ? (this._check?.interactiveControls ?? 0) : 0;
    const behaveRequired =
      interactiveControls > 0 || (effectiveKind !== undefined && BEHAVE_REQUIRED_KINDS.has(effectiveKind));
    const behaveMatches = this._behave?.hash === hash;
    const behavePassed = !behaveRequired || Boolean(behaveMatches && this._behave?.pass);

    const reviewMatches = this._review?.buildHash === hash;
    const reviewPassed = Boolean(
      reviewMatches &&
        this._review &&
        this._review.pass &&
        isReviewPassing({
          overall: this._review.overall,
          minScore: this._review.minScore,
          kindChecksPassed: this._review.kindChecksPassed,
        }),
    );

    const missing: ("check" | "behave" | "review")[] = [];
    const reasons: string[] = [];

    if (!checkPassed) {
      missing.push("check");
      reasons.push(checkMatches ? `check failed (${this._check?.errors ?? 0} error(s))` : "check not run for current buildHash");
    }
    if (behaveRequired && !behavePassed) {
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
          ? `visual review failed (overall=${this._review.overall}, minScore=${this._review.minScore}, kindChecksPassed=${this._review.kindChecksPassed})`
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

    if (opts.force) {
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

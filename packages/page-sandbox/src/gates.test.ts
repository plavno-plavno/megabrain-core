import { describe, expect, it } from "vitest";
import { clampMaxIterations, isReviewPassing, SandboxGateMachine } from "./gates.js";

describe("page-sandbox: Конечный автомат жёстких шлюзов и лимит итераций", () => {
  it("clampMaxIterations принимает 1..8 (по умолчанию 5) и отклоняет значения вне диапазона", () => {
    expect(clampMaxIterations(undefined)).toBe(5);
    expect(clampMaxIterations(1)).toBe(1);
    expect(clampMaxIterations(8)).toBe(8);
    expect(() => clampMaxIterations(0)).toThrow();
    expect(() => clampMaxIterations(9)).toThrow();
  });

  it("Превышение лимита итераций возвращает MAX_ITERATIONS_EXCEEDED на (maxIterations + 1)-й сборке", () => {
    const gm = new SandboxGateMachine(2);
    expect(gm.canStartBuild().allowed).toBe(true);
    gm.consumeIteration();
    expect(gm.canStartBuild().allowed).toBe(true);
    gm.consumeIteration();
    const third = gm.canStartBuild();
    expect(third.allowed).toBe(false);
    if (!third.allowed) expect(third.code).toBe("MAX_ITERATIONS_EXCEEDED");
  });

  it("Отказ при непройденной или устаревшей проверке (GATE_NOT_MET)", () => {
    const gm = new SandboxGateMachine(5);
    expect(gm.evaluateSnapshot().code).toBe("NO_BUILD");

    gm.consumeIteration();
    gm.recordBuildSuccess({ hash: "h1", bytes: 50_000, durationMs: 200, typeErrors: [] });
    const g1 = gm.evaluateSnapshot({ kind: "report" });
    expect(g1.allowed).toBe(false);
    expect(g1.code).toBe("GATE_NOT_MET");
    expect(g1.missing).toEqual(["check", "review"]);

    // Pass check + review on h1 for a static report (0 interactive controls -> behave optional).
    gm.recordCheck({ hash: "h1", pass: true, errors: 0, warnings: 0, interactiveControls: 0, kind: "report" });
    gm.recordReview({
      buildHash: "h1",
      overall: 4.5,
      minScore: 4,
      scores: { hierarchy: 5, alignment: 4, spacing: 4, typography: 5, color: 4, dataViz: 4, consistency: 5, density: 5 },
      kindChecksPassed: true,
    });
    const g2 = gm.evaluateSnapshot({ kind: "report" });
    expect(g2.allowed).toBe(true);
    expect(g2.status).toBe("passed");
    expect(g2.behaveRequired).toBe(false);

    // New build invalidates previous check/review gates!
    gm.consumeIteration();
    gm.recordBuildSuccess({ hash: "h2", bytes: 51_000, durationMs: 210, typeErrors: [] });
    const g3 = gm.evaluateSnapshot({ kind: "report" });
    expect(g3.allowed).toBe(false);
    expect(g3.missing).toEqual(["check", "review"]);
  });

  it("Обязательность page.behave для интерактивных страниц и kind ∈ {presentation, dashboard, comparison}", () => {
    const gm = new SandboxGateMachine(5);
    gm.consumeIteration();
    gm.recordBuildSuccess({ hash: "h1", bytes: 80_000, durationMs: 300, typeErrors: [] });
    gm.recordCheck({ hash: "h1", pass: true, errors: 0, warnings: 1, interactiveControls: 3, kind: "dashboard" });
    gm.recordReview({
      buildHash: "h1",
      overall: 4.2,
      minScore: 3,
      scores: { hierarchy: 4, alignment: 4, spacing: 4, typography: 4, color: 5, dataViz: 5, consistency: 4, density: 3 },
      kindChecksPassed: true,
    });

    const withoutBehave = gm.evaluateSnapshot({ kind: "dashboard" });
    expect(withoutBehave.allowed).toBe(false);
    expect(withoutBehave.code).toBe("GATE_NOT_MET");
    expect(withoutBehave.behaveRequired).toBe(true);
    expect(withoutBehave.missing).toEqual(["behave"]);

    gm.recordBehave({ hash: "h1", pass: true, scenarios: 2, failed: 0 });
    const withBehave = gm.evaluateSnapshot({ kind: "dashboard" });
    expect(withBehave.allowed).toBe(true);
    expect(withBehave.status).toBe("passed_with_warnings");
  });

  it("Отказ при непройденном визуальном ревью (overall=4.1, но minScore=2) и обход force: true -> best_effort", () => {
    expect(isReviewPassing({ overall: 4.1, minScore: 2, kindChecksPassed: true })).toBe(false);
    expect(isReviewPassing({ overall: 3.9, minScore: 3, kindChecksPassed: true })).toBe(false);
    expect(isReviewPassing({ overall: 4.0, minScore: 3, kindChecksPassed: false })).toBe(false);
    expect(isReviewPassing({ overall: 4.0, minScore: 3, kindChecksPassed: true })).toBe(true);

    const gm = new SandboxGateMachine(5);
    gm.consumeIteration();
    gm.recordBuildSuccess({ hash: "h1", bytes: 50_000, durationMs: 100, typeErrors: [] });
    gm.recordCheck({ hash: "h1", pass: true, errors: 0, warnings: 0, interactiveControls: 0, kind: "report" });
    const verdict = gm.recordReview({
      buildHash: "h1",
      overall: 4.1,
      minScore: 2,
      scores: { spacing: 2, hierarchy: 5 },
      kindChecksPassed: true,
    });
    expect(verdict.pass).toBe(false);

    const denied = gm.evaluateSnapshot({ kind: "report" });
    expect(denied.allowed).toBe(false);
    expect(denied.missing).toEqual(["review"]);

    const forced = gm.evaluateSnapshot({ kind: "report", force: true });
    expect(forced.allowed).toBe(true);
    expect(forced.status).toBe("best_effort");
    expect(forced.forced).toBe(true);
    expect(forced.missing).toEqual(["review"]);
  });
});

import { useMemo, useState } from "react";
import { ProgressBar } from "./ProgressBar";
import { StatusPill } from "./StatusPill";

export interface MatrixCriterion {
  readonly id: string;
  readonly label: string;
  /** Initial weight (positive number; automatically normalized to sum to 1.0). */
  readonly weight: number;
  readonly description?: string;
}

export interface MatrixScoreCell {
  readonly score: number;
  readonly rationale: string;
}

export interface MatrixCandidate {
  readonly id: string;
  readonly name: string;
  readonly summary?: string;
  readonly scores: Readonly<Record<string, MatrixScoreCell>>;
  /** Optional binary pass/fail hard requirements (`reqId -> passed`). */
  readonly hardRequirements?: Readonly<Record<string, boolean>>;
}

export interface HardRequirementDef {
  readonly id: string;
  readonly label: string;
}

export interface WeightedMatrixProps {
  readonly criteria: readonly MatrixCriterion[];
  readonly candidates: readonly MatrixCandidate[];
  readonly hardRequirements?: readonly HardRequirementDef[];
  readonly maxScore?: number;
  readonly className?: string;
}

function normalizeWeights(raw: Record<string, number>, ids: readonly string[]): Record<string, number> {
  const sum = ids.reduce((acc, id) => acc + Math.max(0, raw[id] ?? 0), 0);
  if (sum <= 0) {
    const even = 1 / Math.max(1, ids.length);
    return Object.fromEntries(ids.map((id) => [id, even]));
  }
  return Object.fromEntries(ids.map((id) => [id, Math.max(0, raw[id] ?? 0) / sum]));
}

/**
 * Interactive weighted comparison matrix with live client-side sliders auto-normalized to 1.0,
 * hard-requirement disqualification gates, expandable rationales, and live verdict pane.
 */
export function WeightedMatrix({
  criteria,
  candidates,
  hardRequirements = [],
  maxScore = 10,
  className = "",
}: WeightedMatrixProps) {
  const criteriaIds = useMemo(() => criteria.map((c) => c.id), [criteria]);
  const initialWeights = useMemo(
    () => normalizeWeights(Object.fromEntries(criteria.map((c) => [c.id, c.weight])), criteriaIds),
    [criteria, criteriaIds],
  );

  const [weights, setWeights] = useState<Record<string, number>>(initialWeights);
  const [selectedCell, setSelectedCell] = useState<{ candidateId: string; criterionId: string } | null>(null);

  const updateWeight = (changedId: string, nextPct: number) => {
    const target = Math.max(0, Math.min(1, nextPct / 100));
    const others = criteriaIds.filter((id) => id !== changedId);
    if (others.length === 0) {
      setWeights({ [changedId]: 1 });
      return;
    }
    const remaining = Math.max(0, 1 - target);
    const otherSum = others.reduce((acc, id) => acc + (weights[id] ?? 0), 0);
    const next: Record<string, number> = { [changedId]: target };
    for (const id of others) {
      next[id] = otherSum > 0 ? ((weights[id] ?? 0) / otherSum) * remaining : remaining / others.length;
    }
    setWeights(normalizeWeights(next, criteriaIds));
  };

  const ranked = useMemo(() => {
    return candidates
      .map((cand) => {
        const failedReqs = hardRequirements.filter((req) => cand.hardRequirements?.[req.id] === false);
        const total = criteria.reduce((acc, crit) => {
          const score = cand.scores[crit.id]?.score ?? 0;
          return acc + score * (weights[crit.id] ?? 0);
        }, 0);
        return { candidate: cand, total, disqualified: failedReqs.length > 0, failedReqs };
      })
      .sort((a, b) => {
        if (a.disqualified !== b.disqualified) return a.disqualified ? 1 : -1;
        return b.total - a.total;
      });
  }, [candidates, criteria, hardRequirements, weights]);

  const winner = ranked.find((r) => !r.disqualified);
  const runnerUp = ranked.filter((r) => !r.disqualified)[1];
  const activeRationale = selectedCell
    ? candidates.find((c) => c.id === selectedCell.candidateId)?.scores[selectedCell.criterionId]
    : undefined;
  const activeCand = selectedCell ? candidates.find((c) => c.id === selectedCell.candidateId) : undefined;
  const activeCrit = selectedCell ? criteria.find((c) => c.id === selectedCell.criterionId) : undefined;

  return (
    <div data-pk-weighted-matrix="" className={`space-y-5 ${className}`}>
      {/* Live Verdict */}
      <div
        data-matrix-verdict=""
        className="rounded-xl border border-blue-200 bg-blue-50/70 p-4 text-sm text-slate-800"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-xs font-semibold uppercase tracking-wide text-blue-900">Итоговый вердикт (пересчитывается live)</div>
          <button
            type="button"
            data-matrix-reset=""
            onClick={() => setWeights(initialWeights)}
            className="cursor-pointer rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-800 hover:bg-slate-50"
          >
            Сбросить веса
          </button>
        </div>
        {winner ? (
          <p className="mt-2 mb-0 text-base text-slate-950">
            Лидирует <strong>{winner.candidate.name}</strong> ({winner.total.toFixed(2)} / {maxScore})
            {runnerUp ? `, опережая ${runnerUp.candidate.name} (${runnerUp.total.toFixed(2)}) на ${(winner.total - runnerUp.total).toFixed(2)} б.` : "."}
          </p>
        ) : (
          <p className="mt-2 mb-0 text-base font-semibold text-red-900">
            Ни один кандидат не проходит все обязательные требования.
          </p>
        )}
      </div>

      {/* Weight sliders (normalized to 100%) */}
      <div className="rounded-xl border border-slate-200 bg-white p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="text-sm font-semibold text-slate-900">Веса критериев (автонормализация к 100%)</div>
          <span data-matrix-weight-sum="" className="text-xs font-semibold text-slate-600">
            Сумма: {Math.round(criteriaIds.reduce((s, id) => s + (weights[id] ?? 0) * 100, 0))}%
          </span>
        </div>
        <div className="pk-grid-2">
          {criteria.map((crit) => {
            const pct = Math.round((weights[crit.id] ?? 0) * 100);
            return (
              <label key={crit.id} className="flex flex-col gap-1.5 rounded-lg border border-slate-100 bg-slate-50 p-3">
                <div className="flex items-center justify-between gap-2 text-xs font-semibold text-slate-800">
                  <span>{crit.label}</span>
                  <span data-weight-value={crit.id} className="tabular-nums text-blue-900">
                    {pct}%
                  </span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={100}
                  step={1}
                  aria-label={`Вес критерия ${crit.label}`}
                  data-weight-slider={crit.id}
                  value={pct}
                  onChange={(e) => updateWeight(crit.id, Number(e.target.value))}
                  className="w-full accent-blue-700"
                />
                {crit.description && <span className="text-xs text-slate-600">{crit.description}</span>}
              </label>
            );
          })}
        </div>
      </div>

      {/* Comparison table */}
      <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
        <table className="w-full border-collapse text-left text-sm">
          <thead>
            <tr className="border-b border-slate-200 bg-slate-50">
              <th scope="col" className="px-4 py-3 text-xs font-semibold uppercase tracking-wide text-slate-700">
                Кандидат
              </th>
              {criteria.map((crit) => (
                <th key={crit.id} scope="col" className="px-3 py-3 text-center text-xs font-semibold text-slate-700">
                  <div>{crit.label}</div>
                  <div className="mt-0.5 font-mono text-xs text-blue-800">{Math.round((weights[crit.id] ?? 0) * 100)}%</div>
                </th>
              ))}
              {hardRequirements.map((req) => (
                <th key={req.id} scope="col" className="px-3 py-3 text-center text-xs font-semibold text-slate-700">
                  {req.label}
                </th>
              ))}
              <th scope="col" className="px-4 py-3 text-right text-xs font-semibold uppercase tracking-wide text-slate-700">
                Итого
              </th>
            </tr>
          </thead>
          <tbody>
            {ranked.map(({ candidate, total, disqualified, failedReqs }, rankIdx) => (
              <tr
                key={candidate.id}
                data-matrix-row={candidate.id}
                className={`border-b border-slate-100 last:border-b-0 ${disqualified ? "bg-red-50/40" : rankIdx === 0 ? "bg-blue-50/40" : ""}`}
              >
                <td className="px-4 py-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold text-slate-950">{candidate.name}</span>
                    {disqualified ? (
                      <StatusPill status="failed" label="Исключён" />
                    ) : rankIdx === 0 ? (
                      <StatusPill status="passed" label="Лидер" />
                    ) : null}
                  </div>
                  {candidate.summary && <div className="mt-0.5 text-xs text-slate-600">{candidate.summary}</div>}
                  {failedReqs.length > 0 && (
                    <div className="mt-1 text-xs font-medium text-red-800">
                      Не выполнено: {failedReqs.map((r) => r.label).join(", ")}
                    </div>
                  )}
                </td>
                {criteria.map((crit) => {
                  const cell = candidate.scores[crit.id];
                  const isSel = selectedCell?.candidateId === candidate.id && selectedCell?.criterionId === crit.id;
                  return (
                    <td key={crit.id} className="px-3 py-3 text-center">
                      <button
                        type="button"
                        data-score-cell={`${candidate.id}:${crit.id}`}
                        onClick={() => setSelectedCell(isSel ? null : { candidateId: candidate.id, criterionId: crit.id })}
                        title={cell?.rationale}
                        className={`cursor-pointer rounded-lg border px-2.5 py-1 text-sm font-semibold tabular-nums ${
                          isSel
                            ? "border-blue-700 bg-blue-700 text-white"
                            : "border-slate-200 bg-slate-50 text-slate-900 hover:border-blue-400 hover:bg-blue-50"
                        }`}
                      >
                        {cell ? `${cell.score}/${maxScore}` : "—"}
                      </button>
                    </td>
                  );
                })}
                {hardRequirements.map((req) => {
                  const ok = candidate.hardRequirements?.[req.id] !== false;
                  return (
                    <td key={req.id} className="px-3 py-3 text-center">
                      <StatusPill status={ok ? "passed" : "failed"} label={ok ? "Да" : "Нет"} />
                    </td>
                  );
                })}
                <td className="min-w-[130px] px-4 py-3 text-right">
                  <div data-matrix-total={candidate.id} className="mb-1 text-base font-bold tabular-nums text-slate-950">
                    {total.toFixed(2)}
                  </div>
                  <ProgressBar
                    value={total}
                    max={maxScore}
                    showValue={false}
                    tone={disqualified ? "danger" : rankIdx === 0 ? "success" : "accent"}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {activeRationale && activeCand && activeCrit && (
        <div data-matrix-rationale="" className="rounded-xl border border-slate-200 bg-white p-4 text-sm text-slate-800">
          <div className="font-semibold text-slate-950">
            {activeCand.name} — {activeCrit.label}: {activeRationale.score} / {maxScore}
          </div>
          <p className="mt-1 mb-0 text-slate-700">{activeRationale.rationale}</p>
        </div>
      )}
    </div>
  );
}

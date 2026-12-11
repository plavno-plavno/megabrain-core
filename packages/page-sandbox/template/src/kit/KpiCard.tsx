import { StatusPill, type StatusKind } from "./StatusPill";

export interface KpiCardProps {
  readonly label: string;
  readonly value: string | number;
  readonly delta?: string;
  readonly trend?: "up" | "down" | "flat";
  readonly status?: { readonly kind: StatusKind; readonly label: string };
  readonly hint?: string;
  readonly className?: string;
}

const TREND_STYLE: Record<NonNullable<KpiCardProps["trend"]>, { color: string; arrow: string }> = {
  up: { color: "#15803d", arrow: "↑" },
  down: { color: "#b91c1c", arrow: "↓" },
  flat: { color: "#475569", arrow: "→" },
};

/** Key performance indicator tile with accessible contrast and optional trend/status indicator. */
export function KpiCard({ label, value, delta, trend, status, hint, className = "" }: KpiCardProps) {
  const t = trend ? TREND_STYLE[trend] : undefined;
  return (
    <div className={`rounded-xl border border-slate-200 bg-white p-4 shadow-xs ${className}`}>
      <div className="flex items-start justify-between gap-2">
        <div className="text-xs font-semibold uppercase tracking-wide text-slate-600">{label}</div>
        {status && <StatusPill status={status.kind} label={status.label} />}
      </div>
      <div className="mt-2 text-2xl font-bold tracking-tight text-slate-950 sm:text-3xl">{value}</div>
      {(delta || hint) && (
        <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs">
          {delta && (
            <span className="font-semibold" style={{ color: t?.color ?? "#334155" }}>
              {t ? `${t.arrow} ` : ""}
              {delta}
            </span>
          )}
          {hint && <span className="text-slate-600">{hint}</span>}
        </div>
      )}
    </div>
  );
}

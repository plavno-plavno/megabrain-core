import type { ReactNode } from "react";

export type StatusKind =
  | "ok"
  | "on_track"
  | "passed"
  | "done"
  | "warning"
  | "at_risk"
  | "in_progress"
  | "danger"
  | "blocked"
  | "failed"
  | "neutral"
  | "planned"
  | "cancelled";

export interface StatusPillProps {
  readonly status: StatusKind;
  readonly label: string;
  readonly icon?: ReactNode;
  readonly className?: string;
}

const STYLE: Record<StatusKind, { bg: string; fg: string; border: string; glyph: string }> = {
  ok: { bg: "#dcfce7", fg: "#14532d", border: "#86efac", glyph: "✓" },
  on_track: { bg: "#dcfce7", fg: "#14532d", border: "#86efac", glyph: "●" },
  passed: { bg: "#dcfce7", fg: "#14532d", border: "#86efac", glyph: "✓" },
  done: { bg: "#dcfce7", fg: "#14532d", border: "#86efac", glyph: "✓" },
  warning: { bg: "#fef9c3", fg: "#713f12", border: "#fde047", glyph: "▲" },
  at_risk: { bg: "#fef9c3", fg: "#713f12", border: "#fde047", glyph: "▲" },
  in_progress: { bg: "#dbeafe", fg: "#1e3a8a", border: "#93c5fd", glyph: "◆" },
  danger: { bg: "#fee2e2", fg: "#7f1d1d", border: "#fca5a5", glyph: "✕" },
  blocked: { bg: "#fee2e2", fg: "#7f1d1d", border: "#fca5a5", glyph: "■" },
  failed: { bg: "#fee2e2", fg: "#7f1d1d", border: "#fca5a5", glyph: "✕" },
  neutral: { bg: "#f1f5f9", fg: "#1e293b", border: "#cbd5e1", glyph: "○" },
  planned: { bg: "#f1f5f9", fg: "#1e293b", border: "#cbd5e1", glyph: "○" },
  cancelled: { bg: "#e2e8f0", fg: "#334155", border: "#94a3b8", glyph: "–" },
};

/** Status badge that always pairs color with a geometric symbol and visible text (`status-not-color-only`). */
export function StatusPill({ status, label, icon, className = "" }: StatusPillProps) {
  const s = STYLE[status] ?? STYLE.neutral;
  return (
    <span
      data-status={status}
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-semibold leading-5 ${className}`}
      style={{ backgroundColor: s.bg, color: s.fg, borderColor: s.border }}
    >
      <span aria-hidden="true" className="text-xs leading-none">
        {icon ?? s.glyph}
      </span>
      <span>{label}</span>
    </span>
  );
}

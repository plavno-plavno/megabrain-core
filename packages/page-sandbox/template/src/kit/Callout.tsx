import type { ReactNode } from "react";

export type CalloutVariant = "info" | "success" | "warning" | "danger";

export interface CalloutProps {
  readonly variant?: CalloutVariant;
  readonly title?: string;
  readonly children: ReactNode;
  readonly className?: string;
}

const STYLES: Record<CalloutVariant, { bg: string; border: string; titleColor: string; symbol: string }> = {
  info: { bg: "#eff6ff", border: "#1d4ed8", titleColor: "#1e3a8a", symbol: "ℹ" },
  success: { bg: "#f0fdf4", border: "#15803d", titleColor: "#14532d", symbol: "✓" },
  warning: { bg: "#fefce8", border: "#a16207", titleColor: "#713f12", symbol: "▲" },
  danger: { bg: "#fef2f2", border: "#b91c1c", titleColor: "#7f1d1d", symbol: "!" },
};

/** Highlighted callout panel for TL;DR verdicts, risks, and open questions. */
export function Callout({ variant = "info", title, children, className = "" }: CalloutProps) {
  const s = STYLES[variant];
  return (
    <aside
      role="note"
      data-callout={variant}
      className={`rounded-xl border border-slate-200 border-l-4 p-4 text-sm text-slate-800 ${className}`}
      style={{ backgroundColor: s.bg, borderLeftColor: s.border }}
    >
      {title && (
        <div className="mb-1.5 flex items-center gap-2 font-semibold" style={{ color: s.titleColor }}>
          <span aria-hidden="true">{s.symbol}</span>
          <span>{title}</span>
        </div>
      )}
      <div className="leading-relaxed">{children}</div>
    </aside>
  );
}

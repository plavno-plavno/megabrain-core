export interface ProgressBarProps {
  readonly value: number;
  readonly max?: number;
  readonly label?: string;
  readonly showValue?: boolean;
  readonly tone?: "accent" | "success" | "warning" | "danger";
  readonly inverted?: boolean;
  readonly className?: string;
}

const TONE_COLOR: Record<NonNullable<ProgressBarProps["tone"]>, string> = {
  accent: "#1d4ed8",
  success: "#15803d",
  warning: "#a16207",
  danger: "#b91c1c",
};

const INVERTED_TONE_COLOR: Record<NonNullable<ProgressBarProps["tone"]>, string> = {
  accent: "#60a5fa",
  success: "#4ade80",
  warning: "#facc15",
  danger: "#f87171",
};

/** Block-level accessible progress indicator (`progress-block`). */
export function ProgressBar({
  value,
  max = 100,
  label,
  showValue = true,
  tone = "accent",
  inverted = false,
  className = "",
}: ProgressBarProps) {
  const safeMax = max > 0 ? max : 100;
  const clamped = Math.max(0, Math.min(safeMax, value));
  const pct = Math.round((clamped / safeMax) * 100);
  const fill = inverted ? INVERTED_TONE_COLOR[tone] : TONE_COLOR[tone];
  return (
    <div data-pk-progress="" className={`block w-full ${className}`}>
      {(label || showValue) && (
        <div
          className={`mb-1 flex items-center justify-between gap-2 text-xs font-medium ${
            inverted ? "text-slate-200" : "text-slate-700"
          }`}
        >
          <span>{label ?? ""}</span>
          {showValue && <span>{pct}%</span>}
        </div>
      )}
      <div
        role="progressbar"
        aria-label={label ?? "Прогресс"}
        aria-valuenow={clamped}
        aria-valuemin={0}
        aria-valuemax={safeMax}
        className={`block h-2.5 w-full overflow-hidden rounded-full ${inverted ? "bg-slate-800" : "bg-slate-200"}`}
      >
        <div
          className="block h-full rounded-full transition-[width] duration-200"
          style={{ width: `${pct}%`, backgroundColor: fill }}
        />
      </div>
    </div>
  );
}

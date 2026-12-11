export interface LegendItem {
  readonly label: string;
  readonly color: string;
  readonly kind?: "swatch" | "solid-line" | "dashed-line" | "dotted-line" | "circle";
}

export interface LegendProps {
  readonly items: readonly LegendItem[];
  readonly title?: string;
  readonly className?: string;
}

/** Accessible legend explaining diagram edges, node shapes, or chart series. */
export function Legend({ items, title, className = "" }: LegendProps) {
  return (
    <div
      role="list"
      aria-label={title ?? "Легенда"}
      className={`flex flex-wrap items-center gap-x-5 gap-y-2 rounded-lg border border-slate-200 bg-white px-4 py-2.5 text-xs text-slate-700 ${className}`}
    >
      {title && <span className="font-semibold text-slate-900">{title}:</span>}
      {items.map((item) => (
        <div key={item.label} role="listitem" className="inline-flex items-center gap-2">
          {item.kind === "solid-line" || item.kind === "dashed-line" || item.kind === "dotted-line" ? (
            <span
              aria-hidden="true"
              className="inline-block w-6 border-t-2"
              style={{
                borderTopColor: item.color,
                borderTopStyle: item.kind === "dashed-line" ? "dashed" : item.kind === "dotted-line" ? "dotted" : "solid",
              }}
            />
          ) : (
            <span
              aria-hidden="true"
              className={`inline-block h-3 w-3 shrink-0 border border-slate-900/20 ${item.kind === "circle" ? "rounded-full" : "rounded-sm"}`}
              style={{ backgroundColor: item.color }}
            />
          )}
          <span>{item.label}</span>
        </div>
      ))}
    </div>
  );
}

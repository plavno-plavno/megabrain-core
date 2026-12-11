import { useState } from "react";
import { StatusPill, type StatusKind } from "./StatusPill";

export interface TimelineLane {
  readonly id: string;
  readonly label: string;
  readonly owner?: string;
}

export interface TimelineItem {
  readonly id: string;
  readonly laneId: string;
  readonly title: string;
  /** 0-based start column index (inclusive). */
  readonly start: number;
  /** Span in columns (>= 1). */
  readonly span: number;
  readonly status: StatusKind;
  readonly statusLabel: string;
  readonly periodLabel: string;
  readonly detail?: string;
  readonly dependsOn?: readonly string[];
}

export interface TimelineMilestone {
  readonly column: number;
  readonly label: string;
  readonly dateLabel: string;
}

export interface TimelineProps {
  readonly columns: readonly string[];
  readonly lanes: readonly TimelineLane[];
  readonly items: readonly TimelineItem[];
  readonly milestones?: readonly TimelineMilestone[];
  /** 0-based column index for the "Сегодня" / "Today" vertical line. */
  readonly todayColumn?: number;
  readonly todayLabel?: string;
  readonly className?: string;
}

const BAR_BG: Record<StatusKind, { bg: string; border: string; text: string }> = {
  ok: { bg: "#dcfce7", border: "#15803d", text: "#14532d" },
  on_track: { bg: "#dcfce7", border: "#15803d", text: "#14532d" },
  passed: { bg: "#dcfce7", border: "#15803d", text: "#14532d" },
  done: { bg: "#dcfce7", border: "#15803d", text: "#14532d" },
  warning: { bg: "#fef9c3", border: "#a16207", text: "#713f12" },
  at_risk: { bg: "#fef9c3", border: "#a16207", text: "#713f12" },
  in_progress: { bg: "#dbeafe", border: "#1d4ed8", text: "#1e3a8a" },
  danger: { bg: "#fee2e2", border: "#b91c1c", text: "#7f1d1d" },
  blocked: { bg: "#fee2e2", border: "#b91c1c", text: "#7f1d1d" },
  failed: { bg: "#fee2e2", border: "#b91c1c", text: "#7f1d1d" },
  neutral: { bg: "#f1f5f9", border: "#475569", text: "#1e293b" },
  planned: { bg: "#f1f5f9", border: "#475569", text: "#1e293b" },
  cancelled: { bg: "#e2e8f0", border: "#64748b", text: "#334155" },
};

/**
 * Multi-lane horizontal timeline with "Today" marker and milestones on desktop (>= 700px)
 * that collapses into stacked vertical cards on mobile (< 700px).
 */
export function Timeline({
  columns,
  lanes,
  items,
  milestones = [],
  todayColumn,
  todayLabel = "Сегодня",
  className = "",
}: TimelineProps) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = items.find((i) => i.id === selectedId);
  const colCount = Math.max(1, columns.length);

  return (
    <div data-pk-timeline="" className={`space-y-4 ${className}`}>
      {/* Desktop horizontal tracks */}
      <div className="pk-timeline-desktop rounded-xl border border-slate-200 bg-white p-4">
        <div
          className="grid items-center border-b border-slate-200 pb-2 text-xs font-semibold text-slate-700"
          style={{ gridTemplateColumns: `180px repeat(${colCount}, minmax(0, 1fr))` }}
        >
          <div className="pr-3">Направление</div>
          {columns.map((col, idx) => (
            <div key={col} className="relative px-2 text-center">
              <span>{col}</span>
              {todayColumn === idx && (
                <span className="ml-1.5 inline-block rounded bg-blue-700 px-1.5 py-0.5 text-xs font-semibold text-white">
                  {todayLabel}
                </span>
              )}
            </div>
          ))}
        </div>

        <div className="divide-y divide-slate-100">
          {lanes.map((lane) => {
            const laneItems = items.filter((i) => i.laneId === lane.id);
            return (
              <div
                key={lane.id}
                className="relative grid items-start py-3"
                style={{ gridTemplateColumns: `180px repeat(${colCount}, minmax(0, 1fr))` }}
              >
                <div className="pr-3">
                  <div className="text-sm font-semibold text-slate-900">{lane.label}</div>
                  {lane.owner && <div className="text-xs text-slate-600">{lane.owner}</div>}
                </div>
                <div className="relative col-span-full col-start-2 space-y-2">
                  {todayColumn !== undefined && todayColumn >= 0 && todayColumn < colCount && (
                    <div
                      aria-hidden="true"
                      className="pointer-events-none absolute top-0 bottom-0 z-10 w-0.5 bg-blue-700/70"
                      style={{ left: `${((todayColumn + 0.5) / colCount) * 100}%` }}
                    />
                  )}
                  {laneItems.map((item) => {
                    const leftPct = (Math.max(0, item.start) / colCount) * 100;
                    const widthPct = (Math.min(colCount - item.start, Math.max(1, item.span)) / colCount) * 100;
                    const c = BAR_BG[item.status] ?? BAR_BG.neutral;
                    const isSel = selectedId === item.id;
                    return (
                      <div key={item.id} className="relative min-h-[38px] w-full">
                        <button
                          type="button"
                          onClick={() => setSelectedId(isSel ? null : item.id)}
                          aria-pressed={isSel}
                          className="absolute top-0 flex cursor-pointer items-center justify-between gap-2 rounded-lg border-l-4 px-3 py-1.5 text-left text-xs font-semibold shadow-2xs"
                          style={{
                            left: `${leftPct}%`,
                            width: `${widthPct}%`,
                            backgroundColor: c.bg,
                            borderColor: c.border,
                            color: c.text,
                          }}
                        >
                          <span className="truncate">{item.title}</span>
                          <span className="shrink-0 text-xs opacity-85">{item.statusLabel}</span>
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>

        {milestones.length > 0 && (
          <div className="mt-3 flex flex-wrap items-center gap-3 border-t border-slate-200 pt-3 text-xs text-slate-700">
            <span className="font-semibold text-slate-900">Вехи:</span>
            {milestones.map((m) => (
              <span key={`${m.column}-${m.label}`} className="inline-flex items-center gap-1.5 rounded-full bg-slate-100 px-2.5 py-0.5 font-medium text-slate-800">
                <span aria-hidden="true">◆</span>
                <span>
                  {m.dateLabel}: {m.label}
                </span>
              </span>
            ))}
          </div>
        )}
      </div>

      {/* Mobile vertical collapse (< 700px) */}
      <div className="pk-timeline-mobile">
        {lanes.map((lane) => {
          const laneItems = items.filter((i) => i.laneId === lane.id);
          return (
            <div key={lane.id} className="rounded-xl border border-slate-200 bg-white p-4">
              <div className="mb-3 flex items-baseline justify-between gap-2">
                <h3 className="m-0 text-base font-semibold text-slate-900">{lane.label}</h3>
                {lane.owner && <span className="text-xs text-slate-600">{lane.owner}</span>}
              </div>
              <div className="space-y-2.5">
                {laneItems.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setSelectedId(selectedId === item.id ? null : item.id)}
                    className="block w-full cursor-pointer rounded-lg border border-slate-200 bg-slate-50 p-3 text-left"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-sm font-semibold text-slate-900">{item.title}</span>
                      <StatusPill status={item.status} label={item.statusLabel} />
                    </div>
                    <div className="mt-1 text-xs text-slate-600">{item.periodLabel}</div>
                    {item.detail && <p className="mt-1.5 mb-0 text-xs text-slate-700">{item.detail}</p>}
                  </button>
                ))}
              </div>
            </div>
          );
        })}
      </div>

      {selected && (
        <div data-pk-timeline-detail="" className="rounded-xl border border-blue-200 bg-blue-50/60 p-4 text-sm text-slate-800">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="font-semibold text-slate-950">{selected.title}</div>
            <StatusPill status={selected.status} label={selected.statusLabel} />
          </div>
          <div className="mt-1 text-xs text-slate-600">Период: {selected.periodLabel}</div>
          {selected.detail && <p className="mt-2 mb-0 text-sm text-slate-800">{selected.detail}</p>}
          {selected.dependsOn && selected.dependsOn.length > 0 && (
            <div className="mt-2 text-xs text-slate-700">
              Зависит от:{" "}
              {selected.dependsOn
                .map((depId) => items.find((x) => x.id === depId)?.title ?? depId)
                .join(", ")}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

import type { ReactNode } from "react";
import { StickyTOC, type TocItem } from "./StickyTOC";

export interface ReportProps {
  readonly title: string;
  readonly subtitle?: string;
  readonly badge?: ReactNode;
  readonly meta?: readonly { readonly label: string; readonly value: string }[];
  readonly toc?: readonly TocItem[];
  readonly tocVariant?: "sidebar" | "bar";
  readonly children: ReactNode;
  readonly className?: string;
}

/** Primary document frame for reports, specs, architecture diagrams, timelines, and comparison pages. */
export function Report({ title, subtitle, badge, meta, toc, tocVariant = "sidebar", children, className = "" }: ReportProps) {
  const hasSidebarToc = Boolean(toc && toc.length > 0 && tocVariant === "sidebar");
  const hasBarToc = Boolean(toc && toc.length > 0 && tocVariant === "bar");

  return (
    <div className={`min-h-screen bg-[var(--pk-bg)] text-[var(--pk-ink)] ${className}`}>
      {hasBarToc && toc && <StickyTOC items={toc} variant="bar" />}
      <div className={`mx-auto px-4 py-6 sm:px-6 sm:py-10 ${hasSidebarToc ? "max-w-6xl" : "max-w-5xl"}`}>
        <header className="mb-6 rounded-2xl border border-slate-200 bg-white p-6 shadow-xs sm:p-8">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <h1 className="m-0 text-2xl font-bold tracking-tight text-slate-950 sm:text-3xl">{title}</h1>
              {subtitle && <p className="mt-2 mb-0 text-base text-slate-600">{subtitle}</p>}
            </div>
            {badge}
          </div>
          {meta && meta.length > 0 && (
            <dl className="mt-4 mb-0 flex flex-wrap gap-x-6 gap-y-2 border-t border-slate-100 pt-4 text-xs">
              {meta.map((m) => (
                <div key={m.label} className="flex items-center gap-1.5">
                  <dt className="font-medium text-slate-600">{m.label}:</dt>
                  <dd className="m-0 font-semibold text-slate-900">{m.value}</dd>
                </div>
              ))}
            </dl>
          )}
        </header>

        {hasSidebarToc && toc ? (
          <div className="pk-layout-with-toc">
            <StickyTOC items={toc} variant="sidebar" />
            <main className="min-w-0 space-y-6">{children}</main>
          </div>
        ) : (
          <main className="min-w-0 space-y-6">{children}</main>
        )}
      </div>
    </div>
  );
}

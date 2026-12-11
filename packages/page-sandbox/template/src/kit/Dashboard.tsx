import type { ReactNode } from "react";

export interface DashboardProps {
  readonly title: string;
  readonly subtitle?: string;
  readonly datasetDisclosure?: string;
  readonly badge?: ReactNode;
  readonly children: ReactNode;
  readonly className?: string;
}

/** Responsive analytical dashboard frame collapsing cleanly below 700px. */
export function Dashboard({ title, subtitle, datasetDisclosure, badge, children, className = "" }: DashboardProps) {
  return (
    <div className={`min-h-screen bg-[var(--pk-bg)] text-[var(--pk-ink)] ${className}`}>
      <div className="mx-auto max-w-7xl px-4 py-6 sm:px-6 sm:py-8">
        <header className="mb-6 rounded-2xl border border-slate-200 bg-white p-5 shadow-xs sm:p-6">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <h1 className="m-0 text-2xl font-bold tracking-tight text-slate-950 sm:text-3xl">{title}</h1>
              {subtitle && <p className="mt-1.5 mb-0 text-sm text-slate-600 sm:text-base">{subtitle}</p>}
            </div>
            {badge}
          </div>
          {datasetDisclosure && (
            <p className="mt-3 mb-0 border-t border-slate-100 pt-3 text-xs text-slate-600">{datasetDisclosure}</p>
          )}
        </header>
        <main className="space-y-6">{children}</main>
      </div>
    </div>
  );
}

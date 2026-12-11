import type { ReactNode } from "react";

export interface SectionProps {
  readonly id: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly badge?: ReactNode;
  readonly children: ReactNode;
  readonly className?: string;
}

/** Anchored document section with automatic `scroll-margin-top` for sticky headers (`anchor-scroll-margin`). */
export function Section({ id, title, subtitle, badge, children, className = "" }: SectionProps) {
  return (
    <section
      id={id}
      data-pk-section=""
      className={`rounded-xl border border-slate-200 bg-white p-5 sm:p-6 ${className}`}
    >
      <div className="mb-4 flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="m-0 text-xl font-semibold tracking-tight text-slate-900">{title}</h2>
          {subtitle && <p className="mt-1 mb-0 text-sm text-slate-600">{subtitle}</p>}
        </div>
        {badge}
      </div>
      <div className="space-y-4">{children}</div>
    </section>
  );
}

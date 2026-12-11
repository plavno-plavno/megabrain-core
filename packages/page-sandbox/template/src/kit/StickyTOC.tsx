export interface TocItem {
  readonly id: string;
  readonly label: string;
}

export interface StickyTOCProps {
  readonly items: readonly TocItem[];
  readonly title?: string;
  readonly variant?: "sidebar" | "bar";
  readonly className?: string;
}

/** Sticky table of contents linking to `<Section id="...">` targets, collapsing cleanly below 700px. */
export function StickyTOC({ items, title = "Содержание", variant = "sidebar", className = "" }: StickyTOCProps) {
  if (variant === "bar") {
    return (
      <header
        data-pk-sticky-toc=""
        className={`sticky top-0 z-20 mb-6 border-b border-slate-200 bg-white/95 backdrop-blur ${className}`}
      >
        <nav aria-label={title} className="mx-auto flex max-w-6xl flex-wrap items-center gap-2 px-4 py-3 sm:px-6">
          <span className="mr-2 text-xs font-semibold uppercase tracking-wide text-slate-600">{title}</span>
          {items.map((item) => (
            <a
              key={item.id}
              href={`#${item.id}`}
              className="rounded-md px-2.5 py-1 text-sm font-medium text-slate-700 no-underline transition-colors hover:bg-slate-100 hover:text-slate-950"
            >
              {item.label}
            </a>
          ))}
        </nav>
      </header>
    );
  }

  return (
    <aside
      data-pk-sticky-toc=""
      className={`rounded-xl border border-slate-200 bg-white p-4 sm:sticky sm:top-6 ${className}`}
    >
      <div className="mb-2.5 text-xs font-semibold uppercase tracking-wider text-slate-600">{title}</div>
      <nav aria-label={title}>
        <ul className="m-0 list-none space-y-1 p-0">
          {items.map((item) => (
            <li key={item.id}>
              <a
                href={`#${item.id}`}
                className="block rounded-md px-2.5 py-1.5 text-sm font-medium text-slate-700 no-underline transition-colors hover:bg-blue-50 hover:text-blue-900"
              >
                {item.label}
              </a>
            </li>
          ))}
        </ul>
      </nav>
    </aside>
  );
}

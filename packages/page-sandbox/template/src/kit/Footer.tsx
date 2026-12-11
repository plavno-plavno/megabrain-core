export interface FooterSource {
  readonly label: string;
  readonly detail?: string;
}

export interface FooterProps {
  readonly updatedAt: string;
  readonly label?: string;
  readonly sources?: readonly (string | FooterSource)[];
  readonly note?: string;
  readonly className?: string;
}

/** Document footer with machine-readable `<time datetime>` (`footer-updated`) and optional source citations. */
export function Footer({ updatedAt, label = "Обновлено", sources, note, className = "" }: FooterProps) {
  const iso = /^\d{4}-\d{2}-\d{2}/.test(updatedAt) ? updatedAt : new Date().toISOString().slice(0, 10);
  return (
    <footer className={`mt-10 border-t border-slate-200 pt-5 text-xs text-slate-600 ${className}`}>
      {sources && sources.length > 0 && (
        <div className="mb-3">
          <div className="mb-1.5 font-semibold text-slate-800">Источники</div>
          <ul className="m-0 list-disc space-y-1 pl-5">
            {sources.map((src, idx) => {
              const item = typeof src === "string" ? { label: src } : src;
              return (
                <li key={`${item.label}-${idx}`} className="break-words">
                  <span className="font-medium text-slate-800">{item.label}</span>
                  {item.detail ? <span className="text-slate-600"> — {item.detail}</span> : null}
                </li>
              );
            })}
          </ul>
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span>
          {label}: <time dateTime={iso}>{updatedAt}</time>
        </span>
        {note ? <span>{note}</span> : null}
      </div>
    </footer>
  );
}

import { useMemo, useState, type ReactNode } from "react";

export interface FilterOption {
  readonly label: string;
  readonly value: string;
  readonly count?: number;
}

export interface FilterFacet {
  readonly id: string;
  readonly label: string;
  readonly value: string;
  readonly options: readonly FilterOption[];
  readonly onChange: (value: string) => void;
}

export interface FilterBarProps {
  readonly search?: string;
  readonly searchPlaceholder?: string;
  readonly onSearchChange?: (value: string) => void;
  readonly facets?: readonly FilterFacet[];
  readonly activeCount?: number;
  readonly onReset?: () => void;
  readonly resetLabel?: string;
  readonly className?: string;
}

/** Reactive filter bar with live search, facet selects, active filter badge, and reset button. */
export function FilterBar({
  search,
  searchPlaceholder = "Поиск по данным…",
  onSearchChange,
  facets = [],
  activeCount = 0,
  onReset,
  resetLabel = "Сбросить фильтры",
  className = "",
}: FilterBarProps) {
  return (
    <div
      data-pk-filterbar=""
      className={`flex flex-wrap items-end gap-3 rounded-xl border border-slate-200 bg-white p-4 ${className}`}
    >
      {onSearchChange && (
        <label className="flex min-w-[200px] flex-1 flex-col gap-1 text-xs font-semibold text-slate-700">
          <span>Поиск</span>
          <input
            type="search"
            value={search ?? ""}
            placeholder={searchPlaceholder}
            onChange={(e) => onSearchChange(e.target.value)}
            className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-normal text-slate-900 placeholder:text-slate-500"
          />
        </label>
      )}
      {facets.map((facet) => (
        <label key={facet.id} className="flex min-w-[160px] flex-col gap-1 text-xs font-semibold text-slate-700">
          <span>{facet.label}</span>
          <select
            aria-label={facet.label}
            value={facet.value}
            onChange={(e) => facet.onChange(e.target.value)}
            className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-normal text-slate-900"
          >
            {facet.options.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.count !== undefined ? `${opt.label} (${opt.count})` : opt.label}
              </option>
            ))}
          </select>
        </label>
      ))}
      {onReset && (
        <div className="flex items-center gap-2">
          {activeCount > 0 && (
            <span className="rounded-full bg-blue-100 px-2.5 py-1 text-xs font-semibold text-blue-900">
              Активно: {activeCount}
            </span>
          )}
          <button
            type="button"
            onClick={onReset}
            className="cursor-pointer rounded-lg border border-slate-300 bg-slate-50 px-3 py-2 text-sm font-medium text-slate-800 hover:bg-slate-100"
          >
            {resetLabel}
          </button>
        </div>
      )}
    </div>
  );
}

export interface DataTableColumn<T extends Record<string, unknown>> {
  readonly key: keyof T & string;
  readonly label: string;
  readonly align?: "left" | "right";
  readonly sortable?: boolean;
  readonly render?: (value: unknown, row: T) => ReactNode;
}

export interface DataTableProps<T extends Record<string, unknown>> {
  readonly columns: readonly DataTableColumn<T>[];
  readonly rows: readonly T[];
  /** Total rows in the underlying dataset when `rows` is already sliced or paginated (`data-truncation`). */
  readonly totalRows?: number;
  readonly pageSize?: number;
  readonly locale?: "ru" | "en";
  readonly caption?: string;
  readonly emptyMessage?: string;
  readonly renderDetail?: (row: T) => ReactNode;
  readonly className?: string;
}

/** Sortable, paginated table with explicit truncation notice ("Показано N из M") and row detail view. */
export function DataTable<T extends Record<string, unknown>>({
  columns,
  rows,
  totalRows,
  pageSize = 50,
  locale = "ru",
  caption,
  emptyMessage = "Нет записей по текущим фильтрам.",
  renderDetail,
  className = "",
}: DataTableProps<T>) {
  const [sortKey, setSortKey] = useState<string | null>(null);
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
  const [page, setPage] = useState(0);
  const [selectedIdx, setSelectedIdx] = useState<number | null>(null);

  const sorted = useMemo(() => {
    if (!sortKey) return rows;
    return [...rows].sort((a, b) => {
      const av = a[sortKey];
      const bv = b[sortKey];
      if (typeof av === "number" && typeof bv === "number") return sortDir === "asc" ? av - bv : bv - av;
      const cmp = String(av ?? "").localeCompare(String(bv ?? ""), locale);
      return sortDir === "asc" ? cmp : -cmp;
    });
  }, [rows, sortKey, sortDir, locale]);

  const effectiveTotal = Math.max(totalRows ?? rows.length, rows.length);
  const pageCount = Math.max(1, Math.ceil(sorted.length / pageSize));
  const safePage = Math.min(page, pageCount - 1);
  const visible = sorted.slice(safePage * pageSize, (safePage + 1) * pageSize);
  const isTruncated = visible.length < effectiveTotal;

  const toggleSort = (key: string) => {
    setPage(0);
    if (sortKey === key) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortKey(key);
      setSortDir("asc");
    }
  };

  const countText =
    locale === "en"
      ? `Showing ${visible.length} of ${effectiveTotal} rows`
      : `Показано ${visible.length} из ${effectiveTotal} записей`;

  return (
    <div
      data-pk-datatable=""
      data-total-rows={effectiveTotal}
      data-visible-rows={visible.length}
      className={`rounded-xl border border-slate-200 bg-white ${className}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-4 py-3 text-xs">
        <div className="font-semibold text-slate-800">{caption ?? (locale === "en" ? "Data" : "Таблица данных")}</div>
        <div data-truncation-notice="" className="font-medium text-slate-600">
          {countText}
          {isTruncated && totalRows !== undefined && totalRows > rows.length
            ? locale === "en"
              ? " (subset)"
              : " (срез)"
            : ""}
        </div>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-left text-sm">
          <thead>
            <tr className="border-b border-slate-200 bg-slate-50">
              {columns.map((col) => (
                <th
                  key={col.key}
                  scope="col"
                  className={`px-4 py-2.5 text-xs font-semibold uppercase tracking-wide text-slate-700 ${
                    col.align === "right" ? "text-right" : "text-left"
                  }`}
                >
                  {col.sortable !== false ? (
                    <button
                      type="button"
                      onClick={() => toggleSort(col.key)}
                      className="inline-flex cursor-pointer items-center gap-1 border-0 bg-transparent p-0 text-xs font-semibold uppercase tracking-wide text-slate-700 hover:text-slate-950"
                    >
                      <span>{col.label}</span>
                      <span aria-hidden="true" className="text-xs">
                        {sortKey === col.key ? (sortDir === "asc" ? "▲" : "▼") : "⇅"}
                      </span>
                    </button>
                  ) : (
                    col.label
                  )}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {visible.length === 0 ? (
              <tr>
                <td colSpan={columns.length} className="px-4 py-8 text-center text-sm text-slate-600">
                  {emptyMessage}
                </td>
              </tr>
            ) : (
              visible.map((row, idx) => {
                const absIdx = safePage * pageSize + idx;
                const isSelected = selectedIdx === absIdx;
                return (
                  <tr
                    key={absIdx}
                    onClick={renderDetail ? () => setSelectedIdx(isSelected ? null : absIdx) : undefined}
                    className={`border-b border-slate-100 last:border-b-0 ${
                      renderDetail ? "cursor-pointer hover:bg-blue-50/50" : "hover:bg-slate-50/60"
                    } ${isSelected ? "bg-blue-50/70" : ""}`}
                  >
                    {columns.map((col) => (
                      <td
                        key={col.key}
                        className={`px-4 py-2.5 text-slate-800 ${col.align === "right" ? "text-right tabular-nums" : ""}`}
                      >
                        {col.render ? col.render(row[col.key], row) : String(row[col.key] ?? "—")}
                      </td>
                    ))}
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {renderDetail && selectedIdx !== null && sorted[selectedIdx] && (
        <div data-pk-row-detail="" className="border-t border-slate-200 bg-slate-50 p-4 text-sm text-slate-800">
          {renderDetail(sorted[selectedIdx])}
        </div>
      )}

      {pageCount > 1 && (
        <div className="flex items-center justify-between gap-2 border-t border-slate-200 px-4 py-2.5 text-xs text-slate-700">
          <span>
            {locale === "en" ? `Page ${safePage + 1} of ${pageCount}` : `Страница ${safePage + 1} из ${pageCount}`}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={safePage === 0}
              onClick={() => setPage((p) => Math.max(0, p - 1))}
              className="cursor-pointer rounded-md border border-slate-300 bg-white px-2.5 py-1 font-medium text-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {locale === "en" ? "Prev" : "Назад"}
            </button>
            <button
              type="button"
              disabled={safePage >= pageCount - 1}
              onClick={() => setPage((p) => Math.min(pageCount - 1, p + 1))}
              className="cursor-pointer rounded-md border border-slate-300 bg-white px-2.5 py-1 font-medium text-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {locale === "en" ? "Next" : "Далее"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

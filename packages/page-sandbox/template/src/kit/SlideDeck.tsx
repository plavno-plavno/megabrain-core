import { Children, isValidElement, useCallback, useEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import { ProgressBar } from "./ProgressBar";

export interface SlideProps {
  readonly title: string;
  readonly subtitle?: string;
  readonly variant?: "title" | "content" | "section" | "split" | "closing";
  readonly notes?: string;
  readonly children?: ReactNode;
  readonly className?: string;
}

/** Single 16:9 presentation slide (`<section class="slide">`). */
export function Slide({ title, subtitle, variant = "content", notes, children, className = "" }: SlideProps) {
  const isHero = variant === "title" || variant === "section" || variant === "closing";
  const isDark = variant === "section";
  return (
    <div
      className={`flex h-full w-full flex-col justify-between p-8 sm:p-14 lg:p-16 ${
        isDark ? "bg-slate-900 text-white" : "bg-white text-slate-950"
      } ${className}`}
    >
      <div className={isHero ? "my-auto flex flex-col gap-5" : "flex flex-col gap-3"}>
        <h2
          className={`m-0 font-bold tracking-tight ${
            isHero ? "text-3xl sm:text-5xl lg:text-6xl leading-tight" : "text-2xl sm:text-4xl lg:text-[42px] leading-tight"
          } ${isDark ? "text-white" : "text-slate-950"}`}
        >
          {title}
        </h2>
        {subtitle && (
          <p className={`m-0 text-lg sm:text-2xl lg:text-[28px] leading-snug ${isDark ? "text-slate-200" : "text-slate-600"}`}>
            {subtitle}
          </p>
        )}
      </div>

      {children && (
        <div
          className={`mt-6 flex-1 text-base sm:text-xl lg:text-[26px] leading-relaxed ${
            variant === "split" ? "pk-grid-2 items-start" : "flex flex-col justify-center gap-4"
          }`}
        >
          {children}
        </div>
      )}

      {notes && (
        <aside data-slide-notes="" className="hidden">
          {notes}
        </aside>
      )}
    </div>
  );
}

export interface SlideDeckProps {
  readonly title: string;
  readonly footer?: string;
  readonly children: ReactNode;
  readonly className?: string;
}

/**
 * Interactive 16:9 presentation deck with keyboard navigation (`←`/`→`/`Space`/`f`/`n`/`Esc`),
 * URL hash synchronization, speaker notes panel, progress indicator, and 1-slide/page print layout.
 */
export function SlideDeck({ title, footer, children, className = "" }: SlideDeckProps) {
  const slides = Children.toArray(children).filter((c): c is ReactElement<SlideProps> => isValidElement(c));
  const total = Math.max(1, slides.length);
  const stageRef = useRef<HTMLDivElement | null>(null);

  const readHash = useCallback((): number => {
    if (typeof window === "undefined") return 0;
    const n = Number(window.location.hash.replace(/^#/, ""));
    return Number.isInteger(n) && n >= 1 && n <= total ? n - 1 : 0;
  }, [total]);

  const [index, setIndex] = useState<number>(() => readHash());
  const [showNotes, setShowNotes] = useState(false);

  const go = useCallback(
    (next: number) => {
      const clamped = Math.max(0, Math.min(total - 1, next));
      setIndex(clamped);
      if (typeof window !== "undefined") {
        window.history.replaceState(null, "", `#${clamped + 1}`);
      }
    },
    [total],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (e.key === "ArrowRight" || e.key === " ") {
        e.preventDefault();
        go(index + 1);
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        go(index - 1);
      } else if (e.key === "n" || e.key === "N") {
        e.preventDefault();
        setShowNotes((v) => !v);
      } else if (e.key === "f" || e.key === "F") {
        e.preventDefault();
        if (document.fullscreenElement) {
          void document.exitFullscreen().catch(() => {});
        } else {
          void stageRef.current?.requestFullscreen?.().catch(() => {});
        }
      } else if (e.key === "Escape") {
        setShowNotes(false);
        if (document.fullscreenElement) {
          void document.exitFullscreen().catch(() => {});
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [go, index]);

  const activeNotes = slides[index]?.props.notes;

  return (
    <div
      ref={stageRef}
      data-pk-slidedeck=""
      className={`flex min-h-screen flex-col items-center justify-center bg-slate-950 p-3 sm:p-6 ${className}`}
    >
      <div className="w-full max-w-[1920px]">
        <div className="pk-no-print mb-3 flex flex-wrap items-center justify-between gap-3 text-sm text-slate-200">
          <h1 className="m-0 text-base font-semibold text-white">{title}</h1>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-deck-prev=""
              disabled={index === 0}
              onClick={() => go(index - 1)}
              className="cursor-pointer rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-sm font-medium text-white hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-40"
            >
              ← Назад
            </button>
            <span data-deck-counter="" className="min-w-[64px] text-center font-mono text-sm font-semibold text-slate-100">
              {index + 1} / {total}
            </span>
            <button
              type="button"
              data-deck-next=""
              disabled={index >= total - 1}
              onClick={() => go(index + 1)}
              className="cursor-pointer rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-sm font-medium text-white hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-40"
            >
              Далее →
            </button>
            <button
              type="button"
              data-deck-notes-toggle=""
              aria-pressed={showNotes}
              onClick={() => setShowNotes((v) => !v)}
              className="cursor-pointer rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-sm font-medium text-white hover:bg-slate-700"
            >
              Заметки (N)
            </button>
          </div>
        </div>

        <div className="relative w-full">
          {slides.map((slide, idx) => {
            const active = idx === index;
            return (
              <section
                key={idx}
                className={`slide pk-slide-stage rounded-2xl border border-slate-800 shadow-xl ${active ? "flex" : "hidden"}`}
                data-slide-index={idx + 1}
                data-active={active ? "true" : "false"}
                aria-hidden={!active}
              >
                {slide}
              </section>
            );
          })}
        </div>

        <div className="pk-no-print mt-3 flex flex-col gap-2">
          <ProgressBar value={index + 1} max={total} label={footer ?? title} showValue={false} inverted />
          {showNotes && (
            <aside
              data-deck-notes-panel=""
              className="rounded-xl border border-slate-700 bg-slate-900 p-4 text-sm text-slate-100"
            >
              <div className="mb-1 text-xs font-semibold uppercase tracking-wide text-blue-300">
                Заметки докладчика — слайд {index + 1}
              </div>
              <p className="m-0 leading-relaxed">{activeNotes ?? "Для этого слайда заметок нет."}</p>
            </aside>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * Browser-side deterministic layout, SVG, chart, print, accessibility, and skill checks.
 * Functions exported here (`pageChecks`, `printChecks`, `drawOverlay`, `removeOverlay`) are
 * serialized via `.toString()` into `Runtime.evaluate`, so they MUST be completely self-contained:
 * zero imports or closures over module scope inside their function bodies!
 */
import type { CheckIssue, PageKind } from "./types.js";

export interface PageCheckOptions {
  readonly minFontPx: number;
  readonly maxIssues: number;
  readonly kind?: PageKind;
  readonly viewportName?: string;
  readonly requireFooterUpdated?: boolean;
}

export interface PageCheckEvalResult {
  readonly issues: CheckIssue[];
  readonly interactiveControls: number;
  readonly visibleText: string;
}

export function pageChecks(opts: PageCheckOptions): PageCheckEvalResult {
  const issues: CheckIssue[] = [];
  const vw = document.documentElement.clientWidth;
  const sx = window.scrollX;
  const sy = window.scrollY;
  let nextId = 1;

  const sel = (el: Element): string => {
    const parts: string[] = [];
    let cur: Element | null = el;
    for (let depth = 0; cur && cur !== document.body && depth < 4; depth += 1) {
      if (cur.id) {
        parts.unshift("#" + CSS.escape(cur.id));
        break;
      }
      let p = cur.tagName.toLowerCase();
      const cls = Array.from(cur.classList).slice(0, 2);
      if (cls.length) p += "." + cls.map((c) => CSS.escape(c)).join(".");
      const parent: Element | null = cur.parentElement;
      if (parent) {
        const same = Array.from(parent.children).filter((c) => c.tagName === cur!.tagName);
        if (same.length > 1) p += `:nth-of-type(${same.indexOf(cur) + 1})`;
      }
      parts.unshift(p);
      cur = parent;
    }
    return parts.join(" > ") || el.tagName.toLowerCase();
  };

  const ownText = (el: Element): string => {
    let t = "";
    el.childNodes.forEach((n) => {
      if (n.nodeType === Node.TEXT_NODE) t += n.textContent ?? "";
    });
    return t.replace(/\s+/g, " ").trim();
  };

  const docRect = (r: DOMRect) => ({
    x: Math.round(r.left + sx),
    y: Math.round(r.top + sy),
    w: Math.round(r.width),
    h: Math.round(r.height),
  });

  const push = (i: Omit<CheckIssue, "id">) => {
    if (issues.length < opts.maxIssues) issues.push({ id: nextId++, ...i });
  };

  // Screen-reader text intentionally occupies a clipped pixel. Check computed
  // geometry so an ordinary label (even one named sr-only) still gets tested.
  const visuallyHidden = (cs: CSSStyleDeclaration) =>
    (cs.position === "absolute" || cs.position === "fixed") &&
    parseFloat(cs.width) <= 1 && parseFloat(cs.height) <= 1 &&
    (cs.clip === "rect(0px, 0px, 0px, 0px)" || cs.clipPath === "inset(50%)");

  const isVisible = (el: Element, cs: CSSStyleDeclaration) => {
    if (visuallyHidden(cs)) return false;
    if (cs.display === "none" || cs.visibility === "hidden" || cs.visibility === "collapse" || Number(cs.opacity) <= 0.01) {
      return false;
    }
    for (let p = el.parentElement; p && p !== document.documentElement; p = p.parentElement) {
      const pcs = getComputedStyle(p);
      if (visuallyHidden(pcs)) return false;
      if (pcs.display === "none" || pcs.visibility === "hidden" || pcs.visibility === "collapse" || Number(pcs.opacity) <= 0.01) {
        return false;
      }
    }
    return true;
  };

  const insideHScroller = (el: Element): boolean => {
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      const ox = getComputedStyle(p).overflowX;
      if (ox === "auto" || ox === "scroll") return true;
    }
    return false;
  };

  // 0. Runtime Web Storage interception violation (`no-local-storage`).
  const storageViolations = (window as unknown as { __sandboxStorageViolations?: string[] }).__sandboxStorageViolations;
  if (Array.isArray(storageViolations) && storageViolations.length > 0) {
    push({
      rule: "no-local-storage",
      severity: "error",
      selector: "window",
      rect: { x: 0, y: 0, w: vw, h: 0 },
      detail: `runtime Web Storage access blocked (${storageViolations.slice(0, 3).join(", ")})`,
    });
  }

  // 1. Page horizontal overflow.
  const docW = document.documentElement.scrollWidth;
  if (docW > vw + 1) {
    push({
      rule: "page-horizontal-overflow",
      severity: "error",
      selector: "html",
      rect: { x: 0, y: 0, w: docW, h: 0 },
      detail: `document is ${docW}px wide, viewport is ${vw}px`,
    });
  }

  const root = document.getElementById("root");
  const visibleText = root?.innerText?.trim().slice(0, 4000) ?? "";
  if (!root || (!visibleText && !root.querySelector("svg,canvas,img,video"))) {
    push({ rule: "empty-page", severity: "error", selector: "#root", rect: { x: 0, y: 0, w: vw, h: 0 },
      detail: "No rendered text or graphics in #root. Check startup, data loading and the default export of App." });
  }

  // 2. React error boundary output.
  document.querySelectorAll("[data-sandbox-error]").forEach((el) => {
    push({
      rule: "react-error",
      severity: "error",
      selector: sel(el),
      text: ownText(el).slice(0, 120),
      rect: docRect(el.getBoundingClientRect()),
      detail: "React render threw; see console errors",
    });
  });

  const all = Array.from(document.body.querySelectorAll("*"));
  const offending = new Set<Element>();

  // Count interactive controls (excluding pure document anchors) for behave gate requirement.
  let interactiveControls = 0;
  document
    .querySelectorAll('button, input, select, textarea, [role="tab"], [role="slider"], [role="switch"], [role="button"], [role="checkbox"], [role="combobox"], details > summary')
    .forEach((el) => {
      if (el.closest("[data-sandbox-overlay]")) return;
      const cs = getComputedStyle(el);
      if (!isVisible(el, cs)) return;
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) interactiveControls += 1;
    });

  for (const el of all) {
    if (el.closest("[data-sandbox-overlay]")) continue;
    const cs = getComputedStyle(el);
    if (!isVisible(el, cs)) continue;
    const r = el.getBoundingClientRect();
    const text = ownText(el);
    const inSvg = el.namespaceURI === "http://www.w3.org/2000/svg";

    // 3. Off-viewport horizontally (report outermost offender).
    if (!inSvg && r.width > 0 && r.height > 0 && (r.right > vw + 1 || r.left < -1) && !insideHScroller(el)) {
      offending.add(el);
      if (!(el.parentElement && offending.has(el.parentElement))) {
        push({
          rule: "off-viewport",
          severity: "error",
          selector: sel(el),
          text: text.slice(0, 40) || undefined,
          rect: docRect(r),
          detail: `spans x=${Math.round(r.left)}..${Math.round(r.right)}, viewport 0..${vw}`,
        });
      }
    }

    // 4. Text clipped / truncated / collapsed / too small (HTML elements).
    if (!inSvg && text) {
      const clipsX = cs.overflowX === "hidden" || cs.overflowX === "clip";
      const clipsY = cs.overflowY === "hidden" || cs.overflowY === "clip";
      const overX = el.scrollWidth > el.clientWidth + 1;
      const overY = el.scrollHeight > el.clientHeight + 1;
      if ((clipsX && overX) || (clipsY && overY)) {
        const intentional = cs.textOverflow === "ellipsis" || cs.webkitLineClamp !== "none";
        push({
          rule: intentional ? "text-truncated" : "text-clipped",
          severity: intentional ? "warning" : "error",
          selector: sel(el),
          text: text.slice(0, 40),
          rect: docRect(r),
          detail:
            `content ${el.scrollWidth}x${el.scrollHeight} in box ${el.clientWidth}x${el.clientHeight}` +
            (intentional ? " (ellipsis/line-clamp — check it is intended)" : ""),
        });
      }
      if ((r.width === 0 || r.height === 0) && cs.display !== "contents") {
        push({
          rule: "collapsed-text",
          severity: "warning",
          selector: sel(el),
          text: text.slice(0, 40),
          rect: docRect(r),
          detail: `has text but box is ${Math.round(r.width)}x${Math.round(r.height)}`,
        });
      }
      const fs = parseFloat(cs.fontSize);
      if (fs < opts.minFontPx && !el.closest("svg")) {
        push({
          rule: "text-too-small",
          severity: "warning",
          selector: sel(el),
          text: text.slice(0, 40),
          rect: docRect(r),
          detail: `font-size ${fs}px < ${opts.minFontPx}px`,
        });
      }
    }

    // 5. Broken images.
    if (el instanceof HTMLImageElement && el.complete && el.naturalWidth === 0) {
      push({
        rule: "image-broken",
        severity: "error",
        selector: sel(el),
        rect: docRect(r),
        detail: `image failed to load: ${el.getAttribute("src") ?? ""}`.slice(0, 160),
      });
    }

    // 6. Sibling block overlaps in normal flow.
    if (!inSvg) {
      const kids = Array.from(el.children)
        .filter((k) => {
          if (k.closest("[data-sandbox-overlay]")) return false;
          if (k.namespaceURI === "http://www.w3.org/2000/svg") return false;
          const kcs = getComputedStyle(k);
          return (
            isVisible(k, kcs) &&
            (kcs.position === "static" || kcs.position === "relative") &&
            kcs.float === "none" &&
            !kcs.display.startsWith("inline") &&
            kcs.display !== "contents"
          );
        })
        .slice(0, 60)
        .map((k) => ({ k, r: k.getBoundingClientRect() }))
        .filter(({ r: kr }) => kr.width > 0 && kr.height > 0);
      for (let i = 0; i < kids.length; i += 1) {
        for (let j = i + 1; j < kids.length; j += 1) {
          const a = kids[i]!.r;
          const b = kids[j]!.r;
          const ix = Math.min(a.right, b.right) - Math.max(a.left, b.left);
          const iy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
          if (ix <= 1 || iy <= 1) continue;
          const area = ix * iy;
          const smaller = Math.min(a.width * a.height, b.width * b.height);
          if (area >= Math.max(16, smaller * 0.02)) {
            push({
              rule: "overlap",
              severity: "error",
              selector: sel(kids[i]!.k),
              other: sel(kids[j]!.k),
              rect: docRect(new DOMRect(Math.max(a.left, b.left), Math.max(a.top, b.top), ix, iy)),
              detail: `${Math.round(ix)}x${Math.round(iy)}px overlap (${Math.round((area / smaller) * 100)}% of the smaller block)`,
            });
          }
        }
      }
    }
  }

  // 7. SVG text fit (`svg-text-fit`) and ECharts axes (`chart-axes`).
  document.querySelectorAll("svg").forEach((svg) => {
    if (svg.closest("[data-sandbox-overlay]")) return;
    const svgCs = getComputedStyle(svg);
    if (!isVisible(svg, svgCs)) return;
    const svgRect = svg.getBoundingClientRect();
    if (svgRect.width <= 0 || svgRect.height <= 0) return;

    const isChart = Boolean(svg.closest("[data-pk-chart]"));
    if (isChart) {
      // Check ECharts SVG text elements for clipping outside SVG bounds or overlapping each other.
      const labels: { el: Element; r: DOMRect; text: string }[] = [];
      svg.querySelectorAll("text").forEach((t) => {
        const txt = (t.textContent ?? "").trim();
        if (!txt) return;
        const tr = t.getBoundingClientRect();
        if (tr.width <= 0 || tr.height <= 0) return;
        if (
          tr.left < svgRect.left - 3 ||
          tr.right > svgRect.right + 3 ||
          tr.top < svgRect.top - 3 ||
          tr.bottom > svgRect.bottom + 3
        ) {
          push({
            rule: "chart-axes",
            severity: "error",
            selector: sel(t),
            text: txt.slice(0, 40),
            rect: docRect(tr),
            detail: `chart label "${txt.slice(0, 30)}" clipped outside SVG bounds`,
          });
        }
        labels.push({ el: t, r: tr, text: txt });
      });
      for (let i = 0; i < labels.length; i += 1) {
        for (let j = i + 1; j < labels.length; j += 1) {
          const a = labels[i]!.r;
          const b = labels[j]!.r;
          const ix = Math.min(a.right, b.right) - Math.max(a.left, b.left);
          const iy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
          if (ix > 3 && iy > 3) {
            push({
              rule: "chart-axes",
              severity: "error",
              selector: sel(labels[i]!.el),
              other: sel(labels[j]!.el),
              text: `${labels[i]!.text.slice(0, 20)} / ${labels[j]!.text.slice(0, 20)}`,
              rect: docRect(new DOMRect(Math.max(a.left, b.left), Math.max(a.top, b.top), ix, iy)),
              detail: `chart labels overlap by ${Math.round(ix)}x${Math.round(iy)}px`,
            });
          }
        }
      }
      return;
    }

    // Non-chart inline SVG diagram checks (`svg-text-fit`).
    const vbAttr = svg.getAttribute("viewBox");
    let vb: { x: number; y: number; w: number; h: number } | null = null;
    if (vbAttr) {
      const nums = vbAttr.trim().split(/[\s,]+/).map(Number);
      if (nums.length === 4 && nums.every((n) => Number.isFinite(n))) {
        vb = { x: nums[0]!, y: nums[1]!, w: nums[2]!, h: nums[3]! };
      }
    }

    svg.querySelectorAll("text").forEach((t) => {
      const txt = (t.textContent ?? "").trim();
      if (!txt) return;
      const tr = t.getBoundingClientRect();
      if (tr.width <= 0 || tr.height <= 0) return;

      // Check against SVG bounds.
      if (
        tr.left < svgRect.left - 2 ||
        tr.right > svgRect.right + 2 ||
        tr.top < svgRect.top - 2 ||
        tr.bottom > svgRect.bottom + 2
      ) {
        push({
          rule: "svg-text-fit",
          severity: "error",
          selector: sel(t),
          text: txt.slice(0, 40),
          rect: docRect(tr),
          detail: `SVG <text> "${txt.slice(0, 32)}" overflows SVG viewBox${vb ? ` (${vb.w}x${vb.h})` : ""}`,
        });
        return;
      }

      // Check against nearest enclosing shape in the same <g> (e.g. <g><rect .../><text>...</text></g>).
      const parent = t.parentElement;
      if (parent && parent.tagName.toLowerCase() === "g") {
        const shapes = Array.from(parent.children).filter((c) => {
          const tag = c.tagName.toLowerCase();
          return tag === "rect" || tag === "circle" || tag === "ellipse" || tag === "polygon";
        });
        if (shapes.length === 1) {
          const sr = shapes[0]!.getBoundingClientRect();
          if (sr.width > 0 && sr.height > 0) {
            if (tr.left < sr.left - 1 || tr.right > sr.right + 1 || tr.top < sr.top - 1 || tr.bottom > sr.bottom + 1) {
              push({
                rule: "svg-text-fit",
                severity: "error",
                selector: sel(t),
                text: txt.slice(0, 40),
                rect: docRect(tr),
                detail: `SVG <text> (${Math.round(tr.width)}x${Math.round(tr.height)}px) overflows enclosing <${shapes[0]!.tagName.toLowerCase()}> (${Math.round(sr.width)}x${Math.round(sr.height)}px)`,
              });
            }
          }
        }
      }
    });

    // Check <foreignObject> inner HTML does not overflow its declared width/height.
    svg.querySelectorAll("foreignObject").forEach((fo) => {
      const foRect = fo.getBoundingClientRect();
      if (foRect.width <= 0 || foRect.height <= 0) return;
      const inner = fo.firstElementChild as HTMLElement | null;
      if (!inner) return;
      if (inner.scrollHeight > inner.clientHeight + 3 || inner.scrollWidth > inner.clientWidth + 3) {
        push({
          rule: "svg-text-fit",
          severity: "error",
          selector: sel(fo),
          text: (inner.textContent ?? "").trim().slice(0, 40),
          rect: docRect(foRect),
          detail: `SVG <foreignObject> content ${inner.scrollWidth}x${inner.scrollHeight} exceeds box ${inner.clientWidth}x${inner.clientHeight}`,
        });
      }
    });
  });

  // 8. Mobile collapse below 700px (`mobile-collapse`).
  if (vw <= 700) {
    for (const el of all) {
      if (el.closest("[data-sandbox-overlay]") || el.closest("svg") || el.closest("table")) continue;
      const cs = getComputedStyle(el);
      if (!isVisible(el, cs)) continue;
      if (cs.display !== "grid" && cs.display !== "flex") continue;
      if (cs.overflowX === "auto" || cs.overflowX === "scroll") continue;
      const kids = Array.from(el.children)
        .filter((k) => isVisible(k, getComputedStyle(k)))
        .map((k) => ({ k, r: k.getBoundingClientRect(), textLen: (k.textContent ?? "").trim().length }))
        .filter((x) => x.r.width > 0 && x.r.height > 0);
      if (kids.length < 2) continue;
      // Detect side-by-side multi-column prose blocks squeezed under 700px.
      const rowGroups: { r: DOMRect; textLen: number; k: Element }[][] = [];
      for (const kid of kids) {
        const g = rowGroups.find((grp) => Math.abs(grp[0]!.r.top - kid.r.top) < 16);
        if (g) g.push(kid);
        else rowGroups.push([kid]);
      }
      const multiColSqueezed = rowGroups.find(
        (grp) => grp.length >= 2 && grp.every((item) => item.textLen >= 35 && item.r.height >= 48) && grp.some((item) => item.r.width < Math.min(200, vw * 0.48)),
      );
      if (multiColSqueezed) {
        push({
          rule: "mobile-collapse",
          severity: "error",
          selector: sel(el),
          rect: docRect(el.getBoundingClientRect()),
          detail: `multi-column container (${multiColSqueezed.length} prose columns side-by-side) did not collapse to 1 column at ${vw}px`,
        });
      }
    }
  }

  // 9. Status not color-only (`status-not-color-only`).
  document.querySelectorAll("[data-status]").forEach((el) => {
    const cs = getComputedStyle(el);
    if (!isVisible(el, cs)) return;
    const text = (el.textContent ?? "").trim();
    const hasIcon = Boolean(el.querySelector("svg, img, [aria-hidden]"));
    if (text.length === 0 && !hasIcon) {
      push({
        rule: "status-not-color-only",
        severity: "error",
        selector: sel(el),
        rect: docRect(el.getBoundingClientRect()),
        detail: "status indicator relies on color alone without visible text or shape/icon",
      });
    }
  });

  // 10. Footer updated timestamp (`footer-updated`).
  if (opts.requireFooterUpdated) {
    const footer = document.querySelector("footer");
    const timeEl = footer?.querySelector("time[datetime]");
    const dt = timeEl?.getAttribute("datetime") ?? "";
    if (!footer || !timeEl || !/^\d{4}-\d{2}-\d{2}/.test(dt)) {
      push({
        rule: "footer-updated",
        severity: "error",
        selector: footer ? sel(footer) : "body",
        rect: footer ? docRect(footer.getBoundingClientRect()) : { x: 0, y: 0, w: vw, h: 0 },
        detail: "revisited document must include <footer> with valid <time datetime=\"YYYY-MM-DD...\">",
      });
    }
  }

  // 11. Block-level ProgressBar (`progress-block`).
  document.querySelectorAll('[role="progressbar"], [data-pk-progress], progress').forEach((el) => {
    const cs = getComputedStyle(el);
    if (!isVisible(el, cs)) return;
    const r = el.getBoundingClientRect();
    if (cs.display === "inline" || r.width < 8 || r.height < 2) {
      push({
        rule: "progress-block",
        severity: "error",
        selector: sel(el),
        rect: docRect(r),
        detail: `progress bar must be block-level with non-zero dimensions (got display=${cs.display}, ${Math.round(r.width)}x${Math.round(r.height)}px)`,
      });
    }
  });

  // 12. Sticky/fixed header anchor jump clearance (`anchor-scroll-margin`).
  let stickyHeaderHeight = 0;
  for (const el of all) {
    if (el.closest("[data-sandbox-overlay]")) continue;
    const cs = getComputedStyle(el);
    if (!isVisible(el, cs)) continue;
    if (cs.position !== "sticky" && cs.position !== "fixed") continue;
    const r = el.getBoundingClientRect();
    // Top bar sticky/fixed header spanning a substantial portion of viewport width.
    if (r.top <= 48 && r.height >= 24 && r.height <= 240 && r.width >= vw * 0.5) {
      stickyHeaderHeight = Math.max(stickyHeaderHeight, r.height);
    }
  }
  if (stickyHeaderHeight > 0) {
    const checkedIds = new Set<string>();
    document.querySelectorAll('a[href^="#"]').forEach((a) => {
      const href = a.getAttribute("href") ?? "";
      const targetId = href.slice(1);
      if (!targetId || checkedIds.has(targetId)) return;
      checkedIds.add(targetId);
      const target = document.getElementById(targetId);
      if (!target) return;
      const tcs = getComputedStyle(target);
      if (!isVisible(target, tcs)) return;
      const smt = parseFloat(tcs.scrollMarginTop) || 0;
      if (smt < stickyHeaderHeight - 1) {
        push({
          rule: "anchor-scroll-margin",
          severity: "error",
          selector: "#" + CSS.escape(targetId),
          rect: docRect(target.getBoundingClientRect()),
          detail: `anchor target #${targetId} has scroll-margin-top=${Math.round(smt)}px < sticky header height ${Math.round(stickyHeaderHeight)}px`,
        });
      }
    });
  }

  // 13. Data truncation disclosure (`data-truncation`).
  document.querySelectorAll("[data-pk-datatable], table[data-total-rows]").forEach((tbl) => {
    const totalAttr = Number(tbl.getAttribute("data-total-rows") ?? "0");
    if (!Number.isFinite(totalAttr) || totalAttr <= 0) return;
    const visibleRows = tbl.querySelectorAll("tbody tr").length;
    if (totalAttr > visibleRows) {
      const text = tbl.textContent ?? "";
      const hasNotice = /(?:показано\s+\d+\s+из\s+\d+|showing\s+(?:first\s+)?\d+\s+of\s+\d+)/i.test(text);
      if (!hasNotice) {
        push({
          rule: "data-truncation",
          severity: "error",
          selector: sel(tbl),
          rect: docRect(tbl.getBoundingClientRect()),
          detail: `table displays ${visibleRows} of ${totalAttr} rows without a visible "Показано N из M" / "Showing N of M" disclosure`,
        });
      }
    }
  });

  // 14. Presentation deck fit (`deck-fit`) at desktop/deck viewport (1920x1080).
  if (opts.kind === "presentation" && vw >= 1024) {
    const slides = Array.from(document.querySelectorAll("section.slide"));
    const activeSlides = slides.filter((s) => isVisible(s, getComputedStyle(s)));
    if (slides.length === 0 || activeSlides.length === 0) {
      push({
        rule: "deck-fit",
        severity: "error",
        selector: "body",
        rect: { x: 0, y: 0, w: vw, h: 100 },
        detail: 'presentation must contain at least one visible <section class="slide">',
      });
    } else {
      for (const slide of activeSlides) {
        const sr = slide.getBoundingClientRect();
        const ratio = sr.height > 0 ? sr.width / sr.height : 0;
        if (ratio < 1.65 || ratio > 1.9) {
          push({
            rule: "deck-fit",
            severity: "error",
            selector: sel(slide),
            rect: docRect(sr),
            detail: `slide aspect ratio ${ratio.toFixed(2)} is outside 16:9 tolerance (1.65..1.90)`,
          });
        }
        if (slide.scrollHeight > slide.clientHeight + 2 || slide.scrollWidth > slide.clientWidth + 2) {
          push({
            rule: "deck-fit",
            severity: "error",
            selector: sel(slide),
            rect: docRect(sr),
            detail: `slide content (${slide.scrollWidth}x${slide.scrollHeight}) overflows 16:9 canvas (${slide.clientWidth}x${slide.clientHeight})`,
          });
        }
        // Body typography >= 24px at 1920px deck width.
        if (vw >= 1600) {
          slide.querySelectorAll("p, li").forEach((node) => {
            if (node.closest("aside, footer, [data-slide-notes]")) return;
            const ncs = getComputedStyle(node);
            if (!isVisible(node, ncs)) return;
            const txt = (node.textContent ?? "").trim();
            if (!txt) return;
            const fs = parseFloat(ncs.fontSize);
            if (fs < 24) {
              push({
                rule: "deck-fit",
                severity: "error",
                selector: sel(node),
                text: txt.slice(0, 40),
                rect: docRect(node.getBoundingClientRect()),
                detail: `slide body font-size ${fs}px < 24px minimum at 1920x1080`,
              });
            }
          });
        }
      }
    }
  }

  return { issues, interactiveControls, visibleText };
}

/** Deterministic checks evaluated under `Emulation.setEmulatedMedia({ media: "print" })` (`print-layout`). */
export function printChecks(opts: { readonly kind?: PageKind }): CheckIssue[] {
  const issues: CheckIssue[] = [];
  let nextId = 1;
  const vw = document.documentElement.clientWidth;
  const docW = document.documentElement.scrollWidth;
  if (docW > vw + 2) {
    issues.push({
      id: nextId++,
      rule: "print-layout",
      severity: "error",
      selector: "html",
      rect: { x: 0, y: 0, w: docW, h: 0 },
      detail: `print media overflows horizontally: document ${docW}px > ${vw}px`,
    });
  }
  if (opts.kind === "presentation") {
    const slides = Array.from(document.querySelectorAll("section.slide"));
    if (slides.length === 0) {
      issues.push({
        id: nextId++,
        rule: "print-layout",
        severity: "error",
        selector: "body",
        rect: { x: 0, y: 0, w: vw, h: 0 },
        detail: 'print mode found zero <section class="slide"> elements',
      });
    } else {
      slides.forEach((slide, idx) => {
        const cs = getComputedStyle(slide);
        if (cs.display === "none") {
          issues.push({
            id: nextId++,
            rule: "print-layout",
            severity: "error",
            selector: `section.slide:nth-of-type(${idx + 1})`,
            rect: { x: 0, y: 0, w: 0, h: 0 },
            detail: `slide ${idx + 1} is hidden (display:none) in print media`,
          });
        } else if (idx < slides.length - 1) {
          const hasBreak =
            cs.breakAfter === "page" ||
            cs.breakAfter === "always" ||
            cs.pageBreakAfter === "always";
          if (!hasBreak) {
            issues.push({
              id: nextId++,
              rule: "print-layout",
              severity: "error",
              selector: `section.slide:nth-of-type(${idx + 1})`,
              rect: { x: 0, y: 0, w: vw, h: 0 },
              detail: `slide ${idx + 1} lacks print page break (break-after: page)`,
            });
          }
        }
      });
    }
  }
  return issues;
}

/** Draws numbered boxes over the issues (set-of-marks) for the annotated screenshot. */
export function drawOverlay(issues: readonly Pick<CheckIssue, "id" | "rect" | "severity">[]): void {
  const root = document.createElement("div");
  root.setAttribute("data-sandbox-overlay", "");
  root.style.cssText = "position:absolute;left:0;top:0;width:0;height:0;z-index:2147483647;pointer-events:none";
  for (const i of issues) {
    const color = i.severity === "error" ? "#e5243b" : "#f59e0b";
    const box = document.createElement("div");
    box.style.cssText =
      `position:absolute;left:${i.rect.x}px;top:${i.rect.y}px;width:${Math.max(i.rect.w, 2)}px;` +
      `height:${Math.max(i.rect.h, 2)}px;outline:2px solid ${color};outline-offset:-1px;background:${color}1a`;
    const tag = document.createElement("div");
    tag.textContent = String(i.id);
    tag.style.cssText =
      `position:absolute;left:-2px;top:-18px;background:${color};color:#fff;font:600 12px/16px sans-serif;` +
      "padding:0 5px;border-radius:3px";
    box.appendChild(tag);
    root.appendChild(box);
  }
  document.body.appendChild(root);
}

export function removeOverlay(): void {
  document.querySelectorAll("[data-sandbox-overlay]").forEach((n) => n.remove());
}

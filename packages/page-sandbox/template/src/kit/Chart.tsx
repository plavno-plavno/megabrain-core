import { useEffect, useRef } from "react";
import * as echarts from "echarts/core";
import { BarChart, LineChart, PieChart, ScatterChart } from "echarts/charts";
import {
  DatasetComponent,
  GridComponent,
  LegendComponent,
  TitleComponent,
  TooltipComponent,
} from "echarts/components";
import { SVGRenderer } from "echarts/renderers";
import type { EChartsCoreOption } from "echarts/core";

echarts.use([
  BarChart,
  LineChart,
  PieChart,
  ScatterChart,
  GridComponent,
  TooltipComponent,
  LegendComponent,
  TitleComponent,
  DatasetComponent,
  SVGRenderer,
]);

export interface ChartProps {
  readonly option: EChartsCoreOption;
  readonly title?: string;
  readonly subtitle?: string;
  readonly height?: number;
  readonly ariaLabel?: string;
  readonly className?: string;
}

/** Vector SVG chart powered by Apache ECharts (`{ renderer: "svg" }`), with automatic resize handling. */
export function Chart({ option, title, subtitle, height = 320, ariaLabel, className = "" }: ChartProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const instance = echarts.init(el, undefined, { renderer: "svg" });
    const rawX = option.xAxis;
    const normalizedXAxis =
      rawX && typeof rawX === "object" && !Array.isArray(rawX)
        ? { nameLocation: "middle", nameGap: 28, ...(rawX as Record<string, unknown>) }
        : rawX;
    const merged: EChartsCoreOption = {
      animation: false,
      textStyle: {
        fontFamily: '"Inter Variable", ui-sans-serif, system-ui, sans-serif',
        color: "#1e293b",
      },
      ...option,
      ...(normalizedXAxis !== undefined ? { xAxis: normalizedXAxis } : {}),
      grid: {
        left: 20,
        right: 24,
        top: 40,
        bottom: 42,
        containLabel: true,
        ...(typeof option.grid === "object" && option.grid !== null && !Array.isArray(option.grid) ? option.grid : {}),
      },
    };
    instance.setOption(merged, true);

    const observer =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            if (!instance.isDisposed()) instance.resize();
          })
        : undefined;
    observer?.observe(el);

    return () => {
      observer?.disconnect();
      if (!instance.isDisposed()) instance.dispose();
    };
  }, [option]);

  return (
    <figure className={`m-0 rounded-xl border border-slate-200 bg-white p-4 ${className}`} data-pk-chart="">
      {(title || subtitle) && (
        <figcaption className="mb-3">
          {title && <div className="text-base font-semibold text-slate-900">{title}</div>}
          {subtitle && <div className="text-xs text-slate-600">{subtitle}</div>}
        </figcaption>
      )}
      <div
        ref={containerRef}
        role="img"
        aria-label={ariaLabel ?? title ?? "График"}
        style={{ width: "100%", height: `${height}px` }}
      />
    </figure>
  );
}

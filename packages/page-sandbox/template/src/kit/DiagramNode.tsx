export interface DiagramNodeProps {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly title: string;
  readonly subtitle?: string;
  readonly badge?: string;
  readonly tone?: "neutral" | "accent" | "success" | "warning" | "danger";
  readonly shape?: "rect" | "pill" | "cylinder";
}

const TONE: Record<NonNullable<DiagramNodeProps["tone"]>, { fill: string; stroke: string; title: string; sub: string; badgeBg: string }> = {
  neutral: { fill: "#ffffff", stroke: "#334155", title: "#0f172a", sub: "#475569", badgeBg: "#e2e8f0" },
  accent: { fill: "#eff6ff", stroke: "#1d4ed8", title: "#1e3a8a", sub: "#334155", badgeBg: "#dbeafe" },
  success: { fill: "#f0fdf4", stroke: "#15803d", title: "#14532d", sub: "#334155", badgeBg: "#dcfce7" },
  warning: { fill: "#fefce8", stroke: "#a16207", title: "#713f12", sub: "#475569", badgeBg: "#fef9c3" },
  danger: { fill: "#fef2f2", stroke: "#b91c1c", title: "#7f1d1d", sub: "#475569", badgeBg: "#fee2e2" },
};

/**
 * SVG diagram node using `<foreignObject>` for real HTML wrapping, generous padding (>= 10px),
 * and zero text bleed (`svg-text-fit`). Must be placed inside an `<svg viewBox="...">`.
 */
export function DiagramNode({
  x,
  y,
  width,
  height,
  title,
  subtitle,
  badge,
  tone = "neutral",
  shape = "rect",
}: DiagramNodeProps) {
  const t = TONE[tone];
  const rx = shape === "pill" ? Math.round(height / 2) : 10;
  return (
    <g transform={`translate(${x}, ${y})`} data-pk-diagram-node="">
      {shape === "cylinder" ? (
        <>
          <path
            d={`M 0 12 A ${width / 2} 12 0 0 1 ${width} 12 L ${width} ${height - 12} A ${width / 2} 12 0 0 1 0 ${height - 12} Z`}
            fill={t.fill}
            stroke={t.stroke}
            strokeWidth={1.75}
          />
          <ellipse cx={width / 2} cy={12} rx={width / 2} ry={10} fill={t.fill} stroke={t.stroke} strokeWidth={1.5} />
        </>
      ) : (
        <rect x={0} y={0} width={width} height={height} rx={rx} fill={t.fill} stroke={t.stroke} strokeWidth={1.75} />
      )}
      <foreignObject x={0} y={shape === "cylinder" ? 14 : 0} width={width} height={shape === "cylinder" ? height - 18 : height}>
        <div
          style={{
            width: "100%",
            height: "100%",
            padding: "10px 14px",
            boxSizing: "border-box",
            display: "flex",
            flexDirection: "column",
            justifyContent: "center",
            alignItems: "center",
            textAlign: "center",
            fontFamily: '"Inter Variable", ui-sans-serif, system-ui, sans-serif',
            lineHeight: 1.3,
            overflowWrap: "anywhere",
            wordBreak: "break-word",
          }}
        >
          {badge && (
            <span
              style={{
                fontSize: "10.5px",
                fontWeight: 600,
                backgroundColor: t.badgeBg,
                color: t.title,
                padding: "1px 7px",
                borderRadius: "999px",
                marginBottom: "4px",
              }}
            >
              {badge}
            </span>
          )}
          <div style={{ fontSize: "14px", fontWeight: 600, color: t.title }}>{title}</div>
          {subtitle && (
            <div style={{ fontSize: "12px", color: t.sub, marginTop: "3px" }}>{subtitle}</div>
          )}
        </div>
      </foreignObject>
    </g>
  );
}

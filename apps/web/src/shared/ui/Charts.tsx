import React from "react";

const BAR_SHADES = [
  "var(--ink)",
  "var(--bar-4)",
  "var(--bar-3)",
  "var(--bar-2)",
  "var(--bar-1)",
] as const;

export interface MonochromeBarItem {
  key: string;
  label?: string;
  valueLabel?: string;
  valuePct: number;
  title: string;
  highlight?: boolean;
  tone?: "mono" | "warn" | "err";
}

export function MonochromeBars({
  items,
  compact = false,
}: {
  items: MonochromeBarItem[];
  compact?: boolean;
}) {
  const n = Math.max(1, items.length);
  return (
    <div className={`mono-bars ${compact ? "mono-bars-compact" : ""}`}>
      {items.map((item, idx) => {
        const shadeIdx = Math.min(
          BAR_SHADES.length - 1,
          Math.floor((idx / n) * BAR_SHADES.length),
        );
        const bg =
          item.tone === "err"
            ? "var(--dot-err)"
            : item.tone === "warn"
              ? "var(--dot-warn)"
              : item.highlight
                ? "var(--ink)"
                : BAR_SHADES[shadeIdx];
        return (
          <div key={item.key} className="mono-bar-col" title={item.title}>
            {item.valueLabel !== undefined && (
              <div className="mono-bar-val">{item.valueLabel}</div>
            )}
            <div className="mono-bar-track">
              {item.valuePct > 0 && (
                <div
                  className="mono-bar-fill"
                  style={{
                    height: `${Math.max(compact ? 4 : 10, Math.min(100, item.valuePct))}%`,
                    background: bg,
                  }}
                />
              )}
            </div>
            {item.label !== undefined && (
              <div className="mono-bar-label">{item.label}</div>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function SparkAreaChart({
  values,
  height = 56,
}: {
  values: number[];
  height?: number;
}) {
  if (values.length < 2) return null;
  const max = Math.max(1, ...values);
  const min = Math.min(0, ...values);
  const span = Math.max(1, max - min);
  const w = 260;
  const pts = values.map((v, i) => {
    const x = (i / (values.length - 1)) * w;
    const y = height - 4 - ((v - min) / span) * (height - 10);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  const area = `M 0,${height} L ${pts.join(" L ")} L ${w},${height} Z`;
  const line = `M ${pts.join(" L ")}`;
  return (
    <svg
      viewBox={`0 0 ${w} ${height}`}
      height={height}
      preserveAspectRatio="none"
      className="spark-area-chart"
      aria-hidden="true"
    >
      <path d={area} fill="var(--inset)" />
      <path d={line} fill="none" stroke="var(--dot-info)" strokeWidth="1.75" />
    </svg>
  );
}

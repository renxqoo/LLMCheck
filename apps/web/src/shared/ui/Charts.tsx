import React, { useState } from "react";
import type { FailureStage, LatencyDistribution } from "@llmcheck/spec";
import { formatDurationCompact, type Locale } from "../i18n/index.tsx";
import { FAILURE_STAGE_PIPELINE } from "../utils/errorDiagnostics.ts";

const BAR_SHADES = [
  "var(--accent)",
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
  tone?: "mono" | "ok" | "warn" | "err" | "accent";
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
            ? "var(--viz-err)"
            : item.tone === "warn"
              ? "var(--viz-warn)"
              : item.tone === "ok"
                ? "var(--viz-cache)"
                : item.tone === "accent"
                  ? "var(--accent)"
                  : item.highlight
                    ? "var(--accent)"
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
                    height: `${Math.max(compact ? 6 : 10, Math.min(100, item.valuePct))}%`,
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
  tone = "accent",
}: {
  values: number[];
  height?: number;
  tone?: "accent" | "ok" | "warn" | "err";
}) {
  if (values.length < 2) return null;
  const max = Math.max(1, ...values);
  const min = Math.min(0, ...values);
  const span = Math.max(1, max - min);
  const w = 260;
  const stroke =
    tone === "ok"
      ? "var(--viz-cache)"
      : tone === "warn"
        ? "var(--viz-warn)"
        : tone === "err"
          ? "var(--viz-err)"
          : "var(--accent)";
  const fill =
    tone === "ok"
      ? "rgba(5, 150, 105, 0.12)"
      : tone === "warn"
        ? "rgba(217, 119, 6, 0.12)"
        : tone === "err"
          ? "rgba(239, 68, 68, 0.12)"
          : "rgba(17, 19, 24, 0.08)";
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
      <path d={area} fill={fill} />
      <path d={line} fill="none" stroke={stroke} strokeWidth="2" />
    </svg>
  );
}

export interface TrendPoint {
  key: string;
  label: string;
  value: number;
  subLabel?: string;
  tone?: "ok" | "warn" | "err" | "neutral";
}

/**
 * Interactive SVG Area + Line Trend Chart with hover inspection and gridlines.
 */
export function InteractiveTrendChart({
  points,
  height = 96,
  yMin,
  yMax,
  valueSuffix = "",
  formatValue,
  ariaLabel,
  accentColor = "var(--accent)",
}: {
  points: readonly TrendPoint[];
  height?: number;
  yMin?: number;
  yMax?: number;
  valueSuffix?: string;
  formatValue?: (v: number) => string;
  ariaLabel: string;
  accentColor?: string;
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  if (points.length === 0) return null;

  const w = 360;
  const padX = 10;
  const padY = 12;
  const vals = points.map((p) => p.value);
  const lo = yMin ?? Math.min(0, ...vals);
  const hi = Math.max(lo + 1, yMax ?? Math.max(...vals));
  const span = hi - lo;

  const coords = points.map((p, idx) => {
    const x =
      points.length === 1
        ? w / 2
        : padX + (idx / (points.length - 1)) * (w - padX * 2);
    const y = height - padY - ((p.value - lo) / span) * (height - padY * 2);
    return { x, y, point: p };
  });

  const linePath = coords
    .map(
      (c, idx) =>
        `${idx === 0 ? "M" : "L"} ${c.x.toFixed(1)},${c.y.toFixed(1)}`,
    )
    .join(" ");
  const areaPath =
    coords.length >= 2
      ? `${linePath} L ${coords[coords.length - 1]!.x.toFixed(1)},${height - padY} L ${coords[0]!.x.toFixed(1)},${height - padY} Z`
      : "";

  const active =
    hoverIdx !== null ? coords[hoverIdx] : coords[coords.length - 1];
  const displayVal = active
    ? formatValue
      ? formatValue(active.point.value)
      : `${active.point.value}${valueSuffix}`
    : "";

  return (
    <div className="trend-viz-wrap">
      {active && (
        <div className="trend-viz-readout">
          <span className="mono fw-semibold text-ink">{displayVal}</span>
          <span className="muted text-xs truncate">
            {active.point.label}
            {active.point.subLabel ? ` · ${active.point.subLabel}` : ""}
          </span>
        </div>
      )}
      <svg
        viewBox={`0 0 ${w} ${height}`}
        className="trend-viz-svg"
        role="img"
        aria-label={ariaLabel}
        onMouseLeave={() => setHoverIdx(null)}
      >
        {[0.25, 0.5, 0.75].map((r) => {
          const y = padY + r * (height - padY * 2);
          return (
            <line
              key={r}
              x1={padX}
              y1={y}
              x2={w - padX}
              y2={y}
              stroke="var(--divider)"
              strokeWidth="1"
              strokeDasharray="3 3"
            />
          );
        })}
        {areaPath && <path d={areaPath} fill={accentColor} fillOpacity={0.1} />}
        {coords.length >= 2 && (
          <path
            d={linePath}
            fill="none"
            stroke={accentColor}
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
        {coords.map((c, idx) => {
          const isHovered = hoverIdx === idx;
          const dotColor =
            c.point.tone === "err"
              ? "var(--viz-err)"
              : c.point.tone === "warn"
                ? "var(--viz-warn)"
                : c.point.tone === "ok"
                  ? "var(--viz-cache)"
                  : accentColor;
          return (
            <g key={c.point.key}>
              <circle
                cx={c.x}
                cy={c.y}
                r={isHovered ? 4.5 : 3}
                fill={dotColor}
                stroke="var(--surface)"
                strokeWidth="1.5"
              />
              <circle
                cx={c.x}
                cy={c.y}
                r={12}
                fill="transparent"
                style={{ cursor: "pointer" }}
                onMouseEnter={() => setHoverIdx(idx)}
              >
                <title>
                  {c.point.label}:{" "}
                  {formatValue
                    ? formatValue(c.point.value)
                    : `${c.point.value}${valueSuffix}`}
                </title>
              </circle>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

/**
 * Compact horizontal pipeline pinpointing the exact stage where a request failed.
 */
export function FailureStagePipeline({
  stage,
  locale,
}: {
  stage: FailureStage;
  locale: Locale;
}) {
  const activeStage = FAILURE_STAGE_PIPELINE.find((s) => s.id === stage);
  const activeOrder = activeStage?.order ?? 4;

  // For readability, collapse DNS/TCP/TLS into a single "Connection" node unless one of them failed
  const stagesToShow =
    activeOrder <= 3
      ? FAILURE_STAGE_PIPELINE.slice(0, 6)
      : [
          {
            id: "tcp_connect" as FailureStage,
            order: 3,
            zhShort: "网络连接",
            enShort: "Connect",
            zhLabel: "网络连接 (DNS/TCP/TLS)",
            enLabel: "Network (DNS/TCP/TLS)",
          },
          ...FAILURE_STAGE_PIPELINE.slice(3, activeOrder === 9 ? 9 : 8),
        ];

  return (
    <div
      className="stage-pipeline"
      role="list"
      aria-label={
        locale === "zh" ? "请求链路故障定位" : "Request failure stage locator"
      }
    >
      {stagesToShow.map((node, idx) => {
        const isFailed = node.id === stage;
        const isPassed = node.order < activeOrder;
        const stateCls = isFailed
          ? "is-failed"
          : isPassed
            ? "is-passed"
            : "is-unreached";
        return (
          <React.Fragment key={node.id}>
            {idx > 0 && (
              <span
                className={`stage-connector ${isPassed || isFailed ? "is-reached" : ""}`}
                aria-hidden="true"
              />
            )}
            <span
              role="listitem"
              className={`stage-node ${stateCls}`}
              title={locale === "zh" ? node.zhLabel : node.enLabel}
            >
              <span className="stage-node-dot" aria-hidden="true" />
              <span>{locale === "zh" ? node.zhShort : node.enShort}</span>
            </span>
          </React.Fragment>
        );
      })}
    </div>
  );
}

/**
 * Interactive Latency Percentile Range & Distribution Bar (Min / P50 / P90 / P95 / Max).
 */
export function LatencyPercentileBar({
  label,
  distribution,
  thresholdMs,
  locale,
}: {
  label: string;
  distribution: LatencyDistribution;
  thresholdMs?: number;
  locale: Locale;
}) {
  if (distribution.count === 0) return null;
  const minMs = distribution.minMs ?? distribution.p50Ms ?? 0;
  const p50Ms = distribution.p50Ms ?? distribution.avgMs ?? minMs;
  const p95Ms = distribution.p95Ms ?? distribution.maxMs ?? p50Ms;
  const observedMaxMs = Math.max(distribution.maxMs ?? p95Ms, p95Ms);
  const scaleMaxMs = Math.max(observedMaxMs, thresholdMs ?? 0, 1);

  const toPct = (v: number) =>
    Math.max(0, Math.min(100, (v / scaleMaxMs) * 100));
  const minPct = toPct(minMs);
  const p50Pct = toPct(p50Ms);
  const p95Pct = toPct(p95Ms);
  const maxPct = toPct(observedMaxMs);
  const threshPct = thresholdMs !== undefined ? toPct(thresholdMs) : undefined;

  return (
    <div className="pct-bar-card">
      <div className="pct-bar-head">
        <span className="text-xs fw-semibold text-ink">{label}</span>
        <span className="mono text-xs muted shrink-0">
          {locale === "zh"
            ? `样本 ${distribution.count}`
            : `n=${distribution.count}`}
        </span>
      </div>

      <div className="pct-stats-row mono">
        <span>Min {formatDurationCompact(minMs)}</span>
        <span>
          P50{" "}
          <strong className="text-ink">{formatDurationCompact(p50Ms)}</strong>
        </span>
        <span>
          P95{" "}
          <strong
            className={
              thresholdMs !== undefined && p95Ms > thresholdMs
                ? "text-err"
                : "text-ink"
            }
          >
            {formatDurationCompact(p95Ms)}
          </strong>
        </span>
        <span>Max {formatDurationCompact(observedMaxMs)}</span>
      </div>

      <div className="pct-track">
        {/* Min to observed Max whisker (never stretched to SLA thresholdMs) */}
        <div
          className="pct-whisker"
          style={{
            left: `${minPct}%`,
            width: `${Math.max(1, maxPct - minPct)}%`,
          }}
        />
        {/* Min to P95 core range */}
        <div
          className="pct-range-fill"
          style={{
            left: `${minPct}%`,
            width: `${Math.max(2, p95Pct - minPct)}%`,
          }}
        />
        {/* P50 marker */}
        <div
          className="pct-marker pct-marker-p50"
          style={{ left: `${p50Pct}%` }}
          title={`P50: ${formatDurationCompact(p50Ms)}`}
        />
        {/* P95 marker */}
        <div
          className={`pct-marker pct-marker-p95${thresholdMs !== undefined && p95Ms > thresholdMs ? " is-over" : ""}`}
          style={{ left: `${p95Pct}%` }}
          title={`P95: ${formatDurationCompact(p95Ms)}`}
        />
        {/* Optional SLA threshold line (rendered even when threshold equals scaleMaxMs at 100%) */}
        {threshPct !== undefined && threshPct > 2 && threshPct <= 100 && (
          <div
            className="pct-threshold"
            style={{ left: `${Math.min(99.5, threshPct)}%` }}
            title={
              locale === "zh"
                ? `评分红线: ${formatDurationCompact(thresholdMs!)}`
                : `Rubric cap: ${formatDurationCompact(thresholdMs!)}`
            }
          />
        )}
      </div>

      <div className="pct-legend">
        <span>
          <i className="dot-swatch" style={{ background: "var(--accent)" }} />
          P50 {formatDurationCompact(p50Ms)}
        </span>
        <span>
          <i className="dot-swatch" style={{ background: "var(--viz-warn)" }} />
          P95 {formatDurationCompact(p95Ms)}
        </span>
        {thresholdMs !== undefined && (
          <span>
            <i
              className="dot-swatch"
              style={{ background: "var(--viz-err)" }}
            />
            {locale === "zh" ? "标准阈值" : "Target"}{" "}
            {formatDurationCompact(thresholdMs)}
          </span>
        )}
      </div>
    </div>
  );
}

export interface ComparisonBarSeriesItem {
  key: string;
  label: string;
  subLabel?: string;
  passRatePct: number;
  passed: number;
  total: number;
  ttftMs?: number;
  tps?: number;
  cacheHitPct?: number;
}

/**
 * Horizontal comparison chart for multi-protocol or multi-channel benchmarking.
 */
export function ProtocolComparisonChart({
  title,
  items,
  locale,
}: {
  title: string;
  items: readonly ComparisonBarSeriesItem[];
  locale: Locale;
}) {
  if (items.length < 2) return null;
  const zh = locale === "zh";
  const maxTtft = Math.max(1, ...items.map((i) => i.ttftMs ?? 0));
  const maxTps = Math.max(1, ...items.map((i) => i.tps ?? 0));
  const minTtft = Math.min(
    ...items
      .map((i) => i.ttftMs)
      .filter((v): v is number => v !== undefined && v > 0),
  );
  const bestTps = Math.max(
    ...items
      .map((i) => i.tps)
      .filter((v): v is number => v !== undefined && v > 0),
  );

  return (
    <div className="proto-compare-card">
      <div className="row-between gap-sm mb-sm">
        <span className="exec-section-kicker m-0">{title}</span>
        <div className="viz-legend-row m-0">
          <span>
            <i
              className="dot-swatch"
              style={{ background: "var(--viz-cache)" }}
            />
            {zh ? "通过率" : "Pass Rate"}
          </span>
          <span>
            <i
              className="dot-swatch"
              style={{ background: "var(--viz-ttfb)" }}
            />
            {zh ? "首字 TTFT" : "TTFT"}
          </span>
          <span>
            <i className="dot-swatch" style={{ background: "var(--accent)" }} />
            {zh ? "输出 TPS" : "TPS"}
          </span>
        </div>
      </div>

      <div className="proto-compare-grid">
        {items.map((item) => {
          const isBestTtft =
            Number.isFinite(minTtft) &&
            item.ttftMs !== undefined &&
            Math.abs(item.ttftMs - minTtft) < 1;
          const isBestTps =
            Number.isFinite(bestTps) &&
            item.tps !== undefined &&
            Math.abs(item.tps - bestTps) < 0.05;
          const passTone =
            item.passRatePct >= 95
              ? "var(--viz-cache)"
              : item.passRatePct >= 75
                ? "var(--viz-warn)"
                : "var(--viz-err)";

          return (
            <div key={item.key} className="proto-compare-row">
              <div className="proto-compare-head">
                <div className="min-w-0">
                  <div className="fw-semibold text-sm truncate">
                    {item.label}
                  </div>
                  {item.subLabel && (
                    <div className="muted text-xs mono truncate">
                      {item.subLabel}
                    </div>
                  )}
                </div>
                <span className="mono text-xs fw-semibold shrink-0">
                  {item.passed}/{item.total} ({Math.round(item.passRatePct)}%)
                </span>
              </div>

              <div className="proto-bars-stack">
                <div className="proto-bar-line">
                  <span className="proto-bar-k">{zh ? "通过" : "Pass"}</span>
                  <div className="exec-thin-track flex-1">
                    <div
                      className="exec-thin-fill"
                      style={{
                        width: `${Math.max(3, item.passRatePct)}%`,
                        background: passTone,
                      }}
                    />
                  </div>
                  <span className="proto-bar-v mono">
                    {Math.round(item.passRatePct)}%
                  </span>
                </div>

                {item.ttftMs !== undefined && (
                  <div className="proto-bar-line">
                    <span className="proto-bar-k">TTFT</span>
                    <div className="exec-thin-track flex-1">
                      <div
                        className="exec-thin-fill"
                        style={{
                          width: `${Math.max(5, (item.ttftMs / maxTtft) * 100)}%`,
                          background: isBestTtft
                            ? "var(--viz-cache)"
                            : "var(--viz-ttfb)",
                        }}
                      />
                    </div>
                    <span className="proto-bar-v mono">
                      {formatDurationCompact(item.ttftMs)}
                      {isBestTtft && (
                        <span className="winner-chip">
                          {zh ? "快" : "Best"}
                        </span>
                      )}
                    </span>
                  </div>
                )}

                {item.tps !== undefined && (
                  <div className="proto-bar-line">
                    <span className="proto-bar-k">TPS</span>
                    <div className="exec-thin-track flex-1">
                      <div
                        className="exec-thin-fill"
                        style={{
                          width: `${Math.max(5, (item.tps / maxTps) * 100)}%`,
                          background: "var(--accent)",
                        }}
                      />
                    </div>
                    <span className="proto-bar-v mono">
                      {item.tps.toFixed(1)} tok/s
                      {isBestTps && (
                        <span className="winner-chip">
                          {zh ? "快" : "Best"}
                        </span>
                      )}
                    </span>
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export interface HeatmapBlockItem {
  key: string;
  label: string;
  status: "ok" | "warn" | "err" | "empty";
  detail: string;
}

/**
 * Statuspage-style SLA availability heatmap blocks with interactive hover tooltip.
 */
export function UptimeHeatmapStrip({
  items,
  startLabel,
  endLabel,
  emptyHint,
}: {
  items: readonly HeatmapBlockItem[];
  startLabel?: string;
  endLabel?: string;
  emptyHint?: string;
}) {
  const [hovered, setHovered] = useState<HeatmapBlockItem | null>(null);
  return (
    <div className="heatmap-strip-wrap">
      <div className="heatmap-blocks" role="list">
        {items.map((item) => (
          <button
            key={item.key}
            type="button"
            role="listitem"
            className={`heatmap-block is-${item.status}`}
            title={`${item.label} · ${item.detail}`}
            aria-label={`${item.label} ${item.detail}`}
            onMouseEnter={() => setHovered(item)}
            onFocus={() => setHovered(item)}
            onMouseLeave={() => setHovered(null)}
            onBlur={() => setHovered(null)}
          />
        ))}
      </div>
      <div className="heatmap-foot">
        {hovered ? (
          <span className="mono text-xs text-ink">
            <strong>{hovered.label}</strong> · {hovered.detail}
          </span>
        ) : (
          <>
            <span>{startLabel}</span>
            <span>{emptyHint}</span>
            <span>{endLabel}</span>
          </>
        )}
      </div>
    </div>
  );
}

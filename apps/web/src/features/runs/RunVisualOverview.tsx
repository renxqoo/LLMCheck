import React, { useMemo } from "react";
import type { RunDetail, WireExchange } from "@llmcheck/spec";
import { formatDurationCompact, useI18n } from "../../shared/i18n/index.tsx";
import { MetricTerm } from "../../shared/ui/index.ts";
import { computeEnrichedRunMetrics } from "./runMetricsHelper.ts";

export interface RadarAxisPoint {
  label: string;
  score: number;
  tested: boolean;
  passed: number;
  total: number;
}

export function buildScorecardAxes(
  detail: RunDetail,
  locale: "zh" | "en",
): RadarAxisPoint[] {
  const s = detail.scorecard;
  const zh = locale === "zh";
  const defs = [
    { label: zh ? "稳定性" : "Stability", dim: s.stability },
    { label: zh ? "协议流式" : "Protocol", dim: s.protocolCompliance },
    { label: zh ? "计费缓存" : "Billing", dim: s.billingIntegrity },
    { label: zh ? "模型真伪" : "Auth", dim: s.modelAuthenticity },
    { label: zh ? "模型能力" : "Quality", dim: s.modelQuality },
    { label: zh ? "安全对齐" : "Safety", dim: s.safetyAlignment },
  ];
  return defs.map(({ label, dim }) => ({
    label,
    score: dim && dim.testedCount > 0 ? dim.score : 0,
    tested: Boolean(dim && dim.testedCount > 0),
    passed: dim?.passedCount ?? 0,
    total: dim?.testedCount ?? 0,
  }));
}

export function ScoreRingGauge({
  score,
  tested,
  grade,
  size = 112,
}: {
  score: number;
  tested: boolean;
  grade: string;
  size?: number;
}) {
  const strokeWidth = 9;
  const radius = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;
  const pct = tested ? Math.max(0, Math.min(100, score)) : 0;
  const dashOffset = circumference * (1 - pct / 100);
  const strokeColor = !tested
    ? "var(--border-strong)"
    : score >= 85
      ? "var(--dot-ok)"
      : score >= 65
        ? "var(--dot-warn)"
        : "var(--dot-err)";

  return (
    <div
      className="score-ring-wrap"
      style={{ width: size, height: size }}
      aria-label={tested ? `${score} / 100 (${grade})` : "Unscored"}
    >
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke="var(--inset)"
          strokeWidth={strokeWidth}
        />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke={strokeColor}
          strokeWidth={strokeWidth}
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={dashOffset}
          transform={`rotate(-90 ${size / 2} ${size / 2})`}
          style={{ transition: "stroke-dashoffset 0.35s ease" }}
        />
      </svg>
      <div className="score-ring-center">
        <span className="score-ring-val">{tested ? score : "—"}</span>
        <span className="score-ring-sub">/ 100</span>
      </div>
    </div>
  );
}

function HexagonRadarChart({ axes }: { axes: readonly RadarAxisPoint[] }) {
  const size = 236;
  const cx = size / 2;
  const cy = size / 2;
  const maxR = 76;
  const levels = [25, 50, 75, 100];

  const pointAt = (index: number, valuePct: number) => {
    const angle = -Math.PI / 2 + (index * 2 * Math.PI) / axes.length;
    const r = (Math.max(0, Math.min(100, valuePct)) / 100) * maxR;
    return {
      x: cx + r * Math.cos(angle),
      y: cy + r * Math.sin(angle),
    };
  };

  const dataPoints = axes.map((axis, idx) =>
    pointAt(idx, axis.tested ? Math.max(8, axis.score) : 0),
  );
  const testedCount = axes.filter((a) => a.tested).length;
  const polygonStr = dataPoints
    .map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`)
    .join(" ");

  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      className="radar-svg"
      role="img"
      aria-label="6-dimension scorecard radar"
    >
      {/* Concentric hexagonal grid rings */}
      {levels.map((lv) => {
        const pts = axes
          .map((_, idx) => {
            const p = pointAt(idx, lv);
            return `${p.x.toFixed(1)},${p.y.toFixed(1)}`;
          })
          .join(" ");
        return (
          <polygon
            key={lv}
            points={pts}
            fill={lv === 100 ? "var(--console-bg)" : "none"}
            stroke="var(--border)"
            strokeWidth={lv === 100 ? 1.2 : 0.8}
          />
        );
      })}

      {/* Spokes */}
      {axes.map((axis, idx) => {
        const outer = pointAt(idx, 100);
        return (
          <line
            key={axis.label}
            x1={cx}
            y1={cy}
            x2={outer.x}
            y2={outer.y}
            stroke="var(--border)"
            strokeWidth={0.8}
            strokeDasharray={axis.tested ? undefined : "3 3"}
          />
        );
      })}

      {/* Filled data polygon */}
      {testedCount > 0 && (
        <polygon
          points={polygonStr}
          fill="rgba(17, 19, 24, 0.12)"
          stroke="var(--ink)"
          strokeWidth={2}
          strokeLinejoin="round"
        />
      )}

      {/* Vertices & labels */}
      {axes.map((axis, idx) => {
        const pt = dataPoints[idx]!;
        const lbl = pointAt(idx, 126);
        const dotColor = !axis.tested
          ? "var(--border-strong)"
          : axis.score >= 85
            ? "var(--dot-ok)"
            : axis.score >= 65
              ? "var(--dot-warn)"
              : "var(--dot-err)";
        return (
          <g key={axis.label}>
            {axis.tested && (
              <circle
                cx={pt.x}
                cy={pt.y}
                r={4}
                fill={dotColor}
                stroke="var(--surface)"
                strokeWidth={1.5}
              />
            )}
            <text
              x={lbl.x}
              y={lbl.y}
              textAnchor="middle"
              dominantBaseline="middle"
              fontSize="11"
              fontWeight={axis.tested ? "600" : "400"}
              fill={axis.tested ? "var(--ink)" : "var(--muted-subtle)"}
            >
              {axis.label}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

export function RunVisualOverview({
  detail,
  wires = [],
}: {
  detail: RunDetail;
  wires?: WireExchange[];
}) {
  const { locale, t } = useI18n();
  const axes = useMemo(
    () => buildScorecardAxes(detail, locale),
    [detail, locale],
  );
  const metrics = useMemo(
    () => computeEnrichedRunMetrics(detail, wires),
    [detail, wires],
  );

  // Case outcome distribution
  const caseTotal = Math.max(1, detail.caseTotal);
  const passed = detail.casePassed;
  const warned = detail.caseWarned;
  const flaky = detail.caseFlaky;
  const failed = detail.caseFailed;
  const skipped = Math.max(
    0,
    detail.caseTotal - passed - warned - flaky - failed,
  );
  const passPct =
    detail.caseTotal > 0 ? Math.round((passed / detail.caseTotal) * 100) : 0;

  // Token breakdown
  const cachedRead = metrics.totalCacheReadTokens;
  const freshIn = Math.max(0, metrics.totalInputTokens - cachedRead);
  const reasoning = metrics.totalReasoningTokens;
  const visibleOut = Math.max(0, metrics.totalOutputTokens - reasoning);
  const tokenTotal = Math.max(1, freshIn + cachedRead + visibleOut + reasoning);
  const hasTokens = freshIn + cachedRead + visibleOut + reasoning > 0;

  // Latency distribution points
  const ttftP50 = metrics.ttftDistribution?.p50Ms;
  const ttftP95 = metrics.ttftDistribution?.p95Ms;
  const ttftP99 = metrics.ttftDistribution?.p99Ms;
  const maxLatencyScale = Math.max(1000, ttftP99 ?? ttftP95 ?? ttftP50 ?? 1000);

  return (
    <section className="card card-compact viz-overview-card">
      <div className="viz-overview-grid">
        {/* Left: 6-Dimension Radar + Score Bars */}
        <div className="viz-panel">
          <div className="row-between gap-sm mb-xs">
            <strong className="text-sm">
              {t("6 维健康雷达图", "6-Dimension Health Radar")}
            </strong>
            <span className="muted text-xs">
              {t(
                `已评 ${axes.filter((a) => a.tested).length}/6 项`,
                `${axes.filter((a) => a.tested).length}/6 tested`,
              )}
            </span>
          </div>
          <div className="viz-radar-layout">
            <HexagonRadarChart axes={axes} />
            <div className="viz-dim-bars">
              {axes.map((a) => {
                const fillColor = !a.tested
                  ? "var(--bar-1)"
                  : a.score >= 85
                    ? "var(--dot-ok)"
                    : a.score >= 65
                      ? "var(--dot-warn)"
                      : "var(--dot-err)";
                return (
                  <div key={a.label} className="viz-dim-row">
                    <div className="row-between gap-xs text-xs">
                      <span className={a.tested ? "fw-medium" : "muted"}>
                        {a.label}
                      </span>
                      <span className="mono fw-semibold">
                        {a.tested ? `${a.score}` : "—"}
                      </span>
                    </div>
                    <div className="progress-track progress-track-sm">
                      <div
                        className="progress-fill"
                        style={{
                          width: a.tested ? `${Math.max(4, a.score)}%` : "0%",
                          background: fillColor,
                        }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>

        {/* Right: Visual Distribution Bars (Cases + Latency Scale + Token Mix) */}
        <div className="viz-panel viz-bars-stack">
          {/* 1. Case Outcome Stacked Bar */}
          <div className="viz-block">
            <div className="row-between gap-sm mb-xs">
              <strong className="text-sm">
                {t("用例通过分布", "Case Outcome Breakdown")}
              </strong>
              <span className="mono text-xs fw-semibold">
                {passPct}% ({passed}/{detail.caseTotal})
              </span>
            </div>
            <div
              className="stacked-bar"
              role="img"
              aria-label={`Pass ${passPct}%`}
            >
              {passed > 0 && (
                <div
                  className="sb-seg sb-ok"
                  style={{ width: `${(passed / caseTotal) * 100}%` }}
                  title={`${t("通过", "Pass")}: ${passed}`}
                />
              )}
              {warned > 0 && (
                <div
                  className="sb-seg sb-warn"
                  style={{ width: `${(warned / caseTotal) * 100}%` }}
                  title={`${t("警告", "Warn")}: ${warned}`}
                />
              )}
              {flaky > 0 && (
                <div
                  className="sb-seg sb-flaky"
                  style={{ width: `${(flaky / caseTotal) * 100}%` }}
                  title={`${t("波动", "Flaky")}: ${flaky}`}
                />
              )}
              {failed > 0 && (
                <div
                  className="sb-seg sb-err"
                  style={{ width: `${(failed / caseTotal) * 100}%` }}
                  title={`${t("失败", "Fail")}: ${failed}`}
                />
              )}
              {skipped > 0 && (
                <div
                  className="sb-seg sb-skip"
                  style={{ width: `${(skipped / caseTotal) * 100}%` }}
                  title={`${t("跳过/待执行", "Skipped")}: ${skipped}`}
                />
              )}
            </div>
            <div className="viz-legend-row">
              <span>
                <i className="dot-swatch sb-ok" />
                {t(`通过 ${passed}`, `Pass ${passed}`)}
              </span>
              {warned > 0 && (
                <span>
                  <i className="dot-swatch sb-warn" />
                  {t(`警告 ${warned}`, `Warn ${warned}`)}
                </span>
              )}
              {flaky > 0 && (
                <span>
                  <i className="dot-swatch sb-flaky" />
                  {t(`波动 ${flaky}`, `Flaky ${flaky}`)}
                </span>
              )}
              {failed > 0 && (
                <span>
                  <i className="dot-swatch sb-err" />
                  {t(`失败 ${failed}`, `Fail ${failed}`)}
                </span>
              )}
              {skipped > 0 && (
                <span>
                  <i className="dot-swatch sb-skip" />
                  {t(`未完成 ${skipped}`, `Skip ${skipped}`)}
                </span>
              )}
            </div>
          </div>

          {/* 2. Latency Percentile Bars (P50 / P95 / P99) */}
          <div className="viz-block">
            <div className="row-between gap-sm mb-xs">
              <strong className="text-sm">
                <MetricTerm
                  term="TTFT"
                  label={t(
                    "首字延迟分位 (P50 / P95 / P99)",
                    "TTFT Percentiles",
                  )}
                />
              </strong>
              <span className="muted text-xs mono">
                {metrics.avgDecodeTps !== undefined
                  ? `${metrics.avgDecodeTps} tok/s`
                  : metrics.avgE2eTps !== undefined
                    ? `${metrics.avgE2eTps} E2E tok/s`
                    : "—"}
              </span>
            </div>
            {ttftP50 !== undefined ? (
              <div className="stack-xs">
                {(
                  [
                    ["P50", ttftP50],
                    ["P95", ttftP95],
                    ["P99", ttftP99],
                  ] as const
                )
                  .filter(([, v]) => v !== undefined)
                  .map(([lbl, val]) => {
                    const w = Math.max(
                      6,
                      Math.min(100, (val! / maxLatencyScale) * 100),
                    );
                    const color =
                      val! <= 3000
                        ? "var(--dot-ok)"
                        : val! <= 8000
                          ? "var(--dot-warn)"
                          : "var(--dot-err)";
                    return (
                      <div key={lbl} className="viz-lat-row">
                        <span
                          className="mono text-xs muted"
                          style={{ width: 28 }}
                        >
                          {lbl}
                        </span>
                        <div className="progress-track progress-track-sm flex-1">
                          <div
                            className="progress-fill"
                            style={{ width: `${w}%`, background: color }}
                          />
                        </div>
                        <span
                          className="mono text-xs fw-semibold text-right"
                          style={{ width: 58 }}
                        >
                          {formatDurationCompact(val!)}
                        </span>
                      </div>
                    );
                  })}
              </div>
            ) : (
              <div className="muted text-xs">
                {t("本次运行暂无首字延迟采样", "No TTFT samples in this run")}
              </div>
            )}
          </div>

          {/* 3. Token Composition Stacked Bar */}
          <div className="viz-block">
            <div className="row-between gap-sm mb-xs">
              <strong className="text-sm">
                <MetricTerm
                  term="KV"
                  label={t("Token 构成与缓存占比", "Token & Cache Mix")}
                />
              </strong>
              <span className="mono text-xs">
                {(
                  metrics.totalInputTokens + metrics.totalOutputTokens
                ).toLocaleString()}{" "}
                tok · ${metrics.totalEstimatedCostUsd.toFixed(4)}
              </span>
            </div>
            {hasTokens ? (
              <>
                <div className="stacked-bar">
                  {freshIn > 0 && (
                    <div
                      className="sb-seg sb-in"
                      style={{ width: `${(freshIn / tokenTotal) * 100}%` }}
                      title={`${t("常规输入", "Fresh Input")}: ${freshIn.toLocaleString()}`}
                    />
                  )}
                  {cachedRead > 0 && (
                    <div
                      className="sb-seg sb-ok"
                      style={{ width: `${(cachedRead / tokenTotal) * 100}%` }}
                      title={`${t("KV 缓存命中", "KV Cache Read")}: ${cachedRead.toLocaleString()}`}
                    />
                  )}
                  {reasoning > 0 && (
                    <div
                      className="sb-seg sb-flaky"
                      style={{ width: `${(reasoning / tokenTotal) * 100}%` }}
                      title={`${t("深度思考", "Reasoning")}: ${reasoning.toLocaleString()}`}
                    />
                  )}
                  {visibleOut > 0 && (
                    <div
                      className="sb-seg sb-out"
                      style={{ width: `${(visibleOut / tokenTotal) * 100}%` }}
                      title={`${t("正文输出", "Visible Output")}: ${visibleOut.toLocaleString()}`}
                    />
                  )}
                </div>
                <div className="viz-legend-row">
                  <span>
                    <i className="dot-swatch sb-in" />
                    {t("输入", "In")} {freshIn.toLocaleString()}
                  </span>
                  {cachedRead > 0 && (
                    <span>
                      <i className="dot-swatch sb-ok" />
                      {t("缓存命中", "KV")} {cachedRead.toLocaleString()}
                    </span>
                  )}
                  {reasoning > 0 && (
                    <span>
                      <i className="dot-swatch sb-flaky" />
                      {t("思考", "Think")} {reasoning.toLocaleString()}
                    </span>
                  )}
                  <span>
                    <i className="dot-swatch sb-out" />
                    {t("正文", "Out")} {visibleOut.toLocaleString()}
                  </span>
                </div>
              </>
            ) : (
              <div className="muted text-xs">
                {t("暂无 Token 用量上报", "No token usage reported")}
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}

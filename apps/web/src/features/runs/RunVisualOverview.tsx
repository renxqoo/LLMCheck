import React, { useMemo, useState } from "react";
import type { RunDetail, WireExchange } from "@llmcheck/spec";
import {
  formatDurationCompact,
  formatProtocolCompact,
  formatRubricName,
  formatStatus,
  formatVerdict,
  useI18n,
} from "../../shared/i18n/index.tsx";
import {
  Icons,
  LatencyPercentileBar,
  MetricTerm,
  ProtocolComparisonChart,
  type ComparisonBarSeriesItem,
  type StatusTone,
} from "../../shared/ui/index.ts";
import {
  buildRunDiagnosticHighlights,
  buildRunRecommendation,
} from "./runDiagnosisHelper.ts";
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
  size = 96,
}: {
  score: number;
  tested: boolean;
  grade: string;
  size?: number;
}) {
  const strokeWidth = 8;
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
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const vbW = 264;
  const vbH = 208;
  const cx = vbW / 2;
  const cy = vbH / 2;
  const maxR = 62;
  const levels = [33, 66, 100];

  const pointAt = (index: number, valuePct: number) => {
    const angle = -Math.PI / 2 + (index * 2 * Math.PI) / axes.length;
    const r = (Math.max(0, Math.min(100, valuePct)) / 100) * maxR;
    return {
      x: cx + r * Math.cos(angle),
      y: cy + r * Math.sin(angle),
    };
  };

  const labelPos = (index: number) => {
    const outer = pointAt(index, 100);
    if (index === 0) {
      return { x: cx, y: outer.y - 14, anchor: "middle" as const };
    }
    if (index === 3) {
      return { x: cx, y: outer.y + 16, anchor: "middle" as const };
    }
    if (index === 1 || index === 2) {
      return {
        x: outer.x + 11,
        y: outer.y + (index === 1 ? -1 : 3),
        anchor: "start" as const,
      };
    }
    return {
      x: outer.x - 11,
      y: outer.y + (index === 5 ? -1 : 3),
      anchor: "end" as const,
    };
  };

  const dataPoints = axes.map((axis, idx) =>
    pointAt(idx, axis.tested ? Math.max(8, axis.score) : 0),
  );
  const polygonStr = dataPoints
    .map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`)
    .join(" ");

  return (
    <svg
      width={236}
      height={186}
      viewBox={`0 0 ${vbW} ${vbH}`}
      className="radar-svg"
      role="img"
      aria-label="6-dimension scorecard radar"
      onMouseLeave={() => setHoverIdx(null)}
    >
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
            fill={lv === 100 ? "rgba(244, 246, 250, 0.5)" : "none"}
            stroke="var(--border)"
            strokeWidth={lv === 100 ? 1 : 0.75}
          />
        );
      })}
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
            strokeWidth={0.75}
            strokeDasharray={axis.tested ? undefined : "2 3"}
          />
        );
      })}
      <polygon
        points={polygonStr}
        fill="rgba(17, 19, 24, 0.08)"
        stroke="var(--ink)"
        strokeWidth={1.75}
        strokeLinejoin="round"
      />
      {axes.map((axis, idx) => {
        const pt = dataPoints[idx]!;
        const lbl = labelPos(idx);
        const isHovered = hoverIdx === idx;
        const dotColor = !axis.tested
          ? "var(--border-strong)"
          : axis.score >= 85
            ? "var(--dot-ok)"
            : axis.score >= 65
              ? "var(--dot-warn)"
              : "var(--dot-err)";
        return (
          <g
            key={axis.label}
            onMouseEnter={() => setHoverIdx(idx)}
            style={{ cursor: axis.tested ? "pointer" : "default" }}
          >
            {axis.tested && (
              <circle
                cx={pt.x}
                cy={pt.y}
                r={isHovered ? 5 : 3.8}
                fill={dotColor}
                stroke="var(--surface)"
                strokeWidth={1.75}
              >
                <title>
                  {axis.label}: {axis.score}/100 ({axis.passed}/{axis.total})
                </title>
              </circle>
            )}
            <text
              x={lbl.x}
              y={lbl.y}
              textAnchor={lbl.anchor}
              dominantBaseline="middle"
              fontSize="11"
              fontWeight={isHovered || axis.tested ? "600" : "400"}
              fill={
                isHovered
                  ? "var(--accent)"
                  : axis.tested
                    ? "var(--ink)"
                    : "var(--muted-subtle)"
              }
            >
              {axis.label}
              {isHovered && axis.tested ? ` ${axis.score}` : ""}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

/**
 * Unified Precision Executive Overview Sheet for a Run report:
 * 1. Top row: Radial Score Gauge + Verdict | Clean Diagnostic Findings (+ 1-click Fingerprint Forensics jump if flagged)
 * 2. Middle row: Adaptive Dimensions Radar/Bars | Case Outcomes & Semantic Token Mix
 * 3. Visual Analytics row (adaptive): Latency Percentile Distribution + Multi-Protocol Comparison Chart
 * 4. Bottom strip: 5 crisp telemetry readouts with MetricTerm guides
 */
export function RunVisualOverview({
  detail,
  wires = [],
  onOpenFingerprintTab,
}: {
  detail: RunDetail;
  wires?: WireExchange[];
  onOpenFingerprintTab?: () => void;
}) {
  const { locale, t } = useI18n();
  const axes = useMemo(
    () => buildScorecardAxes(detail, locale),
    [detail, locale],
  );
  const testedAxes = useMemo(() => axes.filter((a) => a.tested), [axes]);
  const untestedAxes = useMemo(() => axes.filter((a) => !a.tested), [axes]);
  const showRadar = testedAxes.length >= 3;

  const metrics = useMemo(
    () => computeEnrichedRunMetrics(detail, wires),
    [detail, wires],
  );
  const recommendation = useMemo(
    () => buildRunRecommendation(detail, locale),
    [detail, locale],
  );
  const findings = useMemo(
    () => buildRunDiagnosticHighlights(detail, wires, locale),
    [detail, wires, locale],
  );

  // Build protocol comparison bars when >= 2 protocols were executed
  const protocolCompareItems = useMemo((): ComparisonBarSeriesItem[] => {
    if (metrics.protocolBreakdown.length < 2) return [];
    return metrics.protocolBreakdown.map((p) => ({
      key: p.protocol,
      label: formatProtocolCompact(p.protocol, locale),
      subLabel: p.protocol,
      passed: p.passed,
      total: p.total,
      passRatePct: p.total > 0 ? (p.passed / p.total) * 100 : 0,
      ttftMs: p.ttftMs,
      tps: p.tps,
      cacheHitPct: p.cacheHitRatePct,
    }));
  }, [metrics.protocolBreakdown, locale]);

  // Fingerprint alert summary (surfaces forensics cleanly without dumping 2400px above tabs!)
  const flaggedFingerprints = useMemo(() => {
    return detail.fingerprintReports.filter(
      (fp) =>
        fp.verdict === "confirmed_tampered_or_substituted" ||
        fp.verdict === "suspicious",
    );
  }, [detail.fingerprintReports]);

  const ev = detail.evaluation;
  const testedOverall = ev ? true : detail.scorecard.grade !== "N/A";
  const heroScore = ev ? ev.customScore : detail.scorecard.overall;
  const heroGrade = ev
    ? ev.testSetName
      ? `${ev.testSetName}@v${ev.testSetVersion ?? 1}`
      : t("自定义方案", "Custom TestSet")
    : `${t("评级", "Grade")} ${detail.scorecard.grade}`;
  const evEvaluatedRules = ev
    ? ev.ruleResults.filter(
        (r) => r.status !== "skipped" && r.severity !== "info",
      ).length
    : 0;
  const evPassedRules = ev
    ? ev.ruleResults.filter((r) => r.status === "pass" && r.severity !== "info")
        .length
    : 0;

  // Case outcome distribution (aligned with EvaluationReport actionable pass rate)
  const caseDenom = Math.max(1, detail.caseTotal);
  const skippedCount = Math.max(
    0,
    detail.caseTotal -
      detail.casePassed -
      detail.caseWarned -
      detail.caseFlaky -
      detail.caseFailed,
  );
  const actionableCases = Math.max(0, detail.caseTotal - skippedCount);
  const passPct =
    actionableCases > 0
      ? Math.round(
          ((detail.casePassed + detail.caseFlaky) / actionableCases) * 100,
        )
      : 0;

  // Token breakdown
  const cachedRead = metrics.totalCacheReadTokens;
  const freshIn = Math.max(0, metrics.totalInputTokens - cachedRead);
  const reasoning = metrics.totalReasoningTokens;
  const visibleOut = Math.max(0, metrics.totalOutputTokens - reasoning);
  const tokenTotal = freshIn + cachedRead + visibleOut + reasoning;

  // Telemetry readouts
  const ttftP50 = metrics.ttftDistribution?.p50Ms;
  const ttftP95 = metrics.ttftDistribution?.p95Ms;
  const ttfcP50 = metrics.ttfcDistribution?.p50Ms;
  const tpsPrimary = metrics.avgDecodeTps ?? metrics.avgE2eTps;
  const ttftTone: StatusTone | undefined =
    ttftP50 === undefined
      ? undefined
      : ttftP50 <= 3000
        ? "ok"
        : ttftP50 <= 8000
          ? "warn"
          : "err";
  const tpsTone: StatusTone | undefined =
    tpsPrimary === undefined
      ? undefined
      : tpsPrimary >= 25
        ? "ok"
        : tpsPrimary >= 12
          ? "warn"
          : "err";
  const itlTone: StatusTone | undefined =
    metrics.itlP95Ms === undefined
      ? undefined
      : metrics.itlP95Ms <= 1500
        ? "ok"
        : metrics.itlP95Ms <= 3000
          ? "warn"
          : "err";
  const kvValue =
    metrics.cacheHitRatePct !== undefined
      ? `${metrics.cacheHitRatePct.toFixed(1)}%`
      : metrics.totalCacheCreationTokens > 0
        ? t("仅写入", "Write Only")
        : "0%";

  const showAnalyticsBand =
    protocolCompareItems.length >= 2 ||
    (metrics.ttftDistribution && metrics.ttftDistribution.count >= 2);

  return (
    <section className="exec-sheet">
      {/* Band 1: Score Gauge + Clean Typographic Findings */}
      <div className="exec-band-top">
        <div className="exec-score-col">
          <ScoreRingGauge
            score={heroScore}
            tested={testedOverall}
            grade={detail.scorecard.grade}
            size={92}
          />
          <div className="stack-xs min-w-0">
            <div className="row row-wrap gap-xs">
              <span className="pill pill-solid text-xs">{heroGrade}</span>
              <span
                className={
                  recommendation.tone === "ok"
                    ? "badge-alert-ok"
                    : recommendation.tone === "err"
                      ? "badge-alert-err"
                      : recommendation.tone === "warn"
                        ? "badge-alert-warn"
                        : "pill text-xs"
                }
              >
                {recommendation.label}
              </span>
            </div>
            <div className="text-xs muted">
              {ev
                ? t(
                    `达标规则 ${evPassedRules}/${evEvaluatedRules} · 硬门禁失败 ${ev.hardFailures} · 必过失败 ${ev.requiredCasesFailed}`,
                    `${evPassedRules}/${evEvaluatedRules} rules passed · ${ev.hardFailures} hard fail · ${ev.requiredCasesFailed} req fail`,
                  )
                : t(
                    `用例通过 ${detail.casePassed}/${detail.caseTotal} · 已评 ${testedAxes.length}/6 维度`,
                    `${detail.casePassed}/${detail.caseTotal} cases passed · ${testedAxes.length}/6 dims`,
                  )}
            </div>
            <div className="text-xs muted">
              {ev && detail.scorecard.grade !== "N/A"
                ? t(
                    `内置 6 维参考：评级 ${detail.scorecard.grade} (${detail.scorecard.overall}/100) · 用例 ${detail.casePassed}/${detail.caseTotal}`,
                    `Built-in 6-dim ref: Grade ${detail.scorecard.grade} (${detail.scorecard.overall}/100) · Cases ${detail.casePassed}/${detail.caseTotal}`,
                  )
                : `${formatRubricName(detail.rubricId, detail.rubricId, locale)} · ${formatStatus(detail.traceMode, locale)}`}
            </div>
          </div>
        </div>

        <div className="exec-findings-col">
          <div className="row-between gap-sm">
            <div className="exec-section-kicker m-0">
              {t("一分钟诊断结论", "1-Minute Diagnostic Summary")}
            </div>
            {detail.fingerprintReports.length > 0 &&
              flaggedFingerprints.length === 0 &&
              onOpenFingerprintTab && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={onOpenFingerprintTab}
                >
                  <Icons.Fingerprint size={12} />
                  <span>
                    {t("查看 7 引擎真伪取证", "View 7-Engine Forensics")}
                  </span>
                  <Icons.ArrowRight size={12} />
                </button>
              )}
          </div>
          {findings.length > 0 ? (
            <ul className="exec-finding-list">
              {findings.map((f) => (
                <li key={f.id} className="exec-finding-row">
                  <span
                    className={`status-dot ${f.tone} exec-finding-dot`}
                    aria-hidden="true"
                  />
                  <div className="min-w-0">
                    <span className="fw-semibold text-ink">{f.title}</span>
                    <span className="muted"> — {f.detail}</span>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <div className="muted text-sm">
              {t(
                "本次运行尚未生成可诊断结论，请在下方查看用例或抓包详情。",
                "No findings yet — inspect cases or wires below.",
              )}
            </div>
          )}

          {flaggedFingerprints.length > 0 && (
            <div className="exec-fp-callout">
              <div className="row row-wrap gap-xs min-w-0">
                <Icons.AlertTriangle size={14} className="shrink-0" />
                <strong>{t("疑似套壳/换模：", "Suspected Swap: ")}</strong>
                {flaggedFingerprints.map((fp) => {
                  const top1 = fp.topCandidates[0];
                  return (
                    <span
                      key={`${fp.claimedModel}-${fp.protocol}`}
                      className="mono text-xs"
                    >
                      {fp.claimedModel} (
                      {formatProtocolCompact(fp.protocol, locale)})
                      {top1
                        ? ` → ${top1.modelId} (${((top1.posteriorProbability ?? top1.similarity) * 100).toFixed(0)}%)`
                        : ` · ${formatVerdict(fp.verdict, locale)}`}
                    </span>
                  );
                })}
              </div>
              {onOpenFingerprintTab && (
                <button
                  type="button"
                  className="btn btn-danger btn-sm shrink-0"
                  onClick={onOpenFingerprintTab}
                >
                  <span>{t("查看 7 层证据", "Inspect 7 Layers")}</span>
                  <Icons.ArrowRight size={12} />
                </button>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Band 2: Adaptive Dimensions + Case & Token Composition */}
      <div className="exec-band-mid">
        {/* Left: Dimensions */}
        <div className="exec-mid-col">
          <div className="row-between gap-sm mb-sm">
            <span className="exec-section-kicker m-0">
              {showRadar
                ? t("维度雷达与评分", "Dimension Radar & Scores")
                : t("已测维度评分", "Evaluated Dimensions")}
            </span>
            <span className="text-xs muted mono">{testedAxes.length} / 6</span>
          </div>

          {testedAxes.length === 0 ? (
            <div className="muted text-xs">
              {t(
                "尚未完成可评分维度（任务运行中、已取消或全部用例跳过）。",
                "No scored dimensions yet.",
              )}
            </div>
          ) : (
            <div className={showRadar ? "exec-radar-wrap" : "stack-sm"}>
              {showRadar && <HexagonRadarChart axes={axes} />}
              <div className="exec-dim-list">
                {testedAxes.map((a) => {
                  const barColor =
                    a.score >= 85
                      ? "var(--dot-ok)"
                      : a.score >= 65
                        ? "var(--dot-warn)"
                        : "var(--dot-err)";
                  return (
                    <div key={a.label} className="exec-dim-item">
                      <div className="row-between gap-xs text-xs">
                        <span className="fw-medium">{a.label}</span>
                        <span className="mono">
                          <strong>{a.score}</strong>
                          <span className="muted">
                            {" "}
                            · {a.passed}/{a.total}
                          </span>
                        </span>
                      </div>
                      <div className="exec-thin-track">
                        <div
                          className="exec-thin-fill"
                          style={{
                            width: `${Math.max(3, a.score)}%`,
                            background: barColor,
                          }}
                        />
                      </div>
                    </div>
                  );
                })}
                {untestedAxes.length > 0 && (
                  <div className="text-xs text-subtle mt-2xs">
                    {t("未测维度：", "Not tested: ")}
                    {untestedAxes.map((a) => a.label).join(" · ")}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Right: Semantic Proportional Bars (Case Outcomes + Token Composition) */}
        <div className="exec-mid-col">
          <div className="stack-md">
            <div>
              <div className="row-between gap-sm mb-xs">
                <span className="exec-section-kicker m-0">
                  {t("用例通过率", "Case Outcomes")}
                </span>
                <span className="mono text-xs fw-semibold">
                  {passPct}% · {detail.casePassed + detail.caseFlaky}/
                  {actionableCases > 0 ? actionableCases : detail.caseTotal}
                </span>
              </div>
              <div className="exec-thin-stacked">
                {detail.casePassed > 0 && (
                  <div
                    className="sb-seg sb-ok"
                    style={{
                      width: `${(detail.casePassed / caseDenom) * 100}%`,
                    }}
                  />
                )}
                {detail.caseWarned > 0 && (
                  <div
                    className="sb-seg sb-warn"
                    style={{
                      width: `${(detail.caseWarned / caseDenom) * 100}%`,
                    }}
                  />
                )}
                {detail.caseFlaky > 0 && (
                  <div
                    className="sb-seg sb-flaky"
                    style={{
                      width: `${(detail.caseFlaky / caseDenom) * 100}%`,
                    }}
                  />
                )}
                {detail.caseFailed > 0 && (
                  <div
                    className="sb-seg sb-err"
                    style={{
                      width: `${(detail.caseFailed / caseDenom) * 100}%`,
                    }}
                  />
                )}
                {skippedCount > 0 && (
                  <div
                    className="sb-seg sb-skip"
                    style={{ width: `${(skippedCount / caseDenom) * 100}%` }}
                  />
                )}
              </div>
              <div className="viz-legend-row">
                <span>
                  <i className="dot-swatch sb-ok" />
                  {t(`通过 ${detail.casePassed}`, `Pass ${detail.casePassed}`)}
                </span>
                {detail.caseFailed > 0 && (
                  <span>
                    <i className="dot-swatch sb-err" />
                    {t(
                      `失败 ${detail.caseFailed}`,
                      `Fail ${detail.caseFailed}`,
                    )}
                  </span>
                )}
                {detail.caseWarned > 0 && (
                  <span>
                    <i className="dot-swatch sb-warn" />
                    {t(
                      `警告 ${detail.caseWarned}`,
                      `Warn ${detail.caseWarned}`,
                    )}
                  </span>
                )}
                {detail.caseFlaky > 0 && (
                  <span>
                    <i className="dot-swatch sb-flaky" />
                    {t(`波动 ${detail.caseFlaky}`, `Flaky ${detail.caseFlaky}`)}
                  </span>
                )}
                {skippedCount > 0 && (
                  <span>
                    <i className="dot-swatch sb-skip" />
                    {t(`跳过 ${skippedCount}`, `Skip ${skippedCount}`)}
                  </span>
                )}
              </div>
            </div>

            <div>
              <div className="row-between gap-sm mb-xs">
                <span className="exec-section-kicker m-0">
                  {t("Token 与缓存构成", "Tokens & Cache Mix")}
                </span>
                <span className="mono text-xs muted">
                  {tokenTotal.toLocaleString()} tok
                </span>
              </div>
              {tokenTotal > 0 ? (
                <>
                  <div className="exec-thin-stacked">
                    {freshIn > 0 && (
                      <div
                        className="sb-seg"
                        style={{
                          width: `${(freshIn / tokenTotal) * 100}%`,
                          background: "var(--viz-ttfb)",
                        }}
                      />
                    )}
                    {cachedRead > 0 && (
                      <div
                        className={`sb-seg ${metrics.fakeCacheSuspected ? "sb-err" : "sb-ok"}`}
                        style={{ width: `${(cachedRead / tokenTotal) * 100}%` }}
                      />
                    )}
                    {reasoning > 0 && (
                      <div
                        className="sb-seg"
                        style={{
                          width: `${(reasoning / tokenTotal) * 100}%`,
                          background: "var(--viz-think)",
                        }}
                      />
                    )}
                    {visibleOut > 0 && (
                      <div
                        className="sb-seg"
                        style={{
                          width: `${(visibleOut / tokenTotal) * 100}%`,
                          background: "var(--viz-decode)",
                        }}
                      />
                    )}
                  </div>
                  <div className="viz-legend-row">
                    <span>
                      <i
                        className="dot-swatch"
                        style={{ background: "var(--viz-ttfb)" }}
                      />
                      {t("输入", "In")} {freshIn.toLocaleString()}
                    </span>
                    {cachedRead > 0 && (
                      <span>
                        <i
                          className={`dot-swatch ${metrics.fakeCacheSuspected ? "sb-err" : "sb-ok"}`}
                        />
                        {metrics.fakeCacheSuspected
                          ? (metrics.cacheHitRatePct ?? 0) > 0
                            ? t("KV 报读(含伪)", "KV (incl. fake)")
                            : t("疑似伪缓存", "Fake KV")
                          : t("KV 缓存", "KV")}{" "}
                        {cachedRead.toLocaleString()}
                      </span>
                    )}
                    {reasoning > 0 && (
                      <span>
                        <i
                          className="dot-swatch"
                          style={{ background: "var(--viz-think)" }}
                        />
                        {t("思考", "Think")} {reasoning.toLocaleString()}
                      </span>
                    )}
                    <span>
                      <i
                        className="dot-swatch"
                        style={{ background: "var(--viz-decode)" }}
                      />
                      {t("正文", "Out")} {visibleOut.toLocaleString()}
                    </span>
                  </div>
                </>
              ) : (
                <div className="muted text-xs">
                  {t("暂无 Token 上报", "No token usage")}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Band 2.5: Visual Analytics (Protocol Comparison + Latency Percentile Range) */}
      {showAnalyticsBand && (
        <div className="exec-band-viz">
          {metrics.ttftDistribution && metrics.ttftDistribution.count >= 2 && (
            <LatencyPercentileBar
              label={t(
                "首字延迟分布 (TTFT Min / P50 / P95 / Max)",
                "First-Token Latency Distribution (TTFT)",
              )}
              distribution={metrics.ttftDistribution}
              thresholdMs={detail.rubricApplied?.thresholds.maxP95TtftMs}
              locale={locale}
            />
          )}
          {protocolCompareItems.length >= 2 && (
            <ProtocolComparisonChart
              title={t(
                "多协议横向性能对比",
                "Cross-Protocol Performance Comparison",
              )}
              items={protocolCompareItems}
              locale={locale}
            />
          )}
        </div>
      )}

      {/* Band 3: Hairline 5-Metric Instrument Strip */}
      <div className="exec-metric-strip">
        <div className="exec-metric-cell">
          <div className="exec-metric-head">
            <MetricTerm term="TTFT" label={t("首字延迟", "TTFT P50")} />
            {ttftTone && <span className={`status-dot ${ttftTone}`} />}
          </div>
          <div className="exec-metric-val mono">
            {ttftP50 !== undefined ? formatDurationCompact(ttftP50) : "—"}
          </div>
          <div className="exec-metric-sub mono">
            {ttftP95 !== undefined
              ? `P95 ${formatDurationCompact(ttftP95)}${ttfcP50 !== undefined ? ` · TTFC ${formatDurationCompact(ttfcP50)}` : ""}`
              : t("无首字采样", "No samples")}
          </div>
        </div>

        <div className="exec-metric-cell">
          <div className="exec-metric-head">
            <MetricTerm term="TPS" label={t("解码速度", "Decode TPS")} />
            {tpsTone && <span className={`status-dot ${tpsTone}`} />}
          </div>
          <div className="exec-metric-val mono">
            {tpsPrimary !== undefined ? `${tpsPrimary} tok/s` : "—"}
          </div>
          <div className="exec-metric-sub mono">
            {metrics.avgTpotMs !== undefined
              ? `TPOT ${Math.round(metrics.avgTpotMs)}ms/tok`
              : metrics.avgE2eTps !== undefined
                ? `E2E ${metrics.avgE2eTps} tok/s`
                : "—"}
          </div>
        </div>

        <div className="exec-metric-cell">
          <div className="exec-metric-head">
            <MetricTerm term="ITL" label={t("流式抖动", "Stream Jitter")} />
            {itlTone && <span className={`status-dot ${itlTone}`} />}
          </div>
          <div className="exec-metric-val mono">
            {metrics.itlP95Ms !== undefined
              ? formatDurationCompact(metrics.itlP95Ms)
              : "—"}
          </div>
          <div className="exec-metric-sub">
            {metrics.totalStallCount > 0
              ? t(
                  `卡顿 ${metrics.totalStallCount} 次 (${formatDurationCompact(metrics.totalStallMs)})`,
                  `${metrics.totalStallCount} stalls (${formatDurationCompact(metrics.totalStallMs)})`,
                )
              : metrics.avgPrefillTps !== undefined
                ? t(
                    `预填充 ${metrics.avgPrefillTps} tok/s`,
                    `Prefill ${metrics.avgPrefillTps} tok/s`,
                  )
                : t("无卡顿", "Smooth")}
          </div>
        </div>

        <div className="exec-metric-cell">
          <div className="exec-metric-head">
            <MetricTerm term="KV" label={t("KV 缓存", "KV Cache")} />
            {metrics.fakeCacheSuspected ? (
              <span className="status-dot err" />
            ) : (
              metrics.cacheHitRatePct !== undefined &&
              metrics.cacheHitRatePct >= 10 && (
                <span className="status-dot ok" />
              )
            )}
          </div>
          <div className="exec-metric-val mono">{kvValue}</div>
          <div
            className="exec-metric-sub"
            title={
              metrics.fakeCacheSuspected
                ? t(
                    `疑似伪缓存 · 省 ${metrics.cacheSavingsPct ?? 0}% · 报读 ${metrics.totalCacheReadTokens.toLocaleString()}`,
                    `Suspected fake cache · -${metrics.cacheSavingsPct ?? 0}% · read ${metrics.totalCacheReadTokens.toLocaleString()}`,
                  )
                : undefined
            }
          >
            {metrics.fakeCacheSuspected
              ? t(
                  `疑似伪缓存 · 省 ${metrics.cacheSavingsPct ?? 0}% · 报读 ${metrics.totalCacheReadTokens.toLocaleString()}`,
                  `Suspected fake · -${metrics.cacheSavingsPct ?? 0}% · read ${metrics.totalCacheReadTokens.toLocaleString()}`,
                )
              : metrics.totalCacheReadTokens > 0
                ? t(
                    `读 ${metrics.totalCacheReadTokens.toLocaleString()} · 省 ${metrics.cacheSavingsPct ?? 0}%`,
                    `Read ${metrics.totalCacheReadTokens.toLocaleString()} · -${metrics.cacheSavingsPct ?? 0}%`,
                  )
                : t("未触发命中", "No cache hit")}
          </div>
        </div>

        <div className="exec-metric-cell">
          <div className="exec-metric-head">
            <MetricTerm term="COST" label={t("估算费用", "Est. Spend")} />
          </div>
          <div className="exec-metric-val mono">
            ${metrics.totalEstimatedCostUsd.toFixed(4)}
          </div>
          <div className="exec-metric-sub mono">
            {metrics.effectiveUsdPer1MOutput !== undefined
              ? `$${metrics.effectiveUsdPer1MOutput}/1M${metrics.tpsPerUsd ? ` · ${metrics.tpsPerUsd} TPS/$` : ""}`
              : `${metrics.totalInputTokens.toLocaleString()} / ${metrics.totalOutputTokens.toLocaleString()}`}
          </div>
        </div>
      </div>
    </section>
  );
}

import React, { useMemo } from "react";
import type { RunDetail, WireExchange } from "@llmcheck/spec";
import {
  formatDurationCompact,
  formatRubricName,
  formatStatus,
  useI18n,
} from "../../shared/i18n/index.tsx";
import { MetricTerm, type StatusTone } from "../../shared/ui/index.ts";
import { computeEnrichedRunMetrics } from "./runMetricsHelper.ts";

function HealthTile({
  label,
  value,
  sub,
  tone,
}: {
  label: React.ReactNode;
  value: React.ReactNode;
  sub?: React.ReactNode;
  tone?: StatusTone;
}) {
  return (
    <div className="inset-tile">
      <div className="inset-tile-head">
        <div className="inset-tile-label">{label}</div>
        {tone && <span className={`status-dot ${tone}`} aria-hidden="true" />}
      </div>
      <div className="inset-tile-value">{value}</div>
      {sub !== undefined && <div className="inset-tile-sub">{sub}</div>}
    </div>
  );
}

export function RunSummaryStrip({
  detail,
  wires = [],
}: {
  detail: RunDetail;
  wires?: WireExchange[];
}) {
  const { locale, t } = useI18n();
  const m = useMemo(
    () => computeEnrichedRunMetrics(detail, wires),
    [detail, wires],
  );

  const errorEntries = Object.entries(m.errorBreakdown).filter(
    ([, n]) => n > 0,
  );

  const kvValue =
    m.cacheHitRatePct !== undefined
      ? `${m.cacheHitRatePct.toFixed(1)}%`
      : m.totalCacheCreationTokens > 0
        ? t("仅写入", "Write Only")
        : "0%";

  const kvSub =
    m.totalCacheReadTokens > 0
      ? t(
          `读 ${m.totalCacheReadTokens.toLocaleString()}${m.totalCacheCreationTokens > 0 ? ` · 写 ${m.totalCacheCreationTokens.toLocaleString()}` : ""} · 省 ${m.cacheSavingsPct ?? 0}%${m.cacheSpeedupRatio ? ` · 加速 ${m.cacheSpeedupRatio}x` : ""}`,
          `Read ${m.totalCacheReadTokens.toLocaleString()}${m.totalCacheCreationTokens > 0 ? ` · Write ${m.totalCacheCreationTokens.toLocaleString()}` : ""} · Save ${m.cacheSavingsPct ?? 0}%${m.cacheSpeedupRatio ? ` · ${m.cacheSpeedupRatio}x` : ""}`,
        )
      : m.totalCacheCreationTokens > 0
        ? t(
            `缓存写入 ${m.totalCacheCreationTokens.toLocaleString()} token（未触发热读）`,
            `Wrote ${m.totalCacheCreationTokens.toLocaleString()} tok (no warm read)`,
          )
        : t("未检测到 KV 缓存命中", "No KV cache hits observed");

  const tpsPrimary = m.avgDecodeTps ?? m.avgE2eTps;
  const tpsLabel =
    m.avgDecodeTps !== undefined
      ? t("解码输出速度", "Decode Throughput")
      : t("端到端输出速度", "E2E Throughput");
  const tpsSubParts: string[] = [];
  if (m.avgDecodeTps !== undefined && m.avgE2eTps !== undefined) {
    tpsSubParts.push(
      t(`端到端 ${m.avgE2eTps} token/秒`, `E2E ${m.avgE2eTps} tok/s`),
    );
  }
  if (m.avgTpotMs !== undefined) {
    tpsSubParts.push(`TPOT ${Math.round(m.avgTpotMs)}ms/tok`);
  }
  const tpsSub =
    tpsSubParts.join(" · ") ||
    t("按有效输出 token 统计", "Measured over valid output tokens");

  const ttftP50 = m.ttftDistribution?.p50Ms;
  const ttftSubParts: string[] = [];
  if (m.ttftDistribution && m.ttftDistribution.p99Ms !== undefined) {
    ttftSubParts.push(`P99 ${formatDurationCompact(m.ttftDistribution.p99Ms)}`);
  }
  if (m.ttfcDistribution && m.ttfcDistribution.p50Ms !== undefined) {
    ttftSubParts.push(
      `TTFC P50 ${formatDurationCompact(m.ttfcDistribution.p50Ms)}`,
    );
  }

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
    m.itlP95Ms === undefined
      ? undefined
      : m.itlP95Ms <= 1500
        ? "ok"
        : m.itlP95Ms <= 3000
          ? "warn"
          : "err";
  const outcomeTone: StatusTone =
    detail.status === "running"
      ? "warn"
      : detail.caseFailed > 0
        ? "err"
        : detail.caseWarned > 0
          ? "warn"
          : detail.casePassed > 0
            ? "ok"
            : "neutral";

  return (
    <section className="card card-compact stack-sm">
      <div className="inset-grid-4">
        <HealthTile
          label={t("评分标准与抓包", "Rubric & Trace")}
          value={formatRubricName(detail.rubricId, detail.rubricId, locale)}
          sub={`v${detail.rubricVersion} · ${formatStatus(detail.traceMode, locale)}`}
        />
        <HealthTile
          label={t("用例结果", "Case Outcomes")}
          value={`${detail.casePassed}/${detail.caseTotal}`}
          tone={outcomeTone}
          sub={
            errorEntries.length > 0
              ? errorEntries.map(([k, v]) => `${k}:${v}`).join(" · ")
              : t(
                  `${detail.caseFlaky} 波动 · ${detail.caseWarned} 警告 · ${detail.caseFailed} 失败`,
                  `${detail.caseFlaky} flaky · ${detail.caseWarned} warn · ${detail.caseFailed} fail`,
                )
          }
        />
        <HealthTile
          label={
            <MetricTerm
              term="TTFT"
              label={t("首字延迟 P50 / P95", "TTFT P50 / P95")}
            />
          }
          value={
            m.ttftDistribution && m.ttftDistribution.count > 0
              ? `${m.ttftDistribution.p50Ms !== undefined ? formatDurationCompact(m.ttftDistribution.p50Ms) : "—"} / ${m.ttftDistribution.p95Ms !== undefined ? formatDurationCompact(m.ttftDistribution.p95Ms) : "—"}`
              : "—"
          }
          tone={ttftTone}
          sub={
            ttftSubParts.length > 0
              ? ttftSubParts.join(" · ")
              : t("无 TTFT 采样", "No TTFT samples")
          }
        />
        <HealthTile
          label={
            <MetricTerm
              term="COST"
              label={t("估算费用与单价", "Estimated Spend")}
            />
          }
          value={`$${m.totalEstimatedCostUsd.toFixed(4)}`}
          sub={(() => {
            const parts: string[] = [];
            if (m.effectiveUsdPer1MOutput !== undefined) {
              parts.push(
                t(
                  `$${m.effectiveUsdPer1MOutput}/百万输出${m.tpsPerUsd ? ` · ${m.tpsPerUsd} TPS/$` : ""}`,
                  `$${m.effectiveUsdPer1MOutput}/1M out${m.tpsPerUsd ? ` · ${m.tpsPerUsd} TPS/$` : ""}`,
                ),
              );
            } else {
              parts.push(
                `${(m.totalInputTokens + m.totalOutputTokens).toLocaleString()} ${t("token", "tok")}`,
              );
            }
            if (m.judgeCostUsd && m.judgeCostUsd > 0) {
              parts.push(
                t(
                  `裁判 $${m.judgeCostUsd.toFixed(4)}`,
                  `Judge $${m.judgeCostUsd.toFixed(4)}`,
                ),
              );
            }
            if (m.pricingMultiplier) {
              parts.push(`${m.pricingMultiplier}x`);
            }
            if (m.localEstimatedCostUsd && m.localEstimatedCostUsd > 0) {
              parts.push(t("含本地兜底", "incl. local est."));
            }
            if (m.fallbackPricingModels && m.fallbackPricingModels.length > 0) {
              parts.push(t("含默认价兜底", "fallback pricing"));
            }
            return parts.join(" · ");
          })()}
        />
      </div>

      <div className="inset-grid-4">
        <HealthTile
          label={
            <MetricTerm
              term="KV"
              label={t("KV 缓存命中率", "KV Cache Hit Rate")}
            />
          }
          value={kvValue}
          tone={
            m.fakeCacheSuspected
              ? "err"
              : m.cacheHitRatePct !== undefined && m.cacheHitRatePct >= 20
                ? "ok"
                : undefined
          }
          sub={
            m.fakeCacheSuspected
              ? t(
                  `疑似伪缓存 · 省 ${m.cacheSavingsPct ?? 0}% · 报读 ${m.totalCacheReadTokens.toLocaleString()}`,
                  `Suspected fake · Save ${m.cacheSavingsPct ?? 0}% · read ${m.totalCacheReadTokens.toLocaleString()}`,
                )
              : kvSub
          }
        />
        <HealthTile
          label={<MetricTerm term="TPS" label={tpsLabel} />}
          value={
            tpsPrimary !== undefined
              ? `${tpsPrimary} ${t("token/秒", "tok/s")}`
              : "—"
          }
          tone={tpsTone}
          sub={tpsSub}
        />
        <HealthTile
          label={
            <MetricTerm
              term="ITL"
              label={t("预填充与流式抖动", "Prefill & Stream Jitter")}
            />
          }
          value={
            m.avgPrefillTps !== undefined
              ? `${m.avgPrefillTps} ${t("token/秒", "tok/s")}`
              : m.itlP95Ms !== undefined
                ? `ITL P95 ${formatDurationCompact(m.itlP95Ms)}`
                : "—"
          }
          tone={itlTone}
          sub={
            m.itlP95Ms !== undefined
              ? t(
                  `ITL P95 ${formatDurationCompact(m.itlP95Ms)} · 卡顿 ${m.totalStallCount} 次 (${formatDurationCompact(m.totalStallMs)})`,
                  `ITL P95 ${formatDurationCompact(m.itlP95Ms)} · ${m.totalStallCount} stalls (${formatDurationCompact(m.totalStallMs)})`,
                )
              : t("输入预填充吞吐速度", "Prompt prefill throughput")
          }
        />
        <HealthTile
          label={t("Token 构成与思考占比", "Tokens & Reasoning")}
          value={`${m.totalInputTokens.toLocaleString()} / ${m.totalOutputTokens.toLocaleString()}`}
          sub={
            m.totalReasoningTokens > 0
              ? t(
                  `思考 ${m.totalReasoningTokens.toLocaleString()} token（占输出 ${m.reasoningSharePct ?? 0}%）`,
                  `Reasoning ${m.totalReasoningTokens.toLocaleString()} tok (${m.reasoningSharePct ?? 0}% of out)`,
                )
              : t("总输入 / 总输出 token", "Total input / output tokens")
          }
        />
      </div>
    </section>
  );
}

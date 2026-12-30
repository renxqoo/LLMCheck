import {
  computeLatencyDistribution,
  effectiveInputTokens,
} from "@llmcheck/protocols";
import type {
  CaseResult,
  EconomicsMetrics,
  LatencyDistribution,
} from "@llmcheck/spec";
import type { BudgetSnapshot } from "../budget.ts";

export interface RunSummaryMetrics {
  readonly ttftDistribution?: LatencyDistribution;
  readonly ttfcDistribution?: LatencyDistribution;
  readonly economics: EconomicsMetrics;
  readonly errorBreakdown: Record<string, number>;
}

function meanRounded(
  values: readonly number[],
  digits = 2,
): number | undefined {
  if (values.length === 0) return undefined;
  const factor = 10 ** digits;
  return (
    Math.round((values.reduce((a, b) => a + b, 0) / values.length) * factor) /
    factor
  );
}

export interface JudgeCostBreakdown {
  readonly costUsd: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export function computeRunSummaryMetrics(
  caseResults: readonly CaseResult[],
  budgetSnap: BudgetSnapshot,
  judge?: JudgeCostBreakdown,
): RunSummaryMetrics {
  const ttfts: number[] = [];
  const ttfcs: number[] = [];
  const decodeTpsList: number[] = [];
  const e2eTpsList: number[] = [];
  const prefillTpsList: number[] = [];
  const tpotList: number[] = [];
  const cacheSpeedupList: number[] = [];
  const errorBreakdown: Record<string, number> = {};

  let totalEffectiveInput = 0;
  let totalCacheReadTokens = 0;
  let verifiedCacheReadTokens = 0;
  let totalCacheCreationTokens = 0;
  let totalReasoningTokens = 0;

  for (const c of caseResults) {
    const fakeCache = Boolean(
      c.usageAudit?.anomalies?.some((a) => /fake|fabricated.*cache/i.test(a)),
    );
    if (c.ttftMs !== undefined) ttfts.push(c.ttftMs);
    else if (c.waterfall?.ttftMs !== undefined) ttfts.push(c.waterfall.ttftMs);
    if (c.waterfall?.ttfcMs !== undefined) ttfcs.push(c.waterfall.ttfcMs);
    const dtps = c.waterfall?.decodeTps ?? c.tps;
    if (dtps !== undefined && dtps > 0) decodeTpsList.push(dtps);
    if (c.waterfall?.e2eTps !== undefined && c.waterfall.e2eTps > 0) {
      e2eTpsList.push(c.waterfall.e2eTps);
    }
    if (c.waterfall?.prefillTps !== undefined && c.waterfall.prefillTps > 0) {
      prefillTpsList.push(c.waterfall.prefillTps);
    }
    if (c.waterfall?.tpotMs !== undefined && c.waterfall.tpotMs > 0) {
      tpotList.push(c.waterfall.tpotMs);
    }
    if (c.usage) {
      const effIn = effectiveInputTokens(c.usage, c.protocol);
      const cacheRead = Math.max(0, c.usage.cacheReadInputTokens ?? 0);
      totalEffectiveInput += effIn;
      totalCacheReadTokens += cacheRead;
      if (!fakeCache) {
        verifiedCacheReadTokens += cacheRead;
      }
      totalCacheCreationTokens += Math.max(
        0,
        c.usage.cacheCreationInputTokens ?? 0,
      );
      totalReasoningTokens += Math.max(0, c.usage.reasoningTokens ?? 0);
    }
    if (
      !fakeCache &&
      c.usageAudit?.cacheReadObserved !== false &&
      c.usageAudit?.cacheSpeedupRatio &&
      c.usageAudit.cacheSpeedupRatio > 0
    ) {
      cacheSpeedupList.push(c.usageAudit.cacheSpeedupRatio);
    }
    for (const d of c.diagnostics ?? []) {
      errorBreakdown[d.category] = (errorBreakdown[d.category] ?? 0) + 1;
    }
    const stabilityErrs = c.metrics.errorBreakdown as
      Record<string, number> | undefined;
    if (stabilityErrs && typeof stabilityErrs === "object") {
      for (const [k, v] of Object.entries(stabilityErrs)) {
        if (typeof v === "number" && v > 0) {
          errorBreakdown[k] = (errorBreakdown[k] ?? 0) + v;
        }
      }
    }
  }

  const ttftDistribution =
    ttfts.length > 0 ? computeLatencyDistribution(ttfts) : undefined;
  const ttfcDistribution =
    ttfcs.length > 0 ? computeLatencyDistribution(ttfcs) : undefined;

  const avgDecodeTps = meanRounded(decodeTpsList, 2);
  const avgE2eTps = meanRounded(e2eTpsList, 2);
  const avgPrefillTps = meanRounded(prefillTpsList, 2);
  const avgTpotMs = meanRounded(tpotList, 2);

  const judgeCostUsd = judge?.costUsd ?? 0;
  const judgeInputTokens = judge?.inputTokens ?? 0;
  const judgeOutputTokens = judge?.outputTokens ?? 0;
  const validOutputTokens = Math.max(
    0,
    budgetSnap.totalOutputTokens - judgeOutputTokens,
  );
  const auditedCostUsd = Math.max(
    0,
    budgetSnap.estimatedCostUsd - judgeCostUsd,
  );
  const effectiveUsdPer1MOutput =
    validOutputTokens > 0
      ? Math.round((auditedCostUsd / validOutputTokens) * 1_000_000 * 100) / 100
      : undefined;
  const primaryTps = avgDecodeTps ?? avgE2eTps;
  const tpsPerUsd =
    primaryTps !== undefined &&
    effectiveUsdPer1MOutput !== undefined &&
    effectiveUsdPer1MOutput > 0
      ? Math.round((primaryTps / effectiveUsdPer1MOutput) * 100) / 100
      : undefined;

  const candidateBudgetInput = Math.max(
    0,
    budgetSnap.totalInputTokens - judgeInputTokens,
  );
  const totalInput = Math.max(totalEffectiveInput, candidateBudgetInput);
  const cacheHitRatePct =
    totalCacheReadTokens > 0 && totalInput > 0
      ? Math.min(
          100,
          Math.round((totalCacheReadTokens / totalInput) * 1000) / 10,
        )
      : undefined;
  const verifiedHitRatePct =
    verifiedCacheReadTokens > 0 && totalInput > 0
      ? Math.min(
          100,
          Math.round((verifiedCacheReadTokens / totalInput) * 1000) / 10,
        )
      : 0;
  const cacheSavingsPct =
    verifiedHitRatePct > 0
      ? Math.min(90, Math.round(verifiedHitRatePct * 0.9 * 10) / 10)
      : totalCacheReadTokens > 0
        ? 0
        : undefined;
  const cacheSpeedupRatio = meanRounded(cacheSpeedupList, 2);

  const economics: EconomicsMetrics = {
    totalEstimatedCostUsd: budgetSnap.estimatedCostUsd,
    ...(judgeCostUsd > 0
      ? { judgeCostUsd: Math.round(judgeCostUsd * 1_000_000) / 1_000_000 }
      : {}),
    validOutputTokens,
    totalInputTokens: totalInput > 0 ? totalInput : undefined,
    totalCacheReadTokens:
      totalCacheReadTokens > 0 ? totalCacheReadTokens : undefined,
    totalCacheCreationTokens:
      totalCacheCreationTokens > 0 ? totalCacheCreationTokens : undefined,
    totalReasoningTokens:
      totalReasoningTokens > 0 ? totalReasoningTokens : undefined,
    effectiveUsdPer1MOutput,
    avgDecodeTps,
    avgE2eTps,
    avgPrefillTps,
    avgTpotMs,
    tpsPerUsd,
    cacheHitRatePct,
    cacheSavingsPct,
    cacheSpeedupRatio,
  };

  return { ttftDistribution, ttfcDistribution, economics, errorBreakdown };
}

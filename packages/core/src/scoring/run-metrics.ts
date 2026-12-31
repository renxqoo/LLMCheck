import {
  computeVerifiedCacheSavingsPct,
  type CacheSavingsEntry,
  type PricingContext,
} from "@llmcheck/protocols";
import {
  computeLatencyDistribution,
  effectiveInputTokens,
  effectiveOutputTokens,
  isFakeCacheAnomalies,
  type CaseResult,
  type EconomicsMetrics,
  type LatencyDistribution,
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

function round6(v: number): number {
  return Math.round(v * 1_000_000) / 1_000_000;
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
  pricingContext?: PricingContext,
): RunSummaryMetrics {
  const ttfts: number[] = [];
  const ttfcs: number[] = [];
  const decodeTpsList: number[] = [];
  const e2eTpsList: number[] = [];
  const prefillTpsList: number[] = [];
  const tpotList: number[] = [];
  const cacheSpeedupList: number[] = [];
  const errorBreakdown: Record<string, number> = {};
  const cacheEntries: CacheSavingsEntry[] = [];

  let totalEffectiveInput = 0;
  let totalCacheReadTokens = 0;
  let verifiedCacheReadTokens = 0;
  let totalCacheCreationTokens = 0;
  let totalReasoningTokens = 0;
  let validCaseOutputTokens = 0;
  let validCaseCount = 0;
  let hasFailedOrNegativeCase = false;

  for (const c of caseResults) {
    const fakeCache = isFakeCacheAnomalies(c.usageAudit?.anomalies);
    const isValidOutputCase =
      c.status !== "failed" &&
      c.status !== "error" &&
      c.status !== "skipped" &&
      c.suiteId !== "negative";
    if (isValidOutputCase) {
      validCaseCount += 1;
    } else if (c.status !== "skipped") {
      hasFailedOrNegativeCase = true;
    }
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
      const effOut = effectiveOutputTokens(c.usage, c.protocol);
      const cacheRead = Math.max(0, c.usage.cacheReadInputTokens ?? 0);
      const cacheCreate = Math.max(0, c.usage.cacheCreationInputTokens ?? 0);
      totalEffectiveInput += effIn;
      totalCacheReadTokens += cacheRead;
      if (!fakeCache) {
        verifiedCacheReadTokens += cacheRead;
      }
      totalCacheCreationTokens += cacheCreate;
      totalReasoningTokens += Math.max(0, c.usage.reasoningTokens ?? 0);
      if (isValidOutputCase) {
        validCaseOutputTokens += effOut;
      }
      if (effIn > 0 || cacheRead > 0) {
        cacheEntries.push({
          model: c.model,
          protocol: c.protocol,
          effectiveInputTokens: effIn,
          verifiedCacheReadTokens: fakeCache ? 0 : cacheRead,
          reportedCacheReadTokens: cacheRead,
          cacheCreationTokens: cacheCreate,
        });
      }
    }
    if (
      !fakeCache &&
      c.usageAudit?.cacheReadObserved !== false &&
      c.usageAudit?.cacheSpeedupRatio &&
      c.usageAudit.cacheSpeedupRatio > 0
    ) {
      cacheSpeedupList.push(c.usageAudit.cacheSpeedupRatio);
    }
    const stabilityErrs = c.metrics.errorBreakdown as
      Record<string, number> | undefined;
    const hasAuthoritativeBreakdown =
      stabilityErrs !== undefined &&
      stabilityErrs !== null &&
      typeof stabilityErrs === "object" &&
      Object.values(stabilityErrs).some((v) => typeof v === "number" && v > 0);
    if (hasAuthoritativeBreakdown) {
      for (const [k, v] of Object.entries(stabilityErrs)) {
        if (typeof v === "number" && v > 0) {
          errorBreakdown[k] = (errorBreakdown[k] ?? 0) + v;
        }
      }
    } else {
      for (const d of c.diagnostics ?? []) {
        errorBreakdown[d.category] = (errorBreakdown[d.category] ?? 0) + 1;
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

  const judgeCostUsd = round6(Math.max(0, judge?.costUsd ?? 0));
  const judgeInputTokens = Math.max(0, Math.round(judge?.inputTokens ?? 0));
  const judgeOutputTokens = Math.max(0, Math.round(judge?.outputTokens ?? 0));
  const targetOutputTokens = Math.max(
    0,
    budgetSnap.totalOutputTokens - judgeOutputTokens,
  );
  // Measure `validOutputTokens` over valid (non-failed/non-error/non-negative) cases;
  // fall back to `targetOutputTokens` only when no cases were supplied or when valid cases
  // relied purely on local-fallback metering (upstream omitted usage).
  const validOutputTokens =
    caseResults.length === 0
      ? targetOutputTokens
      : validCaseCount === 0
        ? 0
        : validCaseOutputTokens > 0 || hasFailedOrNegativeCase
          ? validCaseOutputTokens
          : targetOutputTokens;
  const targetCostUsd = round6(
    Math.max(0, budgetSnap.estimatedCostUsd - judgeCostUsd),
  );
  const effectiveUsdPer1MOutput =
    validOutputTokens > 0
      ? Math.round((targetCostUsd / validOutputTokens) * 1_000_000 * 100) / 100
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
  if (candidateBudgetInput > totalEffectiveInput && caseResults.length > 0) {
    const excessInput = candidateBudgetInput - totalEffectiveInput;
    const distinctModels = new Set(caseResults.map((c) => c.model));
    if (distinctModels.size === 1) {
      cacheEntries.push({
        model: caseResults[0]!.model,
        protocol: caseResults[0]!.protocol,
        effectiveInputTokens: excessInput,
        verifiedCacheReadTokens: 0,
        reportedCacheReadTokens: 0,
      });
    } else if (totalEffectiveInput > 0) {
      // Distribute unattributed retry/local-fallback tokens proportionally across observed models
      const modelInputShare = new Map<string, number>();
      for (const entry of cacheEntries) {
        modelInputShare.set(
          entry.model,
          (modelInputShare.get(entry.model) ?? 0) + entry.effectiveInputTokens,
        );
      }
      for (const [model, share] of modelInputShare.entries()) {
        const portion = Math.round((excessInput * share) / totalEffectiveInput);
        if (portion > 0) {
          cacheEntries.push({
            model,
            effectiveInputTokens: portion,
            verifiedCacheReadTokens: 0,
            reportedCacheReadTokens: 0,
          });
        }
      }
    }
  }

  const verifiedHitRatePct =
    verifiedCacheReadTokens > 0 && totalInput > 0
      ? Math.min(
          100,
          Math.round((verifiedCacheReadTokens / totalInput) * 1000) / 10,
        )
      : 0;
  const cacheHitRatePct =
    verifiedCacheReadTokens > 0 && totalInput > 0
      ? verifiedHitRatePct
      : totalCacheReadTokens > 0 && totalInput > 0
        ? 0
        : undefined;
  const cacheSavingsPct = computeVerifiedCacheSavingsPct(
    cacheEntries,
    pricingContext,
  );
  const cacheSpeedupRatio = meanRounded(cacheSpeedupList, 2);

  const economics: EconomicsMetrics = {
    totalEstimatedCostUsd: budgetSnap.estimatedCostUsd,
    targetCostUsd,
    ...(judgeCostUsd > 0 ? { judgeCostUsd } : {}),
    ...(judgeInputTokens > 0 ? { judgeInputTokens } : {}),
    ...(judgeOutputTokens > 0 ? { judgeOutputTokens } : {}),
    ...(budgetSnap.localEstimatedCostUsd > 0
      ? { localEstimatedCostUsd: budgetSnap.localEstimatedCostUsd }
      : {}),
    ...(budgetSnap.pricingMultiplier !== undefined
      ? { pricingMultiplier: budgetSnap.pricingMultiplier }
      : {}),
    ...(budgetSnap.fallbackPricingModels.length > 0
      ? { fallbackPricingModels: [...budgetSnap.fallbackPricingModels] }
      : {}),
    validOutputTokens,
    ...(targetOutputTokens > 0 ? { targetOutputTokens } : {}),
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

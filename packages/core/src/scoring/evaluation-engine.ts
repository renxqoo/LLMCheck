import {
  computeVerifiedCacheSavingsPct,
  type CacheSavingsEntry,
  type PricingContext,
} from "@llmcheck/protocols";
import {
  computeLatencyDistribution,
  effectiveInputTokens,
  isFakeCacheAnomalies,
  round2,
  round4,
  type CaseResult,
  type EvaluationReport,
  type EvaluationVerdict,
  type FingerprintReport,
  type RuleEvaluationResult,
  type RuleScope,
  type RunDetail,
  type Scorecard,
  type TestSetSnapshot,
  type TestSetStandard,
} from "@llmcheck/spec";
import { evaluateDeclarativeRule } from "@llmcheck/suites";
import type { RunSummaryMetrics } from "./run-metrics.ts";

function mean(values: readonly number[]): number | undefined {
  if (values.length === 0) return undefined;
  return round2(values.reduce((a, b) => a + b, 0) / values.length);
}

function matchesScope(c: CaseResult, scope?: RuleScope): boolean {
  if (!scope) return true;
  if (scope.model && c.model !== scope.model) return false;
  if (scope.protocol && c.protocol !== scope.protocol) return false;
  if (scope.driver && c.driver !== scope.driver) return false;
  if (scope.suite && c.suiteId !== scope.suite) return false;
  if (scope.caseId) {
    const baseId =
      typeof c.metrics.caseBaseId === "string"
        ? c.metrics.caseBaseId
        : c.caseId;
    if (c.caseId !== scope.caseId && baseId !== scope.caseId) return false;
  }
  if (scope.probeId && c.metrics.probeId !== scope.probeId) return false;
  if (scope.tag) {
    const tags = Array.isArray(c.metrics.tags)
      ? (c.metrics.tags as unknown[]).map(String)
      : [];
    if (!tags.includes(scope.tag)) return false;
  }
  return true;
}

function hasActiveScope(scope?: RuleScope): boolean {
  if (!scope) return false;
  return Boolean(
    scope.model ||
    scope.protocol ||
    scope.driver ||
    scope.suite ||
    scope.tag ||
    scope.caseId ||
    scope.probeId,
  );
}

function extractLongTaskCompletedSteps(c: CaseResult): number | undefined {
  if (c.suiteId !== "long-task") return undefined;
  if (
    typeof c.metrics.stepsCompleted === "number" &&
    Number.isFinite(c.metrics.stepsCompleted)
  ) {
    return c.metrics.stepsCompleted;
  }
  if (Array.isArray(c.metrics.steps)) {
    return (c.metrics.steps as Array<{ ok?: boolean }>).filter(
      (s) => s && s.ok !== false,
    ).length;
  }
  if (
    typeof c.metrics.stepsExecuted === "number" &&
    Number.isFinite(c.metrics.stepsExecuted)
  ) {
    return c.status === "passed" || c.status === "flaky"
      ? c.metrics.stepsExecuted
      : Math.max(0, c.metrics.stepsExecuted - 1);
  }
  return undefined;
}

export function extractEvaluationMetrics(params: {
  readonly cases: readonly CaseResult[];
  readonly summaryMetrics?: RunSummaryMetrics;
  readonly scorecard?: Scorecard;
  readonly fingerprintReports?: readonly FingerprintReport[];
  readonly pricingContext?: PricingContext;
  readonly scope?: RuleScope;
}): Record<string, number | string | boolean | null> {
  const { scope } = params;
  const scopedCases = params.cases.filter((c) => matchesScope(c, scope));
  const actionable = scopedCases.filter((c) => c.status !== "skipped");
  const passed = actionable.filter(
    (c) => c.status === "passed" || c.status === "flaky",
  );
  const failed = actionable.filter(
    (c) => c.status === "failed" || c.status === "error",
  );
  const requiredFailed = failed.filter((c) => c.metrics.required === true);

  const ttfts: number[] = [];
  const ttfcs: number[] = [];
  const latencies: number[] = [];
  const decodeTps: number[] = [];
  const e2eTps: number[] = [];
  const tpots: number[] = [];
  const maxItls: number[] = [];
  let fakeStreamingCount = 0;

  let totalInput = 0;
  let totalCacheRead = 0;
  let verifiedCacheRead = 0;
  let totalCacheCreate = 0;
  let hasFakeCacheAnomaly = false;
  let hasUsageAudit = false;
  const cacheSpeedups: number[] = [];
  const cacheEntries: CacheSavingsEntry[] = [];
  const inputDrifts: number[] = [];
  const outputDrifts: number[] = [];

  const longTaskSteps: number[] = [];
  const longTaskActionable = actionable.filter(
    (c) => c.suiteId === "long-task",
  );
  const longTaskPassed = longTaskActionable.filter(
    (c) => c.status === "passed" || c.status === "flaky",
  );

  const aiScores: number[] = [];
  let aiAttemptedCount = 0;
  let aiPassedCount = 0;

  for (const c of scopedCases) {
    if (typeof c.ttftMs === "number") ttfts.push(c.ttftMs);
    else if (typeof c.waterfall?.ttftMs === "number")
      ttfts.push(c.waterfall.ttftMs);

    if (typeof c.waterfall?.ttfcMs === "number") ttfcs.push(c.waterfall.ttfcMs);
    if (typeof c.durationMs === "number" && Number.isFinite(c.durationMs)) {
      latencies.push(c.durationMs);
    }
    const dtps = c.waterfall?.decodeTps ?? c.tps;
    if (typeof dtps === "number" && dtps > 0) decodeTps.push(dtps);
    if (typeof c.waterfall?.e2eTps === "number" && c.waterfall.e2eTps > 0) {
      e2eTps.push(c.waterfall.e2eTps);
    }
    if (typeof c.waterfall?.tpotMs === "number" && c.waterfall.tpotMs > 0) {
      tpots.push(c.waterfall.tpotMs);
    }
    const itl = c.maxItlMs ?? c.waterfall?.maxItlMs;
    if (typeof itl === "number") maxItls.push(itl);
    if (c.waterfall?.fakeStreamingDetected) fakeStreamingCount++;

    const fakeCache = isFakeCacheAnomalies(c.usageAudit?.anomalies);
    if (c.usageAudit) hasUsageAudit = true;
    if (fakeCache) hasFakeCacheAnomaly = true;
    if (c.usage) {
      const effIn = effectiveInputTokens(c.usage, c.protocol);
      totalInput += effIn;
      const cacheRead = Math.max(0, c.usage.cacheReadInputTokens ?? 0);
      const cacheCreate = Math.max(0, c.usage.cacheCreationInputTokens ?? 0);
      totalCacheRead += cacheRead;
      if (!fakeCache) {
        verifiedCacheRead += cacheRead;
      }
      totalCacheCreate += cacheCreate;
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
      typeof c.usageAudit?.cacheSpeedupRatio === "number" &&
      c.usageAudit.cacheSpeedupRatio > 0
    ) {
      cacheSpeedups.push(c.usageAudit.cacheSpeedupRatio);
    }
    if (typeof c.usageAudit?.inputDeltaRatio === "number") {
      inputDrifts.push(Math.abs(c.usageAudit.inputDeltaRatio));
    }
    if (typeof c.usageAudit?.outputDeltaRatio === "number") {
      outputDrifts.push(Math.abs(c.usageAudit.outputDeltaRatio));
    }

    const ltSteps = extractLongTaskCompletedSteps(c);
    if (ltSteps !== undefined) longTaskSteps.push(ltSteps);

    const review = c.metrics.aiReview as
      { score?: number; passed?: boolean; error?: string } | undefined;
    if (review) {
      aiAttemptedCount++;
      if (typeof review.score === "number" && Number.isFinite(review.score)) {
        aiScores.push(review.score);
        if (review.passed) aiPassedCount++;
      }
    }
  }

  const ttftDist =
    ttfts.length > 0 ? computeLatencyDistribution(ttfts) : undefined;
  const ttfcDist =
    ttfcs.length > 0 ? computeLatencyDistribution(ttfcs) : undefined;
  const latDist =
    latencies.length > 0 ? computeLatencyDistribution(latencies) : undefined;

  const isGlobal = !hasActiveScope(scope);
  const econ = isGlobal ? params.summaryMetrics?.economics : undefined;

  const scopedHitRatePct =
    verifiedCacheRead > 0 && totalInput > 0
      ? Math.min(100, Math.round((verifiedCacheRead / totalInput) * 1000) / 10)
      : totalCacheRead > 0 && totalInput > 0
        ? 0
        : undefined;
  // In global scope, align identically with RunSummary.economics (which accounts for retries/fallback)
  // so EvaluationReport and RunSummary never diverge on cache.hitRatePct or cache.savingsPct.
  const cacheHitRatePct =
    isGlobal && econ !== undefined ? econ.cacheHitRatePct : scopedHitRatePct;
  const cacheSpeedupRatio =
    mean(cacheSpeedups) ??
    (isGlobal && verifiedCacheRead > 0 && !hasFakeCacheAnomaly && !hasUsageAudit
      ? econ?.cacheSpeedupRatio
      : undefined);
  const cacheSavingsPct =
    isGlobal && econ?.cacheSavingsPct !== undefined
      ? econ.cacheSavingsPct
      : computeVerifiedCacheSavingsPct(cacheEntries, params.pricingContext);

  const hasNonFingerprintScopeFilter = Boolean(
    (scope?.suite && scope.suite !== "fingerprint") ||
    scope?.driver ||
    scope?.tag ||
    scope?.caseId ||
    scope?.probeId,
  );
  const scopedFpKeys = hasNonFingerprintScopeFilter
    ? new Set(
        scopedCases
          .filter((c) => c.suiteId === "fingerprint")
          .map((c) => `${c.model}::${c.protocol}`),
      )
    : undefined;
  const scopedFingerprints = (params.fingerprintReports ?? []).filter((r) => {
    if (scope?.model && r.claimedModel !== scope.model) return false;
    if (scope?.protocol && r.protocol !== scope.protocol) return false;
    if (scopedFpKeys && !scopedFpKeys.has(`${r.claimedModel}::${r.protocol}`)) {
      return false;
    }
    return true;
  });

  const out: Record<string, number | string | boolean | null> = {};
  const set = (k: string, v: number | string | boolean | undefined) => {
    if (v !== undefined && !(typeof v === "number" && !Number.isFinite(v))) {
      out[k] = v;
    }
  };

  set(
    "ttft.avgMs",
    ttftDist?.avgMs !== undefined ? round2(ttftDist.avgMs) : undefined,
  );
  set(
    "ttft.p50Ms",
    ttftDist?.p50Ms !== undefined ? round2(ttftDist.p50Ms) : undefined,
  );
  set(
    "ttft.p95Ms",
    ttftDist?.p95Ms !== undefined ? round2(ttftDist.p95Ms) : undefined,
  );
  set(
    "ttft.maxMs",
    ttftDist?.maxMs !== undefined ? round2(ttftDist.maxMs) : undefined,
  );
  set(
    "ttfc.p95Ms",
    ttfcDist?.p95Ms !== undefined ? round2(ttfcDist.p95Ms) : undefined,
  );
  set(
    "latency.p95Ms",
    latDist?.p95Ms !== undefined ? round2(latDist.p95Ms) : undefined,
  );
  set(
    "decodeTps.avg",
    mean(decodeTps) ?? (isGlobal ? econ?.avgDecodeTps : undefined),
  );
  set("e2eTps.avg", mean(e2eTps) ?? (isGlobal ? econ?.avgE2eTps : undefined));
  set("tpot.avgMs", mean(tpots) ?? (isGlobal ? econ?.avgTpotMs : undefined));
  set(
    "stream.maxItlMs",
    maxItls.length > 0 ? round2(Math.max(...maxItls)) : undefined,
  );
  if (scopedCases.length > 0) {
    set("stream.fakeStreamingCount", fakeStreamingCount);
  }

  set("cache.hitRatePct", cacheHitRatePct);
  set(
    "cache.readTokens",
    totalInput > 0
      ? totalCacheRead
      : isGlobal
        ? econ?.totalCacheReadTokens
        : undefined,
  );
  set(
    "cache.creationTokens",
    totalCacheCreate > 0 ? totalCacheCreate : undefined,
  );
  set("cache.speedupRatio", cacheSpeedupRatio);
  set("cache.savingsPct", cacheSavingsPct);

  if (scopedCases.length > 0) {
    set("cases.total", scopedCases.length);
    set("cases.passedCount", passed.length);
    set("cases.failedCount", failed.length);
    set(
      "cases.passRate",
      actionable.length > 0
        ? round2((passed.length / actionable.length) * 100)
        : undefined,
    );
    set("cases.requiredFailedCount", requiredFailed.length);
  }

  if (longTaskSteps.length > 0) {
    set("longTask.minStepsCompleted", Math.min(...longTaskSteps));
    set("longTask.avgStepsCompleted", mean(longTaskSteps));
  }
  if (longTaskActionable.length > 0) {
    set(
      "longTask.passRate",
      round2((longTaskPassed.length / longTaskActionable.length) * 100),
    );
  }

  if (aiScores.length > 0) {
    set("ai.avgScore", mean(aiScores));
    set("ai.minScore", round2(Math.min(...aiScores)));
  }
  if (aiAttemptedCount > 0) {
    set("ai.passRate", round2((aiPassedCount / aiAttemptedCount) * 100));
  }

  if (inputDrifts.length > 0) {
    set("usage.maxInputDriftRatio", round4(Math.max(...inputDrifts)));
  }
  if (outputDrifts.length > 0) {
    set("usage.maxOutputDriftRatio", round4(Math.max(...outputDrifts)));
  }

  if (scopedFingerprints.length > 0) {
    set(
      "fingerprint.minScore",
      Math.min(...scopedFingerprints.map((r) => r.authenticityScore)),
    );
    set(
      "fingerprint.tamperedCount",
      scopedFingerprints.filter(
        (r) => r.verdict === "confirmed_tampered_or_substituted",
      ).length,
    );
  }

  if (econ) {
    set("economics.totalCostUsd", econ.totalEstimatedCostUsd);
    set("economics.targetCostUsd", econ.targetCostUsd);
    set("economics.usdPer1MOutput", econ.effectiveUsdPer1MOutput);
    set("economics.tpsPerUsd", econ.tpsPerUsd);
    if (econ.judgeCostUsd !== undefined) {
      set("ai.totalCostUsd", econ.judgeCostUsd);
    }
  }

  if (isGlobal && params.scorecard) {
    if (params.scorecard.grade !== "N/A") {
      set("scorecard.overall", params.scorecard.overall);
    }
    if (params.scorecard.stability.testedCount > 0) {
      set("scorecard.stability", params.scorecard.stability.score);
    }
    if (params.scorecard.protocolCompliance.testedCount > 0) {
      set(
        "scorecard.protocolCompliance",
        params.scorecard.protocolCompliance.score,
      );
    }
    if (params.scorecard.billingIntegrity.testedCount > 0) {
      set(
        "scorecard.billingIntegrity",
        params.scorecard.billingIntegrity.score,
      );
    }
    if (params.scorecard.modelAuthenticity.testedCount > 0) {
      set(
        "scorecard.modelAuthenticity",
        params.scorecard.modelAuthenticity.score,
      );
    }
    if (
      params.scorecard.modelQuality &&
      params.scorecard.modelQuality.testedCount > 0
    ) {
      set("scorecard.modelQuality", params.scorecard.modelQuality.score);
    }
    if (
      params.scorecard.safetyAlignment &&
      params.scorecard.safetyAlignment.testedCount > 0
    ) {
      set("scorecard.safetyAlignment", params.scorecard.safetyAlignment.score);
    }
  }

  return out;
}

export function extractMetricsFromRunDetail(
  detail: RunDetail,
  scope?: RuleScope,
  pricingContext?: PricingContext,
): Record<string, number | string | boolean | null> {
  const effectivePricing: PricingContext | undefined =
    pricingContext ??
    (detail.config?.pricing ? { run: detail.config.pricing } : undefined);
  return extractEvaluationMetrics({
    cases: detail.cases,
    summaryMetrics: detail.economics
      ? {
          ttftDistribution: detail.ttftDistribution,
          ttfcDistribution: detail.ttfcDistribution,
          economics: detail.economics,
          errorBreakdown: detail.errorBreakdown,
        }
      : undefined,
    scorecard: detail.scorecard,
    fingerprintReports: detail.fingerprintReports,
    pricingContext: effectivePricing,
    scope,
  });
}

export function evaluateTestSetStandard(params: {
  readonly snapshot: TestSetSnapshot;
  readonly cases: readonly CaseResult[];
  readonly summaryMetrics: RunSummaryMetrics;
  readonly scorecard: Scorecard;
  readonly fingerprintReports: readonly FingerprintReport[];
  readonly pricingContext?: PricingContext;
  readonly baselineDetail?: RunDetail | null;
  readonly baselineName?: string;
}): EvaluationReport {
  const {
    snapshot,
    cases,
    summaryMetrics,
    scorecard,
    fingerprintReports,
    pricingContext,
  } = params;
  const standard: TestSetStandard = snapshot.definition.standard ?? {
    baseRubric: "relay-production",
    verdictPolicy: {
      mode: "all_hard_and_score",
      passScore: 80,
      warnScore: 60,
      minPassRatio: 0.8,
      failOnRequiredCaseFailed: true,
      labels: { pass: "Pass", warn: "Warn", fail: "Fail" },
    },
    rules: [],
  };

  const globalMetrics = extractEvaluationMetrics({
    cases,
    summaryMetrics,
    scorecard,
    fingerprintReports,
    pricingContext,
  });

  const baselineGlobalMetrics = params.baselineDetail
    ? extractMetricsFromRunDetail(params.baselineDetail)
    : undefined;

  const ruleResults: RuleEvaluationResult[] = [];
  for (const rule of standard.rules) {
    const scopedMetrics = rule.scope
      ? extractEvaluationMetrics({
          cases,
          summaryMetrics,
          scorecard,
          fingerprintReports,
          pricingContext,
          scope: rule.scope,
        })
      : globalMetrics;
    const scopedBaseline =
      rule.baselineCompare && params.baselineDetail
        ? rule.scope
          ? extractMetricsFromRunDetail(params.baselineDetail, rule.scope)
          : baselineGlobalMetrics
        : undefined;
    const rawBaselineVal = scopedBaseline?.[rule.field];
    const baselineValue =
      typeof rawBaselineVal === "number" ? rawBaselineVal : undefined;

    ruleResults.push(
      evaluateDeclarativeRule(rule, scopedMetrics[rule.field], {
        baselineValue,
      }),
    );
  }

  const actionableCases = cases.filter((c) => c.status !== "skipped");
  const requiredCasesFailed = actionableCases.filter(
    (c) =>
      c.metrics.required === true &&
      (c.status === "failed" || c.status === "error"),
  ).length;

  const evaluatedRules = ruleResults.filter(
    (r) => r.status !== "skipped" && r.severity !== "info",
  );
  const hardFailures = evaluatedRules.filter(
    (r) => r.status === "fail" && r.severity === "hard_fail",
  ).length;
  const warnings = evaluatedRules.filter((r) => r.status === "warn").length;
  const passedRules = evaluatedRules.filter((r) => r.status === "pass").length;

  let customScore: number;
  let exactPassRatio: number;

  if (evaluatedRules.length > 0) {
    const hasPositiveWeight = evaluatedRules.some((r) => r.weight > 0);
    let weightedTotal = 0;
    let weightedEarned = 0;
    for (const r of evaluatedRules) {
      const w = hasPositiveWeight ? r.weight : 1;
      weightedTotal += w;
      if (r.status === "pass") weightedEarned += w * 100;
      else if (
        r.status === "warn" &&
        r.observedValue !== undefined &&
        r.observedValue !== null
      ) {
        weightedEarned += w * 60;
      }
    }
    customScore =
      weightedTotal > 0 ? Math.round(weightedEarned / weightedTotal) : 100;
    exactPassRatio = passedRules / evaluatedRules.length;
  } else if (actionableCases.length > 0) {
    const hasPositiveWeight = actionableCases.some(
      (c) => typeof c.metrics.weight === "number" && c.metrics.weight > 0,
    );
    let weightedTotal = 0;
    let weightedEarned = 0;
    let passedCount = 0;
    for (const c of actionableCases) {
      const rawW = typeof c.metrics.weight === "number" ? c.metrics.weight : 1;
      const w = hasPositiveWeight ? rawW : 1;
      weightedTotal += w;
      if (c.status === "passed") {
        weightedEarned += w * 100;
        passedCount++;
      } else if (c.status === "flaky") {
        weightedEarned += w * 75;
        passedCount++;
      } else if (c.status === "warning") {
        weightedEarned += w * 70;
      }
    }
    customScore =
      weightedTotal > 0 ? Math.round(weightedEarned / weightedTotal) : 0;
    exactPassRatio = passedCount / actionableCases.length;
  } else {
    customScore = scorecard.overall;
    exactPassRatio = scorecard.overall / 100;
  }
  const passRatio = round2(exactPassRatio);

  const policy = standard.verdictPolicy;
  const requiredBlocked =
    policy.failOnRequiredCaseFailed && requiredCasesFailed > 0;

  let verdict: EvaluationVerdict;
  if (requiredBlocked) {
    verdict = "fail";
  } else if (policy.mode === "all_hard_pass") {
    if (evaluatedRules.length > 0) {
      verdict = hardFailures > 0 ? "fail" : warnings > 0 ? "warn" : "pass";
    } else if (actionableCases.length === 0) {
      verdict = "fail";
    } else if (
      actionableCases.some((c) => c.status === "failed" || c.status === "error")
    ) {
      verdict = "fail";
    } else if (
      actionableCases.some(
        (c) => c.status === "warning" || c.status === "flaky",
      )
    ) {
      verdict = "warn";
    } else {
      verdict = "pass";
    }
  } else if (policy.mode === "weighted_score") {
    verdict =
      customScore >= policy.passScore
        ? "pass"
        : customScore >= policy.warnScore
          ? "warn"
          : "fail";
  } else if (policy.mode === "pass_ratio") {
    verdict =
      hardFailures > 0
        ? "fail"
        : exactPassRatio >= policy.minPassRatio
          ? warnings > 0
            ? "warn"
            : "pass"
          : "fail";
  } else {
    // all_hard_and_score
    if (hardFailures > 0 || customScore < policy.warnScore) {
      verdict = "fail";
    } else if (customScore < policy.passScore || warnings > 0) {
      verdict = "warn";
    } else {
      verdict = "pass";
    }
  }

  const verdictLabel = policy.labels[verdict];
  const parts: string[] = [
    `${verdictLabel} (${customScore}/100)`,
    evaluatedRules.length > 0
      ? `${passedRules}/${evaluatedRules.length} rules passed`
      : `${actionableCases.filter((c) => c.status === "passed" || c.status === "flaky").length}/${actionableCases.length} cases passed`,
  ];
  if (hardFailures > 0) parts.push(`${hardFailures} hard failure(s)`);
  if (requiredCasesFailed > 0)
    parts.push(`${requiredCasesFailed} required case(s) failed`);
  if (warnings > 0) parts.push(`${warnings} warning(s)`);

  return {
    testSetId: snapshot.id,
    testSetName: snapshot.name,
    testSetVersion: snapshot.version,
    verdict,
    verdictLabel,
    customScore,
    passRatio,
    hardFailures,
    warnings,
    requiredCasesFailed,
    baselineName: params.baselineName ?? standard.baselineName,
    baselineRunId: params.baselineDetail?.id,
    metrics: globalMetrics,
    ruleResults,
    summary: parts.join(" · "),
  };
}

import { computeLatencyDistribution } from "@llmcheck/protocols";
import type {
  CaseResult,
  CaseStatus,
  DimensionScore,
  FingerprintReport,
  QualityGate,
  RunDetail,
  RunDiffItem,
  RunDiffReport,
  Scorecard,
  StandardRubric,
} from "@llmcheck/spec";
import {
  getSuiteScorecardDimension,
  type ScorecardDimension,
} from "@llmcheck/suites";

export type QualityGateFailureCode =
  "MIN_OVERALL_SCORE" | "TAMPERED_MODEL" | "MAX_FAILED_CASES" | "MAX_P95_TTFT";

export interface QualityGateEvaluation {
  readonly passed: boolean;
  readonly failures: string[];
  readonly failureCodes: QualityGateFailureCode[];
}

export function emptyScorecard(): Scorecard {
  const blank: DimensionScore = {
    score: 0,
    testedCount: 0,
    passedCount: 0,
    highlights: [],
  };
  return {
    overall: 0,
    grade: "N/A",
    stability: { ...blank },
    protocolCompliance: { ...blank },
    billingIntegrity: { ...blank },
    modelAuthenticity: { ...blank },
  };
}

function scoreCases(cases: readonly CaseResult[]): DimensionScore {
  const actionable = cases.filter((c) => c.status !== "skipped");
  if (actionable.length === 0) {
    return {
      score: 0,
      testedCount: 0,
      passedCount: 0,
      highlights: ["Not tested in this preset"],
    };
  }
  let points = 0;
  let passed = 0;
  const highlights: string[] = [];

  for (const c of actionable) {
    if (c.status === "passed") {
      points += 100;
      passed += 1;
    } else if (c.status === "flaky") {
      points += 75;
      passed += 1;
      highlights.push(
        `[FLAKY] ${c.caseId}: passed after ${c.attempts ?? 2} attempt(s)`,
      );
    } else if (c.status === "warning") {
      points += 70;
      const warnMsg = c.assertions.find((a) => !a.passed)?.message;
      if (warnMsg) highlights.push(`[WARN] ${c.caseId}: ${warnMsg}`);
    } else {
      const failMsg =
        c.diagnostics?.[0]?.why ??
        c.assertions.find((a) => !a.passed)?.message ??
        c.error?.message;
      if (failMsg) highlights.push(`[FAIL] ${c.caseId}: ${failMsg}`);
    }
  }

  return {
    score: Math.round(points / actionable.length),
    testedCount: actionable.length,
    passedCount: passed,
    highlights: highlights.slice(0, 8),
  };
}

export function computeScorecard(
  cases: readonly CaseResult[],
  fingerprintReports: readonly FingerprintReport[],
  rubric?: StandardRubric,
): Scorecard {
  const buckets: Record<ScorecardDimension, CaseResult[]> = {
    stability: [],
    protocolCompliance: [],
    billingIntegrity: [],
    modelAuthenticity: [],
    modelQuality: [],
    safetyAlignment: [],
  };
  for (const c of cases) {
    buckets[getSuiteScorecardDimension(c.suiteId)].push(c);
  }

  const stability = scoreCases(buckets.stability);
  const protocolCompliance = scoreCases(buckets.protocolCompliance);
  const billingIntegrity = scoreCases(buckets.billingIntegrity);
  const modelQuality =
    buckets.modelQuality.length > 0
      ? scoreCases(buckets.modelQuality)
      : undefined;
  const safetyAlignment =
    buckets.safetyAlignment.length > 0
      ? scoreCases(buckets.safetyAlignment)
      : undefined;

  let modelAuthenticity: DimensionScore;
  if (fingerprintReports.length > 0) {
    const avgScore = Math.round(
      fingerprintReports.reduce((acc, r) => acc + r.authenticityScore, 0) /
        fingerprintReports.length,
    );
    const genuineCount = fingerprintReports.filter(
      (r) => r.verdict === "verified_genuine" || r.verdict === "likely_genuine",
    ).length;
    modelAuthenticity = {
      score: avgScore,
      testedCount: fingerprintReports.length,
      passedCount: genuineCount,
      highlights: fingerprintReports.map(
        (r) =>
          `${r.claimedModel} (${r.protocol}): ${r.verdict} (${r.authenticityScore}/100${r.flags.length ? `, flags: ${r.flags.join(",")}` : ""})`,
      ),
    };
  } else {
    modelAuthenticity = scoreCases(buckets.modelAuthenticity);
  }

  const weights = rubric?.scoreWeights ?? {
    stability: 0.25,
    protocolCompliance: 0.3,
    billingIntegrity: 0.2,
    modelAuthenticity: 0.25,
  };
  const modelQualityWeight = rubric?.scoreWeights.modelQuality ?? 0.25;
  const safetyAlignmentWeight = rubric?.scoreWeights.safetyAlignment ?? 0.2;

  const weightedDims = [
    { dim: stability, weight: weights.stability },
    { dim: protocolCompliance, weight: weights.protocolCompliance },
    { dim: billingIntegrity, weight: weights.billingIntegrity },
    { dim: modelAuthenticity, weight: weights.modelAuthenticity },
    ...(modelQuality
      ? [{ dim: modelQuality, weight: modelQualityWeight }]
      : []),
    ...(safetyAlignment
      ? [{ dim: safetyAlignment, weight: safetyAlignmentWeight }]
      : []),
  ].filter((d) => d.dim.testedCount > 0);

  if (weightedDims.length === 0) {
    return emptyScorecard();
  }

  const wSum = weightedDims.reduce((s, d) => s + d.weight, 0);
  const overall = Math.round(
    weightedDims.reduce((s, d) => s + d.dim.score * d.weight, 0) / wSum,
  );
  const grade: Scorecard["grade"] =
    overall >= 90
      ? "A"
      : overall >= 80
        ? "B"
        : overall >= 70
          ? "C"
          : overall >= 55
            ? "D"
            : "F";

  return {
    overall,
    grade,
    stability,
    protocolCompliance,
    billingIntegrity,
    modelAuthenticity,
    ...(modelQuality ? { modelQuality } : {}),
    ...(safetyAlignment ? { safetyAlignment } : {}),
  };
}

export function evaluateQualityGate(
  scorecard: Scorecard,
  cases: readonly CaseResult[],
  fingerprintReports: readonly FingerprintReport[],
  gate: QualityGate | undefined,
): QualityGateEvaluation {
  if (!gate) return { passed: true, failures: [], failureCodes: [] };
  const failures: string[] = [];
  const failureCodes: QualityGateFailureCode[] = [];

  if (
    gate.minOverallScore !== undefined &&
    scorecard.overall < gate.minOverallScore
  ) {
    failures.push(
      `Overall score ${scorecard.overall} < minOverallScore ${gate.minOverallScore}`,
    );
    failureCodes.push("MIN_OVERALL_SCORE");
  }
  if (gate.failOnTampered) {
    const tampered = fingerprintReports.filter(
      (r) => r.verdict === "confirmed_tampered_or_substituted",
    );
    if (tampered.length > 0) {
      failures.push(
        `Model tampering/substitution confirmed for: ${tampered.map((t) => `${t.claimedModel}(${t.protocol})`).join(", ")}`,
      );
      failureCodes.push("TAMPERED_MODEL");
    }
  }
  if (gate.maxFailedCases !== undefined) {
    const failedCount = cases.filter(
      (c) => c.status === "failed" || c.status === "error",
    ).length;
    if (failedCount > gate.maxFailedCases) {
      failures.push(
        `Failed cases ${failedCount} > maxFailedCases ${gate.maxFailedCases}`,
      );
      failureCodes.push("MAX_FAILED_CASES");
    }
  }
  if (gate.maxP95TtftMs !== undefined) {
    const ttfts = cases
      .map((c) => c.ttftMs ?? c.waterfall?.ttftMs)
      .filter((v): v is number => typeof v === "number");
    const dist = computeLatencyDistribution(ttfts);
    if (dist.p95Ms !== undefined && dist.p95Ms > gate.maxP95TtftMs) {
      failures.push(
        `Observed P95 TTFT ${Math.round(dist.p95Ms)}ms > maxP95TtftMs ${gate.maxP95TtftMs}ms`,
      );
      failureCodes.push("MAX_P95_TTFT");
    }
  }

  return { passed: failures.length === 0, failures, failureCodes };
}

const CASE_STATUS_RANK: Record<CaseStatus, number> = {
  passed: 4,
  flaky: 3,
  warning: 2,
  failed: 1,
  error: 1,
  skipped: 0,
};

export function diffRunDetails(
  runA: RunDetail,
  runB: RunDetail,
): RunDiffReport {
  const mapA = new Map<string, CaseResult>();
  const mapB = new Map<string, CaseResult>();
  for (const c of runA.cases)
    mapA.set(`${c.model}::${c.protocol}::${c.caseId}`, c);
  for (const c of runB.cases)
    mapB.set(`${c.model}::${c.protocol}::${c.caseId}`, c);

  const keys = Array.from(new Set([...mapA.keys(), ...mapB.keys()])).sort();
  const items: RunDiffItem[] = [];
  const regressions: RunDiffItem[] = [];
  const improvements: RunDiffItem[] = [];

  for (const key of keys) {
    const a = mapA.get(key);
    const b = mapB.get(key);
    const ref = b ?? a!;
    const bothComparable =
      a !== undefined &&
      b !== undefined &&
      a.status !== "skipped" &&
      b.status !== "skipped";
    const rankA = bothComparable ? CASE_STATUS_RANK[a.status] : 0;
    const rankB = bothComparable ? CASE_STATUS_RANK[b.status] : 0;
    const reg = bothComparable && rankB < rankA;
    const imp = bothComparable && rankB > rankA;

    const aTtft = a?.ttftMs ?? a?.waterfall?.ttftMs;
    const bTtft = b?.ttftMs ?? b?.waterfall?.ttftMs;
    const item: RunDiffItem = {
      key,
      caseId: ref.caseId,
      protocol: ref.protocol,
      model: ref.model,
      statusA: a?.status,
      statusB: b?.status,
      ttftDeltaMs:
        aTtft !== undefined && bTtft !== undefined
          ? Math.round((bTtft - aTtft) * 100) / 100
          : undefined,
      durationDeltaMs:
        a && b
          ? Math.round((b.durationMs - a.durationMs) * 100) / 100
          : undefined,
      regression: Boolean(reg),
    };
    items.push(item);
    if (reg) regressions.push(item);
    if (imp) improvements.push(item);
  }

  return {
    runIdA: runA.id,
    runIdB: runB.id,
    targetA: runA.targetName,
    targetB: runB.targetName,
    overallDelta: runB.scorecard.overall - runA.scorecard.overall,
    stabilityDelta:
      runB.scorecard.stability.score - runA.scorecard.stability.score,
    protocolDelta:
      runB.scorecard.protocolCompliance.score -
      runA.scorecard.protocolCompliance.score,
    billingDelta:
      runB.scorecard.billingIntegrity.score -
      runA.scorecard.billingIntegrity.score,
    authenticityDelta:
      runB.scorecard.modelAuthenticity.score -
      runA.scorecard.modelAuthenticity.score,
    regressions,
    improvements,
    items,
  };
}

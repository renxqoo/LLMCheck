import type {
  CaseResult,
  LatencyDistribution,
  LatencyWaterfall,
  ProtocolCheckBreakdown,
  ProtocolId,
  RunDetail,
  UsageMetrics,
  WireExchange,
} from "@llmcheck/spec";

function round(n: number, digits = 2): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

function avgDefined(
  values: readonly (number | undefined)[],
  digits = 2,
): number | undefined {
  const valid = values.filter(
    (v): v is number => v !== undefined && Number.isFinite(v) && v >= 0,
  );
  if (valid.length === 0) return undefined;
  return round(valid.reduce((a, b) => a + b, 0) / valid.length, digits);
}

function maxDefined(
  values: readonly (number | undefined)[],
  digits = 2,
): number | undefined {
  const valid = values.filter(
    (v): v is number => v !== undefined && Number.isFinite(v) && v >= 0,
  );
  if (valid.length === 0) return undefined;
  return round(Math.max(...valid), digits);
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return round(sorted[idx]!, 2);
}

function extractCompleteWireItlSamples(
  wires: readonly WireExchange[],
): number[] | undefined {
  const samples: number[] = [];
  for (const w of wires) {
    if (
      w.statusCode === undefined ||
      w.statusCode < 200 ||
      w.statusCode >= 300
    ) {
      continue;
    }
    const frames = w.sseFrames ?? [];
    if (w.sseStats && w.sseStats.frameCount > frames.length) {
      // Compact 500-frame truncation dropped later frames; fall back to exact uncapped p95ItlMs
      return undefined;
    }
    let seenFirst = false;
    for (const fr of frames) {
      if (fr.isComment) continue;
      if (!seenFirst) {
        seenFirst = true;
        continue;
      }
      if (Number.isFinite(fr.deltaMs) && fr.deltaMs >= 0) {
        samples.push(fr.deltaMs);
      }
    }
  }
  return samples;
}

function p95Defined(
  values: readonly (number | undefined)[],
): number | undefined {
  const valid = values
    .filter((v): v is number => v !== undefined && Number.isFinite(v) && v >= 0)
    .sort((a, b) => a - b);
  if (valid.length === 0) return undefined;
  return percentile(valid, 95);
}

function computeDist(
  values: readonly number[],
): LatencyDistribution | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mean = sorted.reduce((a, b) => a + b, 0) / sorted.length;
  const variance =
    sorted.reduce((sum, v) => sum + (v - mean) ** 2, 0) / sorted.length;
  return {
    count: sorted.length,
    minMs: round(sorted[0]!, 2),
    avgMs: round(mean, 2),
    p50Ms: percentile(sorted, 50),
    p90Ms: percentile(sorted, 90),
    p95Ms: percentile(sorted, 95),
    p99Ms: percentile(sorted, 99),
    maxMs: round(sorted[sorted.length - 1]!, 2),
    stddevMs: round(Math.sqrt(variance), 2),
  };
}

function nonNegFinite(v: number | undefined): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
}

function computeEffectiveOutputTokens(usage: UsageMetrics): number {
  const out = nonNegFinite(usage.outputTokens);
  const reasoning = nonNegFinite(usage.reasoningTokens);
  const input = nonNegFinite(usage.inputTokens);
  const cacheCreate = nonNegFinite(usage.cacheCreationInputTokens);
  const cacheRead = nonNegFinite(usage.cacheReadInputTokens);
  const total = usage.totalTokens;

  if (reasoning > 0 && total !== undefined && Number.isFinite(total)) {
    const exclusiveDiff = Math.abs(
      input + cacheCreate + cacheRead + out + reasoning - total,
    );
    const exclusiveNoCacheDiff = Math.abs(input + out + reasoning - total);
    const inclusiveWithCacheDiff = Math.abs(
      input + cacheCreate + cacheRead + out - total,
    );
    const inclusiveDiff = Math.abs(input + out - total);
    if (
      Math.min(exclusiveDiff, exclusiveNoCacheDiff) <
      Math.min(inclusiveDiff, inclusiveWithCacheDiff)
    ) {
      return out + reasoning;
    }
  }
  return Math.max(out, reasoning);
}

/**
 * Protocol-aware effective input token calculation matching `@llmcheck/protocols`:
 * - Anthropic Messages, unknown-protocol cache writes, responses where `cacheRead > inputTokens`
 *   (e.g. legacy `pi-agent` runs), or responses whose `totalTokens` indicates exclusive cache
 *   accounting sum `inputTokens + cacheCreationInputTokens + cacheReadInputTokens`.
 * - Standard OpenAI / Gemini responses report cache tokens INCLUSIVE inside `inputTokens`.
 */
export function computeEffectiveInputTokens(
  usage: UsageMetrics | undefined,
  protocol?: ProtocolId,
): number {
  if (!usage) return 0;
  const input = nonNegFinite(usage.inputTokens);
  const cacheCreate = nonNegFinite(usage.cacheCreationInputTokens);
  const cacheRead = nonNegFinite(usage.cacheReadInputTokens);

  let exclusive =
    protocol === "anthropic-messages" ||
    (protocol === undefined && cacheCreate > 0);
  if (!exclusive && cacheRead > input && input > 0) {
    exclusive = true;
  }
  if (
    !exclusive &&
    cacheRead + cacheCreate > 0 &&
    usage.totalTokens !== undefined &&
    Number.isFinite(usage.totalTokens)
  ) {
    const out = computeEffectiveOutputTokens(usage);
    const exclDiff = Math.abs(
      input + cacheCreate + cacheRead + out - usage.totalTokens,
    );
    const inclDiff = Math.abs(input + out - usage.totalTokens);
    if (exclDiff < inclDiff) {
      exclusive = true;
    }
  }
  return exclusive
    ? input + cacheCreate + cacheRead
    : Math.max(input, cacheRead, cacheCreate);
}

export interface CaseKvSummary {
  effectiveInput: number;
  cacheRead: number;
  cacheCreate: number;
  cacheHitRatePct?: number;
  outputTokens: number;
  reasoningTokens: number;
  reasoningSharePct?: number;
  speedupRatio?: number;
  cacheSavingsPct?: number;
  fakeCacheSuspected: boolean;
}

export function computeCaseKvSummary(c: CaseResult): CaseKvSummary {
  const effIn = computeEffectiveInputTokens(c.usage, c.protocol);
  const cacheRead = Math.max(0, c.usage?.cacheReadInputTokens ?? 0);
  const cacheCreate = Math.max(0, c.usage?.cacheCreationInputTokens ?? 0);
  const outputTokens = Math.max(0, c.usage?.outputTokens ?? 0);
  const reasoningTokens = Math.max(0, c.usage?.reasoningTokens ?? 0);
  const cacheHitRatePct =
    cacheRead > 0 && effIn > 0
      ? Math.min(100, round((cacheRead / effIn) * 100, 1))
      : undefined;
  const reasoningSharePct =
    reasoningTokens > 0 && outputTokens > 0
      ? Math.min(100, round((reasoningTokens / outputTokens) * 100, 1))
      : undefined;
  const fakeCache = Boolean(
    c.usageAudit?.anomalies?.some((a) => /fake|fabricated.*cache/i.test(a)),
  );
  const speedupRatio =
    c.usageAudit?.cacheReadObserved === false || fakeCache
      ? undefined
      : c.usageAudit?.cacheSpeedupRatio;
  const cacheSavingsPct = fakeCache
    ? 0
    : (c.usageAudit?.cacheSavingsPct ??
      (cacheHitRatePct !== undefined
        ? Math.min(90, round(cacheHitRatePct * 0.9, 1))
        : undefined));

  return {
    effectiveInput: effIn,
    cacheRead,
    cacheCreate,
    cacheHitRatePct,
    outputTokens,
    reasoningTokens,
    reasoningSharePct,
    speedupRatio,
    cacheSavingsPct,
    fakeCacheSuspected: fakeCache,
  };
}

/**
 * Resolves a case's LatencyWaterfall, backfilling multi-step / Agent cases
 * (such as `long-task` or `fingerprint`) from their captured HTTP 2xx wire exchanges.
 */
export function resolveCaseWaterfall(
  c: CaseResult,
  wires: readonly WireExchange[] = [],
): LatencyWaterfall | undefined {
  if (c.waterfall) return c.waterfall;
  const matching = wires.filter(
    (w) =>
      w.caseId === c.caseId &&
      w.statusCode !== undefined &&
      w.statusCode >= 200 &&
      w.statusCode < 300,
  );
  if (matching.length === 0) return undefined;

  const ttfbMs = avgDefined(matching.map((w) => w.timings.ttfbMs));
  const ttftMs = avgDefined(
    matching.map((w) => w.timings.ttftMs ?? w.timings.ttfbMs),
  );
  const maxItlMs = maxDefined(matching.map((w) => w.timings.maxItlMs));
  const itlAvgMs = avgDefined(matching.map((w) => w.timings.avgItlMs));
  const itlP50Ms = avgDefined(matching.map((w) => w.timings.p50ItlMs));
  const singleWireP95 =
    matching.length === 1 ? matching[0]!.timings.p95ItlMs : undefined;
  const wireItlSamples =
    singleWireP95 === undefined
      ? extractCompleteWireItlSamples(matching)
      : undefined;
  const itlP95Ms =
    singleWireP95 !== undefined
      ? round(singleWireP95, 2)
      : wireItlSamples && wireItlSamples.length > 0
        ? p95Defined(wireItlSamples)
        : p95Defined(matching.map((w) => w.timings.p95ItlMs));
  const stallCount = matching.reduce(
    (sum, w) => sum + (w.sseStats?.stallCount ?? 0),
    0,
  );
  const totalStallMs = round(
    matching.reduce((sum, w) => sum + (w.sseStats?.totalStallMs ?? 0), 0),
    2,
  );
  const frameCount = matching.reduce(
    (sum, w) => sum + (w.sseStats?.frameCount ?? 0),
    0,
  );
  const sumWireMs = matching.reduce(
    (sum, w) => sum + Math.max(0, w.timings.totalMs),
    0,
  );
  const sumTtftMs = matching.reduce(
    (sum, w) => sum + Math.max(0, w.timings.ttftMs ?? w.timings.ttfbMs ?? 0),
    0,
  );
  const totalMs = round(Math.max(c.durationMs, sumWireMs), 2);
  const outTokens = c.usage?.outputTokens ?? 0;
  const effIn = computeEffectiveInputTokens(c.usage, c.protocol);
  const e2eTps =
    outTokens > 0 && sumWireMs > 0
      ? round(outTokens / (sumWireMs / 1000), 2)
      : undefined;
  const prefillTps =
    effIn > 0 && sumTtftMs > 0
      ? round(effIn / (sumTtftMs / 1000), 2)
      : undefined;
  const decodeMs = Math.max(0, sumWireMs - sumTtftMs);
  const decodeTps =
    outTokens > 0 && decodeMs >= 10 && frameCount >= 2
      ? round(outTokens / (decodeMs / 1000), 2)
      : undefined;
  const tpotMs =
    outTokens > 1 && decodeMs >= 10 && frameCount >= 2
      ? round(decodeMs / (outTokens - 1), 2)
      : undefined;

  return {
    ttfbMs,
    ttftMs,
    decodeDurationMs: decodeMs > 0 ? round(decodeMs, 2) : undefined,
    totalMs,
    decodeTps,
    e2eTps,
    prefillTps,
    tpotMs,
    itlAvgMs,
    itlP50Ms,
    itlP95Ms,
    maxItlMs,
    stallCount,
    totalStallMs,
    frameCount,
    fakeStreamingDetected: false,
  };
}

export type CaseStreamMode = "fake" | "real" | "non_stream" | "unknown";

/**
 * Classifies whether a case actually streamed SSE frames, was non-streaming,
 * exhibited fake streaming, or has no waterfall telemetry.
 */
export function classifyCaseStreamMode(
  c: CaseResult,
  wf: LatencyWaterfall | undefined,
  wires: readonly WireExchange[] = [],
): CaseStreamMode {
  if (!wf) return "unknown";
  if (wf.fakeStreamingDetected) return "fake";
  const hasStreamWire = wires.some(
    (w) => w.caseId === c.caseId && w.sseStats?.isEventStream === true,
  );
  const isStreaming =
    (wf.frameCount ?? 0) > 0 ||
    hasStreamWire ||
    wf.itlAvgMs !== undefined ||
    wf.maxItlMs !== undefined;
  return isStreaming ? "real" : "non_stream";
}

export interface EnrichedRunMetrics {
  ttftDistribution?: LatencyDistribution;
  ttfcDistribution?: LatencyDistribution;
  avgDecodeTps?: number;
  avgE2eTps?: number;
  avgPrefillTps?: number;
  avgTpotMs?: number;
  itlP95Ms?: number;
  maxItlMs?: number;
  totalStallCount: number;
  totalStallMs: number;
  totalEstimatedCostUsd: number;
  effectiveUsdPer1MOutput?: number;
  tpsPerUsd?: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens: number;
  totalCacheCreationTokens: number;
  totalReasoningTokens: number;
  reasoningSharePct?: number;
  cacheHitRatePct?: number;
  cacheSavingsPct?: number;
  cacheSpeedupRatio?: number;
  fakeCacheSuspected: boolean;
  errorBreakdown: Record<string, number>;
  protocolBreakdown: ProtocolCheckBreakdown[];
}

export function computeEnrichedRunMetrics(
  detail: RunDetail,
  wires: readonly WireExchange[] = [],
): EnrichedRunMetrics {
  const ttfts: number[] = [];
  const ttfcs: number[] = [];
  const decodeTpsList: number[] = [];
  const e2eTpsList: number[] = [];
  const prefillTpsList: number[] = [];
  const tpotList: number[] = [];
  const itlP95List: number[] = [];
  const maxItlList: number[] = [];
  const speedups: number[] = [];
  const errorBreakdown: Record<string, number> = {
    ...(detail.errorBreakdown ?? {}),
  };

  let totalStallCount = 0;
  let totalStallMs = 0;
  let totalEffIn = 0;
  let totalCacheRead = 0;
  let verifiedCacheRead = 0;
  let totalCacheCreate = 0;
  let totalReasoning = 0;
  let totalOutFromCases = 0;
  let fakeCacheSuspected = false;

  const protoMap = new Map<
    ProtocolId,
    {
      passed: number;
      total: number;
      ttfts: number[];
      decodeTpsList: number[];
      e2eTpsList: number[];
      latencies: number[];
      effIn: number;
      cacheRead: number;
      verifiedCacheRead: number;
    }
  >();

  for (const c of detail.cases) {
    const wf = resolveCaseWaterfall(c, wires);
    const kv = computeCaseKvSummary(c);

    // For multi-wire cases without case-level ttft, include individual 2xx wire TTFTs in P50/P95 distribution
    if (c.ttftMs !== undefined) {
      ttfts.push(c.ttftMs);
    } else if (c.waterfall?.ttftMs !== undefined) {
      ttfts.push(c.waterfall.ttftMs);
    } else {
      const wireTtfts = wires
        .filter(
          (w) =>
            w.caseId === c.caseId &&
            w.statusCode !== undefined &&
            w.statusCode >= 200 &&
            w.statusCode < 300,
        )
        .map((w) => w.timings.ttftMs ?? w.timings.ttfbMs)
        .filter((v): v is number => v !== undefined && Number.isFinite(v));
      if (wireTtfts.length > 0) {
        ttfts.push(...wireTtfts);
      } else if (wf?.ttftMs !== undefined) {
        ttfts.push(wf.ttftMs);
      }
    }

    if (wf?.ttfcMs !== undefined) ttfcs.push(wf.ttfcMs);
    const dTps = wf?.decodeTps ?? c.tps;
    if (dTps !== undefined && dTps > 0) decodeTpsList.push(dTps);
    if (wf?.e2eTps !== undefined && wf.e2eTps > 0) e2eTpsList.push(wf.e2eTps);
    if (wf?.prefillTps !== undefined && wf.prefillTps > 0) {
      prefillTpsList.push(wf.prefillTps);
    }
    if (wf?.tpotMs !== undefined && wf.tpotMs > 0) tpotList.push(wf.tpotMs);
    if (wf?.itlP95Ms !== undefined) itlP95List.push(wf.itlP95Ms);
    const caseMaxItl = c.maxItlMs ?? wf?.maxItlMs;
    if (caseMaxItl !== undefined) maxItlList.push(caseMaxItl);
    totalStallCount += wf?.stallCount ?? 0;
    totalStallMs += wf?.totalStallMs ?? 0;

    const caseFakeCache = Boolean(
      c.usageAudit?.anomalies?.some((a) => /fake|fabricated.*cache/i.test(a)),
    );
    totalEffIn += kv.effectiveInput;
    totalCacheRead += kv.cacheRead;
    if (!caseFakeCache) {
      verifiedCacheRead += kv.cacheRead;
    }
    totalCacheCreate += kv.cacheCreate;
    totalReasoning += kv.reasoningTokens;
    totalOutFromCases += kv.outputTokens;

    if (
      !caseFakeCache &&
      c.usageAudit?.cacheReadObserved !== false &&
      c.usageAudit?.cacheSpeedupRatio &&
      c.usageAudit.cacheSpeedupRatio > 0
    ) {
      speedups.push(c.usageAudit.cacheSpeedupRatio);
    }
    if (caseFakeCache) {
      fakeCacheSuspected = true;
    }

    const bucket = protoMap.get(c.protocol) ?? {
      passed: 0,
      total: 0,
      ttfts: [],
      decodeTpsList: [],
      e2eTpsList: [],
      latencies: [],
      effIn: 0,
      cacheRead: 0,
      verifiedCacheRead: 0,
    };
    bucket.total += 1;
    bucket.effIn += kv.effectiveInput;
    bucket.cacheRead += kv.cacheRead;
    if (!caseFakeCache) {
      bucket.verifiedCacheRead += kv.cacheRead;
    }
    if (c.status === "passed") {
      bucket.passed += 1;
      bucket.latencies.push(c.durationMs);
      const caseTtft = c.ttftMs ?? wf?.ttftMs;
      if (caseTtft !== undefined) bucket.ttfts.push(caseTtft);
      const caseDecodeTps = wf?.decodeTps ?? c.tps;
      if (caseDecodeTps !== undefined && caseDecodeTps > 0) {
        bucket.decodeTpsList.push(caseDecodeTps);
      }
      if (wf?.e2eTps !== undefined && wf.e2eTps > 0) {
        bucket.e2eTpsList.push(wf.e2eTps);
      }
    }
    protoMap.set(c.protocol, bucket);
  }

  const ttftDistribution =
    detail.ttftDistribution && detail.ttftDistribution.count > 0
      ? detail.ttftDistribution
      : computeDist(ttfts);
  const ttfcDistribution =
    detail.ttfcDistribution && detail.ttfcDistribution.count > 0
      ? detail.ttfcDistribution
      : computeDist(ttfcs);

  const avgDecodeTps =
    detail.economics?.avgDecodeTps ?? avgDefined(decodeTpsList, 2);
  const avgE2eTps = detail.economics?.avgE2eTps ?? avgDefined(e2eTpsList, 2);
  const avgPrefillTps =
    detail.economics?.avgPrefillTps ?? avgDefined(prefillTpsList, 2);
  const avgTpotMs = detail.economics?.avgTpotMs ?? avgDefined(tpotList, 2);
  const caseIdSet = new Set(detail.cases.map((c) => c.caseId));
  const hasRetriedCases = detail.cases.some((c) => (c.attempts ?? 1) > 1);
  const auditedWires = wires.filter(
    (w) => !w.caseId.endsWith("::judge") && caseIdSet.has(w.caseId),
  );
  const frameItlSamples = !hasRetriedCases
    ? extractCompleteWireItlSamples(auditedWires)
    : undefined;
  const itlP95Ms =
    frameItlSamples && frameItlSamples.length > 0
      ? p95Defined(frameItlSamples)
      : p95Defined(itlP95List);
  const maxItlMs = maxDefined(maxItlList, 2);

  const hasJudgeCost = Boolean(
    detail.economics?.judgeCostUsd && detail.economics.judgeCostUsd > 0,
  );
  const totalInputTokens = hasJudgeCost
    ? Math.max(detail.economics?.totalInputTokens ?? 0, totalEffIn)
    : Math.max(
        detail.economics?.totalInputTokens ?? 0,
        detail.totalInputTokens,
        totalEffIn,
      );
  const totalOutputTokens = Math.max(
    detail.economics?.validOutputTokens ?? 0,
    detail.totalOutputTokens,
    totalOutFromCases,
  );
  const totalCacheReadTokens = Math.max(
    detail.economics?.totalCacheReadTokens ?? 0,
    totalCacheRead,
  );
  const totalCacheCreationTokens = Math.max(
    detail.economics?.totalCacheCreationTokens ?? 0,
    totalCacheCreate,
  );
  const totalReasoningTokens = Math.max(
    detail.economics?.totalReasoningTokens ?? 0,
    totalReasoning,
  );

  const totalEstimatedCostUsd =
    detail.economics?.totalEstimatedCostUsd ?? detail.estimatedCostUsd;
  const effectiveUsdPer1MOutput =
    detail.economics?.effectiveUsdPer1MOutput ??
    (totalOutputTokens > 0
      ? round((totalEstimatedCostUsd / totalOutputTokens) * 1_000_000, 2)
      : undefined);
  const primaryTps = avgDecodeTps ?? avgE2eTps;
  const tpsPerUsd =
    detail.economics?.tpsPerUsd ??
    (primaryTps !== undefined &&
    effectiveUsdPer1MOutput !== undefined &&
    effectiveUsdPer1MOutput > 0
      ? round(primaryTps / effectiveUsdPer1MOutput, 2)
      : undefined);

  const verifiedHitRatePct =
    verifiedCacheRead > 0 && totalInputTokens > 0
      ? Math.min(100, round((verifiedCacheRead / totalInputTokens) * 100, 1))
      : 0;
  const computedCacheHitRatePct =
    verifiedCacheRead > 0 && totalInputTokens > 0
      ? verifiedHitRatePct
      : totalCacheReadTokens > 0 && totalInputTokens > 0
        ? 0
        : undefined;
  const cacheHitRatePct =
    detail.cases.length > 0 && totalInputTokens > 0
      ? computedCacheHitRatePct
      : (detail.economics?.cacheHitRatePct ?? computedCacheHitRatePct);
  const computedCacheSavingsPct =
    verifiedHitRatePct > 0
      ? Math.min(90, round(verifiedHitRatePct * 0.9, 1))
      : totalCacheReadTokens > 0
        ? 0
        : undefined;
  const cacheSavingsPct =
    detail.cases.length > 0 && totalInputTokens > 0
      ? computedCacheSavingsPct
      : (detail.economics?.cacheSavingsPct ?? computedCacheSavingsPct);
  const cacheSpeedupRatio =
    detail.cases.length > 0
      ? avgDefined(speedups, 2)
      : totalCacheReadTokens > 0
        ? (detail.economics?.cacheSpeedupRatio ?? avgDefined(speedups, 2))
        : avgDefined(speedups, 2);
  const reasoningSharePct =
    totalReasoningTokens > 0 && totalOutputTokens > 0
      ? Math.min(
          100,
          round((totalReasoningTokens / totalOutputTokens) * 100, 1),
        )
      : undefined;

  const protocolBreakdown: ProtocolCheckBreakdown[] = [
    ...protoMap.entries(),
  ].map(([protocol, b]) => ({
    protocol,
    passed: b.passed,
    total: b.total,
    ttftMs: avgDefined(b.ttfts, 1),
    tps: avgDefined(b.decodeTpsList, 1) ?? avgDefined(b.e2eTpsList, 1),
    latencyMs: avgDefined(b.latencies, 1),
    cacheReadTokens: b.cacheRead > 0 ? b.cacheRead : undefined,
    cacheHitRatePct:
      b.verifiedCacheRead > 0 && b.effIn > 0
        ? Math.min(100, round((b.verifiedCacheRead / b.effIn) * 100, 1))
        : b.cacheRead > 0 && b.effIn > 0
          ? 0
          : undefined,
  }));

  return {
    ttftDistribution,
    ttfcDistribution,
    avgDecodeTps,
    avgE2eTps,
    avgPrefillTps,
    avgTpotMs,
    itlP95Ms,
    maxItlMs,
    totalStallCount,
    totalStallMs: round(totalStallMs, 1),
    totalEstimatedCostUsd,
    effectiveUsdPer1MOutput,
    tpsPerUsd,
    totalInputTokens,
    totalOutputTokens,
    totalCacheReadTokens,
    totalCacheCreationTokens,
    totalReasoningTokens,
    reasoningSharePct,
    cacheHitRatePct,
    cacheSavingsPct,
    cacheSpeedupRatio,
    fakeCacheSuspected,
    errorBreakdown,
    protocolBreakdown,
  };
}

export interface AgentStepTelemetryRow {
  caseId: string;
  protocol: ProtocolId;
  driver: string;
  stepIndex: number;
  durationMs: number;
  ok: boolean;
  summary: string;
  inputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
  cacheHitRatePct?: number;
  outputTokens: number;
  reasoningTokens: number;
}

export function extractAgentStepTelemetry(
  cases: readonly CaseResult[],
): AgentStepTelemetryRow[] {
  const rows: AgentStepTelemetryRow[] = [];
  for (const c of cases) {
    const rawSteps = c.metrics?.steps;
    if (!Array.isArray(rawSteps)) continue;
    for (const raw of rawSteps) {
      if (!raw || typeof raw !== "object") continue;
      const step = raw as Record<string, unknown>;
      const usage =
        step.usage && typeof step.usage === "object"
          ? (step.usage as UsageMetrics)
          : undefined;
      const effIn = computeEffectiveInputTokens(usage, c.protocol);
      const cacheRead = Math.max(0, usage?.cacheReadInputTokens ?? 0);
      const cacheCreate = Math.max(0, usage?.cacheCreationInputTokens ?? 0);
      rows.push({
        caseId: c.caseId,
        protocol: c.protocol,
        driver: c.driver,
        stepIndex: Number(step.stepIndex ?? rows.length),
        durationMs: Number(step.durationMs ?? 0),
        ok: step.ok !== false,
        summary: String(step.summary ?? ""),
        inputTokens: effIn,
        cacheReadTokens: cacheRead,
        cacheCreateTokens: cacheCreate,
        cacheHitRatePct:
          cacheRead > 0 && effIn > 0
            ? Math.min(100, round((cacheRead / effIn) * 100, 1))
            : undefined,
        outputTokens: Math.max(0, usage?.outputTokens ?? 0),
        reasoningTokens: Math.max(0, usage?.reasoningTokens ?? 0),
      });
    }
  }
  return rows;
}

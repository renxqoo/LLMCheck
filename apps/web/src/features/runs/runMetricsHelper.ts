import type { Locale } from "../../shared/i18n/index.tsx";
import {
  computeLatencyDistribution,
  effectiveInputTokens,
  effectiveOutputTokens,
  extractCompleteWireItlSamples,
  isFakeCacheAnomalies,
  roundDigits,
  synthesizeWaterfallFromWires,
  type CaseResult,
  type LatencyDistribution,
  type LatencyWaterfall,
  type ProtocolCheckBreakdown,
  type ProtocolId,
  type RunDetail,
  type UsageMetrics,
  type WireExchange,
} from "@llmcheck/spec";

function round(n: number, digits = 2): number {
  return roundDigits(n, digits);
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
  const dist = computeLatencyDistribution(values);
  return dist.count > 0 ? dist : undefined;
}

/**
 * Protocol-aware effective input token calculation delegating to the canonical
 * `@llmcheck/spec` implementation shared across protocols, core, and Web UI.
 */
export function computeEffectiveInputTokens(
  usage: UsageMetrics | undefined,
  protocol?: ProtocolId,
): number {
  return effectiveInputTokens(usage, protocol);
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
  const outputTokens = effectiveOutputTokens(c.usage, c.protocol);
  const reasoningTokens = Math.max(0, c.usage?.reasoningTokens ?? 0);
  const cacheHitRatePct =
    cacheRead > 0 && effIn > 0
      ? Math.min(100, round((cacheRead / effIn) * 100, 1))
      : undefined;
  const reasoningSharePct =
    reasoningTokens > 0 && outputTokens > 0
      ? Math.min(100, round((reasoningTokens / outputTokens) * 100, 1))
      : undefined;
  const fakeCache = isFakeCacheAnomalies(c.usageAudit?.anomalies);
  const speedupRatio =
    c.usageAudit?.cacheReadObserved === false || fakeCache
      ? undefined
      : c.usageAudit?.cacheSpeedupRatio;
  const cacheSavingsPct = fakeCache ? 0 : c.usageAudit?.cacheSavingsPct;

  return {
    effectiveInput: effIn,
    cacheRead,
    cacheCreate,
    cacheHitRatePct: fakeCache && cacheRead > 0 ? 0 : cacheHitRatePct,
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
 * (such as `long-task` or `fingerprint`) from their final-attempt HTTP 2xx wires
 * using the canonical `@llmcheck/spec` synthesizer.
 */
export function resolveCaseWaterfall(
  c: CaseResult,
  wires: readonly WireExchange[] = [],
): LatencyWaterfall | undefined {
  if (c.waterfall) return c.waterfall;
  const caseWireSet =
    c.wireIds && c.wireIds.length > 0 ? new Set(c.wireIds) : undefined;
  let matching = wires.filter(
    (w) =>
      w.caseId === c.caseId &&
      (!caseWireSet || caseWireSet.has(w.id)) &&
      !w.error &&
      !w.hasProtocolError &&
      w.statusCode !== undefined &&
      w.statusCode >= 200 &&
      w.statusCode < 300,
  );
  if (matching.length === 0 && caseWireSet) {
    matching = wires.filter(
      (w) =>
        w.caseId === c.caseId &&
        !w.error &&
        !w.hasProtocolError &&
        w.statusCode !== undefined &&
        w.statusCode >= 200 &&
        w.statusCode < 300,
    );
  }
  return synthesizeWaterfallFromWires(
    matching,
    c.durationMs,
    c.usage,
    c.protocol,
  );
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
  targetCostUsd: number;
  judgeCostUsd?: number;
  localEstimatedCostUsd?: number;
  pricingMultiplier?: number;
  fallbackPricingModels?: readonly string[];
  effectiveUsdPer1MOutput?: number;
  tpsPerUsd?: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  validOutputTokens?: number;
  judgeInputTokens?: number;
  judgeOutputTokens?: number;
  totalCacheReadTokens: number;
  totalCacheCreationTokens: number;
  totalReasoningTokens: number;
  reasoningSharePct?: number;
  cacheHitRatePct?: number;
  cacheSavingsPct?: number;
  cacheSpeedupRatio?: number;
  fakeCacheSuspected: boolean;
  errorBreakdown: Record<string, number>;
  protocolBreakdown: (ProtocolCheckBreakdown & {
    avgDecodeTps?: number;
    avgE2eTps?: number;
    fakeCacheSuspected: boolean;
  })[];
}

export function formatRunMeasurements(m: EnrichedRunMetrics, locale: Locale) {
  const zh = locale === "zh";
  const decode = {
    label: zh ? "平均解码速度" : "Avg Decode TPS",
    value: m.avgDecodeTps === undefined ? "—" : `${m.avgDecodeTps} tok/s`,
  };
  const e2e = {
    label: zh ? "平均端到端吞吐" : "Avg E2E TPS",
    value: m.avgE2eTps === undefined ? "—" : `${m.avgE2eTps} tok/s`,
  };
  const primary =
    m.avgDecodeTps !== undefined
      ? decode
      : m.avgE2eTps !== undefined
        ? e2e
        : { label: zh ? "平均吞吐" : "Avg TPS", value: "—" };
  const cacheRate =
    m.cacheHitRatePct === undefined ? "—" : `${m.cacheHitRatePct.toFixed(1)}%`;
  // Historic summaries may retain a percentage without raw token counts.
  const cacheRead =
    m.totalCacheReadTokens > 0 || m.cacheHitRatePct === 0
      ? m.totalCacheReadTokens.toLocaleString()
      : "—";
  const cacheSavings =
    m.cacheSavingsPct === undefined
      ? ""
      : ` · ${zh ? "估算省" : "est. save"} ${m.cacheSavingsPct}%`;
  let cacheCaption = zh ? "暂无缓存数据" : "No cache data";
  if (m.cacheHitRatePct !== undefined) {
    const prefix = m.fakeCacheSuspected
      ? zh
        ? "疑似伪缓存 · 报读"
        : "Suspected fake · read"
      : zh
        ? "命中读"
        : "Read";
    cacheCaption =
      m.cacheHitRatePct === 0 && !m.totalCacheReadTokens
        ? zh
          ? "未检测到缓存命中"
          : "No cache hits"
        : `${prefix} ${cacheRead}${cacheSavings}`;
  }
  return {
    decode,
    e2e,
    primary,
    cacheRate,
    cacheRead,
    cacheCaption,
    cacheSavings,
  };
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

    // For multi-wire cases without case-level ttft, include individual 2xx streaming wire TTFTs
    // (never mix non-streaming TTFB into TTFT distribution).
    if (c.ttftMs !== undefined) {
      ttfts.push(c.ttftMs);
    } else if (c.waterfall?.ttftMs !== undefined) {
      ttfts.push(c.waterfall.ttftMs);
    } else {
      const caseWireSet =
        c.wireIds && c.wireIds.length > 0 ? new Set(c.wireIds) : undefined;
      const wireTtfts = wires
        .filter(
          (w) =>
            w.caseId === c.caseId &&
            (!caseWireSet || caseWireSet.has(w.id)) &&
            !w.error &&
            !w.hasProtocolError &&
            w.statusCode !== undefined &&
            w.statusCode >= 200 &&
            w.statusCode < 300 &&
            w.sseStats?.isEventStream === true,
        )
        .map((w) => w.timings.ttftMs)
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

    const caseFakeCache = isFakeCacheAnomalies(c.usageAudit?.anomalies);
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
    if (c.status === "passed" || c.status === "flaky") {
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
  // Scope wire ITL pooling strictly to non-retried cases because `CaseResult.wireIds` retains
  // all attempt wires for debugging; if any case retried, fall back to per-case `waterfall.itlP95Ms`
  // (which `case-runner.ts` computes strictly from `finalAttemptWires`) so discarded attempts never pollute ITL.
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

  // Detect AI judge token activity even when judge pricing is configured to $0 (free/local judge)
  const judgeInputTokens = detail.economics?.judgeInputTokens;
  const judgeOutputTokens = detail.economics?.judgeOutputTokens;
  const hasJudgeUsage = Boolean(
    (detail.economics?.judgeCostUsd ?? 0) > 0 ||
    (judgeInputTokens ?? 0) > 0 ||
    (judgeOutputTokens ?? 0) > 0,
  );
  const totalInputTokens = hasJudgeUsage
    ? Math.max(detail.economics?.totalInputTokens ?? 0, totalEffIn)
    : Math.max(
        detail.economics?.totalInputTokens ?? 0,
        detail.totalInputTokens,
        totalEffIn,
      );
  const econTargetOut =
    detail.economics?.targetOutputTokens ?? detail.economics?.validOutputTokens;
  const totalOutputTokens = hasJudgeUsage
    ? Math.max(econTargetOut ?? 0, totalOutFromCases)
    : Math.max(econTargetOut ?? 0, detail.totalOutputTokens, totalOutFromCases);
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
  const judgeCostUsd = detail.economics?.judgeCostUsd;
  const targetCostUsd =
    detail.economics?.targetCostUsd ??
    Math.max(0, round(totalEstimatedCostUsd - (judgeCostUsd ?? 0), 6));
  // Treat backend `detail.economics` as authoritative when present (e.g. when validOutputTokens === 0
  // on a 100%-failed run, never fabricate $/1M or TPS/$ from failed output tokens).
  const effectiveUsdPer1MOutput = detail.economics
    ? detail.economics.effectiveUsdPer1MOutput
    : totalOutputTokens > 0
      ? round((targetCostUsd / totalOutputTokens) * 1_000_000, 2)
      : undefined;
  const primaryTps = avgDecodeTps ?? avgE2eTps;
  const tpsPerUsd = detail.economics
    ? detail.economics.tpsPerUsd
    : primaryTps !== undefined &&
        effectiveUsdPer1MOutput !== undefined &&
        effectiveUsdPer1MOutput > 0
      ? round(primaryTps / effectiveUsdPer1MOutput, 2)
      : undefined;

  const liveHitRatePct =
    totalInputTokens > 0
      ? Math.min(100, round((verifiedCacheRead / totalInputTokens) * 100, 1))
      : undefined;
  const cacheHitRatePct = detail.economics?.cacheHitRatePct ?? liveHitRatePct;
  const cacheSavingsPct = detail.economics
    ? detail.economics.cacheSavingsPct
    : undefined;
  const cacheSpeedupRatio = detail.economics
    ? detail.economics.cacheSpeedupRatio
    : avgDefined(speedups, 2);
  const reasoningSharePct =
    totalReasoningTokens > 0 && totalOutputTokens > 0
      ? Math.min(
          100,
          round((totalReasoningTokens / totalOutputTokens) * 100, 1),
        )
      : undefined;

  const protocolBreakdown = [...protoMap.entries()].map(([protocol, b]) => ({
    protocol,
    passed: b.passed,
    total: b.total,
    ttftMs: avgDefined(b.ttfts, 1),
    avgDecodeTps: avgDefined(b.decodeTpsList, 1),
    avgE2eTps: avgDefined(b.e2eTpsList, 1),
    fakeCacheSuspected: b.cacheRead > b.verifiedCacheRead,
    tps: avgDefined(b.decodeTpsList, 1) ?? avgDefined(b.e2eTpsList, 1),
    latencyMs: avgDefined(b.latencies, 1),
    effectiveInputTokens: b.effIn > 0 ? b.effIn : undefined,
    verifiedCacheReadTokens:
      b.verifiedCacheRead > 0 ? b.verifiedCacheRead : undefined,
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
    targetCostUsd,
    judgeCostUsd,
    localEstimatedCostUsd: detail.economics?.localEstimatedCostUsd,
    pricingMultiplier: detail.economics?.pricingMultiplier,
    fallbackPricingModels: detail.economics?.fallbackPricingModels,
    effectiveUsdPer1MOutput,
    tpsPerUsd,
    totalInputTokens,
    totalOutputTokens,
    validOutputTokens: detail.economics?.validOutputTokens,
    judgeInputTokens,
    judgeOutputTokens,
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
        outputTokens: effectiveOutputTokens(usage, c.protocol),
        reasoningTokens: Math.max(0, usage?.reasoningTokens ?? 0),
      });
    }
  }
  return rows;
}

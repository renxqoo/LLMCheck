import {
  effectiveInputTokens,
  effectiveOutputTokens,
  summarizeCache,
  avgDefined,
  maxDefined,
  p95Defined,
  extractCompleteWireItlSamples,
  computeLatencyDistribution,
  synthesizeWaterfallFromWires,
} from "@llmcheck/protocols/usage";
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
import type { Locale } from "../../shared/i18n/index.tsx";

function round(n: number, digits = 2): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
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
  const {
    input: effIn,
    read: cacheRead,
    created: cacheCreate,
    suspicious: fakeCache,
    hitRatePct: cacheHitRatePct,
    savingsPct: cacheSavingsPct,
    speedupRatio,
  } = summarizeCache([c]);
  const outputTokens = effectiveOutputTokens(c.usage ?? {}, c.protocol);
  const reasoningTokens = Math.max(0, c.usage?.reasoningTokens ?? 0);
  const reasoningSharePct =
    reasoningTokens > 0 && outputTokens > 0
      ? Math.min(100, round((reasoningTokens / outputTokens) * 100, 1))
      : undefined;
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
  return synthesizeWaterfallFromWires(
    wires.filter((w) => w.caseId === c.caseId),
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
  protocolBreakdown: (ProtocolCheckBreakdown & {
    fakeCacheSuspected: boolean;
    avgDecodeTps?: number;
    avgE2eTps?: number;
  })[];
}

/** Compact cards have one throughput slot. Keep its label with its observation. */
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
  const errorBreakdown: Record<string, number> = {
    ...(detail.errorBreakdown ?? {}),
  };

  let totalStallCount = 0;
  let totalStallMs = 0;
  let totalReasoning = 0;
  let totalOutFromCases = 0;

  const protoMap = new Map<
    ProtocolId,
    {
      passed: number;
      total: number;
      ttfts: number[];
      decodeTpsList: number[];
      e2eTpsList: number[];
      latencies: number[];
      cases: CaseResult[];
    }
  >();

  for (const c of detail.cases) {
    const wf = resolveCaseWaterfall(c, wires);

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

    totalReasoning += c.usage?.reasoningTokens ?? 0;
    totalOutFromCases += effectiveOutputTokens(c.usage ?? {}, c.protocol);

    const bucket = protoMap.get(c.protocol) ?? {
      passed: 0,
      total: 0,
      ttfts: [],
      decodeTpsList: [],
      e2eTpsList: [],
      latencies: [],
      cases: [],
    };
    bucket.total++;
    bucket.cases.push(c);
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
      : ttfts.length
        ? computeLatencyDistribution(ttfts)
        : undefined;
  const ttfcDistribution =
    detail.ttfcDistribution && detail.ttfcDistribution.count > 0
      ? detail.ttfcDistribution
      : ttfcs.length
        ? computeLatencyDistribution(ttfcs)
        : undefined;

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

  // The backend has already subtracted AI judge usage from these counters.
  const cache = summarizeCache(
    detail.cases,
    detail.economics?.totalInputTokens ?? detail.totalInputTokens,
  );
  const totalInputTokens = cache.input;
  const fakeCacheSuspected = cache.suspicious;
  const totalOutputTokens = Math.max(
    detail.economics?.validOutputTokens ?? detail.totalOutputTokens,
    totalOutFromCases,
  );
  const totalCacheReadTokens = Math.max(
    detail.economics?.totalCacheReadTokens ?? 0,
    cache.read,
  );
  const totalCacheCreationTokens = Math.max(
    detail.economics?.totalCacheCreationTokens ?? 0,
    cache.created,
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

  const cacheHitRatePct = detail.cases.length
    ? cache.hitRatePct
    : detail.economics?.cacheHitRatePct;
  const cacheSavingsPct = detail.cases.length
    ? cache.savingsPct
    : detail.economics?.cacheSavingsPct;
  const cacheSpeedupRatio = detail.cases.length
    ? cache.speedupRatio
    : detail.economics?.cacheSpeedupRatio;
  const reasoningSharePct =
    totalReasoningTokens > 0 && totalOutputTokens > 0
      ? Math.min(
          100,
          round((totalReasoningTokens / totalOutputTokens) * 100, 1),
        )
      : undefined;

  const protocolBreakdown = [...protoMap.entries()].map(([protocol, b]) => {
    const group = summarizeCache(b.cases);
    const avgDecodeTps = avgDefined(b.decodeTpsList, 1);
    const avgE2eTps = avgDefined(b.e2eTpsList, 1);
    return {
      protocol,
      passed: b.passed,
      total: b.total,
      ttftMs: avgDefined(b.ttfts, 1),
      tps: avgDecodeTps ?? avgE2eTps,
      avgDecodeTps,
      avgE2eTps,
      latencyMs: avgDefined(b.latencies, 1),
      cacheReadTokens: group.read || undefined,
      cacheHitRatePct: group.hitRatePct,
      fakeCacheSuspected: group.suspicious,
    };
  });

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
      const effIn = effectiveInputTokens(usage ?? {}, c.protocol);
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
        outputTokens: effectiveOutputTokens(usage ?? {}, c.protocol),
        reasoningTokens: Math.max(0, usage?.reasoningTokens ?? 0),
      });
    }
  }
  return rows;
}

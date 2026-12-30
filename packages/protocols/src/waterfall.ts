import type {
  LatencyDistribution,
  LatencyWaterfall,
  ProtocolId,
  UsageMetrics,
  WireSseFrame,
} from "@llmcheck/spec";
import { getProtocolAdapter } from "./adapters/registry.ts";
import { parseJsonObject } from "./json.ts";
import { effectiveOutputTokens } from "./usage/accounting.ts";

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function clampMs(v: number | undefined, maxMs: number): number | undefined {
  if (v === undefined || !Number.isFinite(v)) return undefined;
  return round2(Math.min(maxMs, Math.max(0, v)));
}

/**
 * Inspects protocol-specific SSE frames via the registered `ProtocolAdapter`
 * to extract exact timestamps (ms since request start) for first reasoning
 * token (TTFR) and first visible content / tool token (TTFC).
 */
export function extractStreamStageTimestamps(
  protocol: ProtocolId,
  frames: readonly WireSseFrame[],
): {
  ttfrMs?: number;
  ttfcMs?: number;
  maxEventGapPhase?: LatencyWaterfall["maxEventGapPhase"];
  maxVisibleGapMs?: number;
  contentFrames: number;
  visibleFrames: number;
  totalOutputChars: number;
  visibleChars: number;
} {
  const adapter = getProtocolAdapter(protocol);
  let ttfrMs: number | undefined;
  let ttfcMs: number | undefined;
  let contentFrames = 0;
  let visibleFrames = 0;
  let totalOutputChars = 0;
  let visibleChars = 0;

  let lastVisibleMs: number | undefined;
  let maxVisibleGapMs: number | undefined;
  let eventCount = 0;
  let largestGapMs = -1;
  let largestGapEnd = 0;
  let firstVisibleEvent = 0;
  let lastVisibleEvent = 0;

  const markVisible = (atMs: number) => {
    if (lastVisibleMs === undefined) {
      firstVisibleEvent = eventCount;
      ttfcMs = atMs;
    } else {
      maxVisibleGapMs = Math.max(maxVisibleGapMs ?? 0, atMs - lastVisibleMs);
    }
    lastVisibleEvent = eventCount;
    lastVisibleMs = atMs;
    visibleFrames += 1;
  };

  for (const frame of frames) {
    if (frame.isComment) continue;
    // The first delta measures request latency. Subsequent deltas use the
    // previous non-comment event, including heartbeats and terminal events.
    eventCount += 1;
    if (eventCount > 1 && frame.deltaMs > largestGapMs) {
      largestGapMs = frame.deltaMs;
      largestGapEnd = eventCount;
    }
    const trimmed = frame.data.trim();
    if (!trimmed || trimmed === "[DONE]") continue;
    const obj = parseJsonObject(trimmed);
    if (!obj) continue;

    const classified = adapter.classifyStreamFrame(frame, obj);
    if (classified.onlyIfFirstVisible && ttfcMs !== undefined) continue;

    if (classified.hasReasoning && ttfrMs === undefined) {
      ttfrMs = frame.receivedAtMs;
    }
    if (classified.hasVisible) {
      markVisible(frame.receivedAtMs);
      visibleChars +=
        classified.visibleChars ??
        (classified.hasReasoning ? 0 : classified.outputChars);
    }
    if (classified.hasReasoning || classified.hasVisible) {
      contentFrames += 1;
      totalOutputChars += classified.outputChars;
    }
  }

  let maxEventGapPhase: LatencyWaterfall["maxEventGapPhase"];
  if (largestGapEnd > 0) {
    if (!firstVisibleEvent) maxEventGapPhase = "no_output";
    else if (largestGapEnd <= firstVisibleEvent)
      maxEventGapPhase = "before_output";
    else if (largestGapEnd > lastVisibleEvent)
      maxEventGapPhase = "after_output";
    else maxEventGapPhase = "during_output";
  }

  return {
    ttfrMs,
    ttfcMs,
    contentFrames,
    visibleFrames,
    totalOutputChars,
    visibleChars,
    maxEventGapPhase,
    maxVisibleGapMs:
      maxVisibleGapMs === undefined ? undefined : round2(maxVisibleGapMs),
  };
}

export function computeLatencyWaterfall(params: {
  protocol: ProtocolId;
  ttfbMs?: number;
  ttftMs?: number;
  totalMs: number;
  usage: UsageMetrics;
  frames?: readonly WireSseFrame[];
  itlStats?: {
    avgItlMs?: number;
    p50ItlMs?: number;
    p95ItlMs?: number;
    maxItlMs?: number;
    stallCount?: number;
    totalStallMs?: number;
  };
  outputTextLength: number;
}): LatencyWaterfall {
  const hasFrames = Boolean(params.frames && params.frames.length > 0);
  const stage = params.frames
    ? extractStreamStageTimestamps(params.protocol, params.frames)
    : {
        ttfrMs: undefined,
        ttfcMs: undefined,
        contentFrames: 0,
        visibleFrames: 0,
        totalOutputChars: params.outputTextLength,
        visibleChars: 0,
      };

  const totalMs = round2(
    Math.max(0.01, Number.isFinite(params.totalMs) ? params.totalMs : 0.01),
  );
  const ttfbMs = clampMs(params.ttfbMs, totalMs);
  const floorMs = ttfbMs ?? 0;
  const clampStageMs = (v: number | undefined): number | undefined => {
    const c = clampMs(v, totalMs);
    return c === undefined ? undefined : round2(Math.max(floorMs, c));
  };
  const ttfrMs = clampStageMs(stage.ttfrMs);
  // Only fall back to params.ttftMs for ttfcMs when no reasoning-only stream occurred
  const rawTtfc =
    stage.ttfcMs !== undefined
      ? stage.ttfcMs
      : ttfrMs === undefined && !hasFrames
        ? params.ttftMs
        : undefined;
  const ttfcMs = clampStageMs(rawTtfc);

  const earliestToken =
    ttfrMs !== undefined && ttfcMs !== undefined
      ? Math.min(ttfrMs, ttfcMs)
      : (ttfrMs ?? ttfcMs ?? clampStageMs(params.ttftMs));
  const ttftMs =
    earliestToken !== undefined
      ? round2(Math.min(totalMs, Math.max(floorMs, earliestToken)))
      : undefined;

  const thinkingDurationMs =
    ttfrMs !== undefined && ttfcMs !== undefined && ttfcMs >= ttfrMs
      ? round2(ttfcMs - ttfrMs)
      : undefined;

  const decodeStart = ttfcMs ?? ttftMs ?? ttfbMs ?? 0;
  const rawDecodeDurationMs = Math.max(0, totalMs - decodeStart);
  // Guarantee 0 < decodeDurationMs <= totalMs
  const decodeDurationMs = round2(
    Math.min(totalMs, Math.max(0.01, rawDecodeDurationMs)),
  );

  const outTokens = effectiveOutputTokens(params.usage);
  const reasoningTokens =
    typeof params.usage.reasoningTokens === "number" &&
    Number.isFinite(params.usage.reasoningTokens) &&
    params.usage.reasoningTokens > 0
      ? params.usage.reasoningTokens
      : 0;
  const inTokens =
    typeof params.usage.inputTokens === "number" &&
    Number.isFinite(params.usage.inputTokens) &&
    params.usage.inputTokens > 0
      ? params.usage.inputTokens
      : 0;

  // When thinking duration is separated from decode duration, use visible output tokens for decode TPS
  const visibleDecodeTokens =
    thinkingDurationMs !== undefined &&
    reasoningTokens > 0 &&
    outTokens > reasoningTokens
      ? outTokens - reasoningTokens
      : outTokens;

  // Only compute streaming decodeTps / tpotMs when there is a genuine multi-frame streaming
  // decode window (>= 2 frames in the measured decode phase and >= 5ms elapsed after decodeStart).
  const decodePhaseFrames =
    thinkingDurationMs !== undefined
      ? stage.visibleFrames
      : stage.contentFrames;
  const hasMeasurableDecode =
    hasFrames && decodePhaseFrames >= 2 && rawDecodeDurationMs >= 5;

  const decodeTps =
    hasMeasurableDecode && visibleDecodeTokens > 0
      ? round2(visibleDecodeTokens / (decodeDurationMs / 1000))
      : undefined;
  const e2eTps =
    outTokens > 0 ? round2(outTokens / (totalMs / 1000)) : undefined;
  const prefillTps =
    inTokens > 0 && ttftMs !== undefined && ttftMs > 0
      ? round2(inTokens / (ttftMs / 1000))
      : undefined;
  const tpotMs =
    hasMeasurableDecode && visibleDecodeTokens > 1
      ? round2(decodeDurationMs / (visibleDecodeTokens - 1))
      : undefined;

  const frameCount = hasFrames
    ? stage.contentFrames
    : (params.frames?.length ?? 0);
  const chars = stage.totalOutputChars || params.outputTextLength;
  const avgCharsPerFrame =
    frameCount > 0 ? round2(chars / frameCount) : undefined;

  // Fake streaming detector: relay buffers a substantial visible response
  // (>= 120 visible chars) then flushes the whole stream in 1-2 frames near totalMs.
  // Single-frame reasoning summaries paired with a short answer (e.g. "S9") must not trigger this.
  const fakeStreamingDetected = Boolean(
    params.frames &&
    params.frames.length > 0 &&
    stage.visibleChars >= 120 &&
    stage.visibleFrames >= 1 &&
    stage.visibleFrames <= 2 &&
    stage.contentFrames <= 2 &&
    ttftMs !== undefined &&
    totalMs >= 50 &&
    ttftMs / totalMs >= 0.85,
  );

  return {
    ttfbMs,
    ttftMs,
    ttfrMs,
    ttfcMs,
    thinkingDurationMs,
    decodeDurationMs,
    totalMs,
    decodeTps,
    e2eTps,
    prefillTps,
    tpotMs,
    itlAvgMs: params.itlStats?.avgItlMs,
    itlP50Ms: params.itlStats?.p50ItlMs,
    itlP95Ms: params.itlStats?.p95ItlMs,
    maxItlMs: params.itlStats?.maxItlMs,
    maxEventGapPhase: stage.maxEventGapPhase,
    maxVisibleGapMs: stage.maxVisibleGapMs,
    stallCount: params.itlStats?.stallCount ?? 0,
    totalStallMs: params.itlStats?.totalStallMs ?? 0,
    frameCount,
    avgCharsPerFrame,
    fakeStreamingDetected,
  };
}

export function computeLatencyDistribution(
  samples: readonly number[],
): LatencyDistribution {
  const clean = samples
    .filter((v) => Number.isFinite(v) && v >= 0)
    .sort((a, b) => a - b);
  if (clean.length === 0) return { count: 0 };

  const pct = (p: number) => {
    const idx = Math.min(
      clean.length - 1,
      Math.max(0, Math.ceil((p / 100) * clean.length) - 1),
    );
    return round2(clean[idx]!);
  };
  const avg = clean.reduce((s, v) => s + v, 0) / clean.length;
  const variance = clean.reduce((s, v) => s + (v - avg) ** 2, 0) / clean.length;

  return {
    count: clean.length,
    minMs: round2(clean[0]!),
    avgMs: round2(avg),
    p50Ms: pct(50),
    p90Ms: pct(90),
    p95Ms: pct(95),
    p99Ms: pct(99),
    maxMs: round2(clean[clean.length - 1]!),
    stddevMs: round2(Math.sqrt(variance)),
  };
}

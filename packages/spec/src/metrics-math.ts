import type { UsageMetrics } from "./audit.ts";
import type { LatencyDistribution, LatencyWaterfall } from "./diagnostics.ts";
import type { ProtocolId } from "./protocols.ts";
import type { WireExchange } from "./wire.ts";

const FAKE_CACHE_ANOMALY_RE = /(?:fake|fabricated).*cache/i;

export function roundDigits(value: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

export function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function nonNegFinite(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : 0;
}

function definedFinite(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

/**
 * Canonical predicate identifying fabricated/fake prompt cache anomalies
 * across scoring, evaluation, channel checks, and Web UI.
 */
export function isFakeCacheAnomalies(
  anomalies: readonly string[] | undefined,
): boolean {
  return Boolean(anomalies?.some((a) => FAKE_CACHE_ANOMALY_RE.test(a)));
}

/**
 * Determines whether `usage.outputTokens` excludes `usage.reasoningTokens`:
 * - Gemini (`gemini-generate`): `candidatesTokenCount` EXCLUDES `thoughtsTokenCount`.
 * - OpenAI & Anthropic: `completion_tokens` / `output_tokens` INCLUDE reasoning/thinking tokens.
 * - Without protocol context: reconciles against `totalTokens` when present.
 */
export function isReasoningExclusiveUsage(
  usage: UsageMetrics,
  protocol?: ProtocolId,
): boolean {
  const reasoning = nonNegFinite(usage.reasoningTokens);
  if (reasoning <= 0) return false;
  if (protocol === "gemini-generate") return true;
  if (
    protocol === "openai-chat" ||
    protocol === "openai-responses" ||
    protocol === "anthropic-messages"
  ) {
    return false;
  }
  const out = nonNegFinite(usage.outputTokens);
  const input =
    nonNegFinite(usage.inputTokens) + nonNegFinite(usage.toolInputTokens);
  const cacheCreate = nonNegFinite(usage.cacheCreationInputTokens);
  const cacheRead = nonNegFinite(usage.cacheReadInputTokens);
  const total = usage.totalTokens;
  if (total !== undefined && Number.isFinite(total)) {
    const exclusiveDiff = Math.abs(
      input + cacheCreate + cacheRead + out + reasoning - total,
    );
    const exclusiveNoCacheDiff = Math.abs(input + out + reasoning - total);
    const inclusiveWithCacheDiff = Math.abs(
      input + cacheCreate + cacheRead + out - total,
    );
    const inclusiveDiff = Math.abs(input + out - total);
    return (
      Math.min(exclusiveDiff, exclusiveNoCacheDiff) <
      Math.min(inclusiveDiff, inclusiveWithCacheDiff)
    );
  }
  return false;
}

export function effectiveOutputTokens(
  usage: UsageMetrics | undefined,
  protocol?: ProtocolId,
): number {
  if (!usage) return 0;
  const out = nonNegFinite(usage.outputTokens);
  const reasoning = nonNegFinite(usage.reasoningTokens);
  if (isReasoningExclusiveUsage(usage, protocol)) {
    return out + reasoning;
  }
  return Math.max(out, reasoning);
}

/**
 * Determines whether `usage.inputTokens` excludes cached input tokens:
 * - Anthropic `input_tokens` EXCLUDES `cache_creation_input_tokens` and `cache_read_input_tokens`.
 * - OpenAI & Gemini `input_tokens` / `promptTokenCount` INCLUDE `cached_tokens` / `cachedContentTokenCount`.
 */
export function isCacheExclusiveUsage(
  usage: UsageMetrics,
  protocol?: ProtocolId,
): boolean {
  if (protocol === "anthropic-messages") return true;
  if (protocol === "gemini-generate") return false;
  const cacheCreate = nonNegFinite(usage.cacheCreationInputTokens);
  const cachedRead = nonNegFinite(usage.cacheReadInputTokens);
  const input = nonNegFinite(usage.inputTokens);
  // Without protocol context, cacheCreationInputTokens follows Anthropic-style exclusive accounting.
  if (protocol === undefined && cacheCreate > 0) return true;
  // If cacheRead strictly exceeds inputTokens (e.g. pi-agent on Responses API), or both
  // cacheRead & cacheCreate are positive with input === 0, inputTokens cannot include them.
  if (cachedRead > input && (input > 0 || cacheCreate > 0)) return true;
  if (
    cachedRead + cacheCreate > 0 &&
    usage.totalTokens !== undefined &&
    Number.isFinite(usage.totalTokens)
  ) {
    const out = effectiveOutputTokens(usage, protocol);
    const exclDiff = Math.abs(
      input + cacheCreate + cachedRead + out - usage.totalTokens,
    );
    const inclDiff = Math.abs(input + out - usage.totalTokens);
    if (exclDiff < inclDiff) return true;
  }
  return false;
}

export function effectiveInputTokens(
  usage: UsageMetrics | undefined,
  protocol?: ProtocolId,
): number {
  if (!usage) return 0;
  const input = nonNegFinite(usage.inputTokens);
  const cacheCreate = nonNegFinite(usage.cacheCreationInputTokens);
  const cacheRead = nonNegFinite(usage.cacheReadInputTokens);
  if (isCacheExclusiveUsage(usage, protocol)) {
    return (
      input + cacheCreate + cacheRead + nonNegFinite(usage.toolInputTokens)
    );
  }
  return (
    Math.max(input, cacheRead, cacheCreate) +
    nonNegFinite(usage.toolInputTokens)
  );
}

function sumOptionalTokenField(
  a: number | undefined,
  b: number | undefined,
): number | undefined {
  const va = definedFinite(a);
  const vb = definedFinite(b);
  if (va === undefined && vb === undefined) return undefined;
  return (va ?? 0) + (vb ?? 0);
}

function hasAnyTokenCount(usage: UsageMetrics): boolean {
  return (
    definedFinite(usage.toolInputTokens) !== undefined ||
    definedFinite(usage.inputTokens) !== undefined ||
    definedFinite(usage.outputTokens) !== undefined ||
    definedFinite(usage.reasoningTokens) !== undefined ||
    definedFinite(usage.cacheCreationInputTokens) !== undefined ||
    definedFinite(usage.cacheReadInputTokens) !== undefined ||
    definedFinite(usage.totalTokens) !== undefined
  );
}

/**
 * Canonical usage accumulator preserving `undefined` for unreported fields
 * so error wires and missing usage telemetry are never fabricated as `0`.
 */
export function mergeUsage(
  acc: UsageMetrics,
  add: UsageMetrics,
  protocol?: ProtocolId,
): UsageMetrics {
  const accHas = hasAnyTokenCount(acc);
  const addHas = hasAnyTokenCount(add);
  if (!accHas && !addHas) return {};

  const toolInputTokens = sumOptionalTokenField(
    acc.toolInputTokens,
    add.toolInputTokens,
  );
  const inputTokens = sumOptionalTokenField(acc.inputTokens, add.inputTokens);
  const outputTokens = sumOptionalTokenField(
    acc.outputTokens,
    add.outputTokens,
  );
  const reasoningTokens = sumOptionalTokenField(
    acc.reasoningTokens,
    add.reasoningTokens,
  );
  const cacheCreationInputTokens = sumOptionalTokenField(
    acc.cacheCreationInputTokens,
    add.cacheCreationInputTokens,
  );
  const cacheReadInputTokens = sumOptionalTokenField(
    acc.cacheReadInputTokens,
    add.cacheReadInputTokens,
  );

  const accTotal = definedFinite(acc.totalTokens);
  const addTotal = definedFinite(add.totalTokens);
  let totalTokens: number | undefined;
  if (accTotal !== undefined && addTotal !== undefined) {
    totalTokens = accTotal + addTotal;
  } else if (accTotal !== undefined) {
    totalTokens =
      accTotal +
      (addHas
        ? effectiveInputTokens(add, protocol) +
          effectiveOutputTokens(add, protocol)
        : 0);
  } else if (addTotal !== undefined) {
    totalTokens =
      (accHas
        ? effectiveInputTokens(acc, protocol) +
          effectiveOutputTokens(acc, protocol)
        : 0) + addTotal;
  }

  return {
    ...(toolInputTokens !== undefined ? { toolInputTokens } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(cacheCreationInputTokens !== undefined
      ? { cacheCreationInputTokens }
      : {}),
    ...(cacheReadInputTokens !== undefined ? { cacheReadInputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  };
}

/**
 * Nearest-rank percentile distribution with population standard deviation.
 * Single canonical implementation shared across protocols, core, storage, and web UI.
 */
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

function avgDefined(
  values: readonly (number | undefined)[],
  digits = 2,
): number | undefined {
  const valid = values.filter(
    (v): v is number => v !== undefined && Number.isFinite(v) && v >= 0,
  );
  if (valid.length === 0) return undefined;
  return roundDigits(valid.reduce((a, b) => a + b, 0) / valid.length, digits);
}

function weightedAvgDefined(
  pairs: readonly { value: number | undefined; weight: number }[],
  digits = 2,
): number | undefined {
  let num = 0;
  let den = 0;
  for (const { value, weight } of pairs) {
    if (
      value !== undefined &&
      Number.isFinite(value) &&
      value >= 0 &&
      Number.isFinite(weight) &&
      weight > 0
    ) {
      num += value * weight;
      den += weight;
    }
  }
  if (den <= 0) return undefined;
  return roundDigits(num / den, digits);
}

function maxDefined(
  values: readonly (number | undefined)[],
  digits = 2,
): number | undefined {
  const valid = values.filter(
    (v): v is number => v !== undefined && Number.isFinite(v) && v >= 0,
  );
  if (valid.length === 0) return undefined;
  return roundDigits(Math.max(...valid), digits);
}

function percentileDefined(
  values: readonly (number | undefined)[],
  p: number,
): number | undefined {
  const valid = values
    .filter((v): v is number => v !== undefined && Number.isFinite(v) && v >= 0)
    .sort((a, b) => a - b);
  if (valid.length === 0) return undefined;
  const idx = Math.min(
    valid.length - 1,
    Math.max(0, Math.ceil((p / 100) * valid.length) - 1),
  );
  return round2(valid[idx]!);
}

/**
 * Extracts exact frame-to-frame ITL samples across 2xx streaming wires when
 * none of the wires were truncated by the compact 500-frame storage cap.
 */
export function extractCompleteWireItlSamples(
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
      // Compact 500-frame truncation dropped later frames; caller must fall back to uncapped timings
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

export interface SynthesizeWaterfallOptions {
  /** Optional streaming-only output token count when mixed streaming + non-streaming wires exist. */
  readonly streamOutputTokens?: number;
  /** Optional per-wire first-token extractor (e.g., protocol-aware SSE frame classifier). */
  readonly extractWireTtftMs?: (wire: WireExchange) => number | undefined;
  /** Optional per-wire content-frame counter (excludes lifecycle/control SSE frames). */
  readonly countContentFrames?: (wire: WireExchange) => number;
  /** True when the underlying wires streamed explicit reasoning/thinking frames (e.g. Anthropic extended thinking). */
  readonly hasThinkingFrames?: boolean;
}

/**
 * Canonical multi-request LatencyWaterfall synthesizer shared by backend (`case-runner.ts`)
 * and Web UI (`runMetricsHelper.ts`):
 * - Uses protocol-aware `effectiveInputTokens` and `effectiveOutputTokens` (Gemini reasoning-safe)
 * - Keeps `ttftMs` strictly for streaming wires (never fabricates TTFT from non-streaming TTFB)
 * - Pools complete ITL samples uniformly for avg/p50/p95/max so `itlP50Ms <= itlP95Ms <= maxItlMs`
 * - Restricts `decodeTps`/`tpotMs` to streaming wires only (never mixes non-streaming tokens)
 */
export function synthesizeWaterfallFromWires(
  wires: readonly WireExchange[],
  durationMs: number,
  usage: UsageMetrics | undefined,
  protocol: ProtocolId,
  options?: SynthesizeWaterfallOptions,
): LatencyWaterfall | undefined {
  const okWires = wires.filter(
    (w) =>
      !w.error &&
      !w.hasProtocolError &&
      w.statusCode !== undefined &&
      w.statusCode >= 200 &&
      w.statusCode < 300,
  );
  if (okWires.length === 0) return undefined;

  const streamWires = okWires.filter((w) => w.sseStats?.isEventStream === true);
  const wireTtft = (w: WireExchange): number | undefined => {
    if (!w.sseStats?.isEventStream) return undefined;
    const extracted = options?.extractWireTtftMs?.(w);
    if (
      extracted !== undefined &&
      Number.isFinite(extracted) &&
      extracted >= 0
    ) {
      return extracted;
    }
    return w.timings.ttftMs;
  };

  const ttfbMs = avgDefined(okWires.map((w) => w.timings.ttfbMs));
  const ttftMs =
    streamWires.length > 0
      ? avgDefined(streamWires.map((w) => wireTtft(w)))
      : undefined;

  const maxItlMs = maxDefined(okWires.map((w) => w.timings.maxItlMs));
  let itlAvgMs: number | undefined;
  let itlP50Ms: number | undefined;
  let itlP95Ms: number | undefined;

  if (okWires.length === 1) {
    const only = okWires[0]!;
    itlAvgMs =
      only.timings.avgItlMs !== undefined
        ? round2(only.timings.avgItlMs)
        : undefined;
    itlP50Ms =
      only.timings.p50ItlMs !== undefined
        ? round2(only.timings.p50ItlMs)
        : undefined;
    itlP95Ms =
      only.timings.p95ItlMs !== undefined
        ? round2(only.timings.p95ItlMs)
        : undefined;
  } else {
    const pooledItl = extractCompleteWireItlSamples(okWires);
    if (pooledItl && pooledItl.length > 0) {
      const dist = computeLatencyDistribution(pooledItl);
      itlAvgMs = dist.avgMs;
      itlP50Ms = dist.p50Ms;
      itlP95Ms = dist.p95Ms;
    } else {
      const weightedPairs = okWires.map((w) => {
        const itlWeight = Math.max(1, (w.sseStats?.frameCount ?? 1) - 1);
        return { w, itlWeight };
      });
      itlAvgMs = weightedAvgDefined(
        weightedPairs.map(({ w, itlWeight }) => ({
          value: w.timings.avgItlMs,
          weight: itlWeight,
        })),
      );
      itlP50Ms = weightedAvgDefined(
        weightedPairs.map(({ w, itlWeight }) => ({
          value: w.timings.p50ItlMs,
          weight: itlWeight,
        })),
      );
      itlP95Ms = percentileDefined(
        okWires.map((w) => w.timings.p95ItlMs),
        95,
      );
      // Guarantee monotonic order even under compact-truncation fallback
      if (
        itlP50Ms !== undefined &&
        itlP95Ms !== undefined &&
        itlP50Ms > itlP95Ms
      ) {
        itlP95Ms = itlP50Ms;
      }
      if (
        itlP95Ms !== undefined &&
        maxItlMs !== undefined &&
        itlP95Ms > maxItlMs
      ) {
        itlP95Ms = maxItlMs;
      }
      if (
        itlP50Ms !== undefined &&
        itlP95Ms !== undefined &&
        itlP50Ms > itlP95Ms
      ) {
        itlP50Ms = itlP95Ms;
      }
    }
  }

  const stallCount = okWires.reduce(
    (sum, w) => sum + (w.sseStats?.stallCount ?? 0),
    0,
  );
  const totalStallMs = round2(
    okWires.reduce((sum, w) => sum + (w.sseStats?.totalStallMs ?? 0), 0),
  );
  const frameCount = okWires.reduce(
    (sum, w) => sum + (w.sseStats?.frameCount ?? 0),
    0,
  );

  const sumWireMs = okWires.reduce(
    (sum, w) => sum + Math.max(0, w.timings.totalMs),
    0,
  );
  const totalMs = round2(Math.max(durationMs, sumWireMs));
  const outTokens = effectiveOutputTokens(usage, protocol);
  const effIn = effectiveInputTokens(usage, protocol);

  const e2eTps =
    outTokens > 0 && sumWireMs > 0
      ? round2(outTokens / (sumWireMs / 1000))
      : undefined;

  // Prefill TPS requires EVERY streaming wire to have a valid positive TTFT so missing TTFTs
  // never contribute 0ms to the denominator while their input tokens stay in the numerator.
  const allStreamHaveTtft =
    streamWires.length > 0 &&
    streamWires.length === okWires.length &&
    streamWires.every((w) => {
      const t = wireTtft(w);
      return t !== undefined && Number.isFinite(t) && t > 0;
    });
  const sumStreamTtftMs = allStreamHaveTtft
    ? streamWires.reduce((sum, w) => sum + Math.max(0, wireTtft(w)!), 0)
    : 0;
  const prefillTps =
    effIn > 0 && allStreamHaveTtft && sumStreamTtftMs > 0
      ? round2(effIn / (sumStreamTtftMs / 1000))
      : undefined;

  const streamContentFrameCount = streamWires.reduce((sum, w) => {
    if (options?.countContentFrames) {
      return sum + options.countContentFrames(w);
    }
    if (w.sseFrames && w.sseFrames.length > 0) {
      const nonControl = w.sseFrames.filter((fr) => {
        if (fr.isComment) return false;
        const d = fr.data.trim();
        return d.length > 0 && d !== "[DONE]";
      }).length;
      return sum + nonControl;
    }
    return sum + (w.sseStats?.frameCount ?? 0);
  }, 0);
  const streamDecodeMs = streamWires.reduce((sum, w) => {
    const start = wireTtft(w) ?? w.timings.ttfbMs ?? 0;
    return sum + Math.max(0, w.timings.totalMs - start);
  }, 0);

  // Only divide streaming decode duration by streaming output tokens — never mix non-streaming output tokens,
  // and subtract opaque reasoningTokens (OpenAI o1/o3/gpt-5 or Gemini includeThoughts:false) when thinking
  // frames were not streamed so post-thinking decodeTps is never inflated 20x-40x.
  let decodeTokens =
    streamWires.length === okWires.length
      ? outTokens
      : options?.streamOutputTokens !== undefined
        ? Math.max(0, options.streamOutputTokens)
        : 0;
  const reasoningTokens = nonNegFinite(usage?.reasoningTokens);
  if (
    reasoningTokens > 0 &&
    options?.hasThinkingFrames !== true &&
    decodeTokens > reasoningTokens
  ) {
    decodeTokens = decodeTokens - reasoningTokens;
  }
  const hasMeasurableDecode =
    streamWires.length > 0 &&
    streamWires.every((wire) => wireTtft(wire) !== undefined) &&
    streamContentFrameCount >= 2 &&
    streamDecodeMs >= 5 &&
    decodeTokens > 0;
  const decodeTps = hasMeasurableDecode
    ? round2(decodeTokens / (streamDecodeMs / 1000))
    : undefined;
  const tpotMs =
    hasMeasurableDecode && decodeTokens > 0
      ? round2(streamDecodeMs / decodeTokens)
      : undefined;

  return {
    ttfbMs,
    ttftMs,
    decodeDurationMs: streamDecodeMs > 0 ? round2(streamDecodeMs) : undefined,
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

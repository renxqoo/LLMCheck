import type {
  LatencyDistribution,
  LatencyWaterfall,
  ProtocolId,
  UsageMetrics,
  WireExchange,
} from "@llmcheck/spec";
import { effectiveInputTokens, effectiveOutputTokens } from "./accounting.ts";

function round(n: number, digits = 2): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

export function avgDefined(
  values: readonly (number | undefined)[],
  digits = 2,
): number | undefined {
  const valid = values.filter(
    (v): v is number => v !== undefined && Number.isFinite(v) && v >= 0,
  );
  if (valid.length === 0) return undefined;
  return round(valid.reduce((a, b) => a + b, 0) / valid.length, digits);
}

export function maxDefined(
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

export function extractCompleteWireItlSamples(
  wires: readonly WireExchange[],
): number[] | undefined {
  const samples: number[] = [];
  for (const w of wires) {
    if (!isSuccessfulWire(w)) continue;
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

export function p95Defined(
  values: readonly (number | undefined)[],
): number | undefined {
  const valid = values
    .filter((v): v is number => v !== undefined && Number.isFinite(v) && v >= 0)
    .sort((a, b) => a - b);
  if (valid.length === 0) return undefined;
  return percentile(valid, 95);
}

export function computeLatencyDistribution(
  samples: readonly number[],
): LatencyDistribution {
  const clean = samples
    .filter((v) => Number.isFinite(v) && v >= 0)
    .sort((a, b) => a - b);
  if (clean.length === 0) return { count: 0 };

  const pct = (p: number) => percentile(clean, p);
  const avg = clean.reduce((s, v) => s + v, 0) / clean.length;
  const variance = clean.reduce((s, v) => s + (v - avg) ** 2, 0) / clean.length;

  return {
    count: clean.length,
    minMs: round(clean[0]!),
    avgMs: round(avg),
    p50Ms: pct(50),
    p90Ms: pct(90),
    p95Ms: pct(95),
    p99Ms: pct(99),
    maxMs: round(clean[clean.length - 1]!),
    stddevMs: round(Math.sqrt(variance)),
  };
}

export function isSuccessfulWire(w: WireExchange): boolean {
  return (
    !w.error &&
    !w.hasProtocolError &&
    w.statusCode !== undefined &&
    w.statusCode >= 200 &&
    w.statusCode < 300
  );
}

export function successfulWires(
  wires: readonly WireExchange[],
): WireExchange[] {
  return wires.filter(isSuccessfulWire);
}

/**
 * Synthesizes an aggregated LatencyWaterfall from captured HTTP 2xx wire exchanges
 * for multi-request suites (e.g. `long-task`, `fingerprint`) that do not return a
 * single-turn waterfall from their driver.
 */
export function synthesizeWaterfallFromWires(
  wires: readonly WireExchange[],
  durationMs: number,
  usage: UsageMetrics | undefined,
  protocol: ProtocolId,
  measured?: ReadonlyMap<string, LatencyWaterfall>,
): LatencyWaterfall | undefined {
  const okWires = successfulWires(wires);
  if (okWires.length === 0) return undefined;
  const streams = okWires.flatMap((w) => measured?.get(w.id) ?? []);
  const ttfbMs = avgDefined(okWires.map((w) => w.timings.ttfbMs));
  const ttftMs = avgDefined(okWires.map((w) => w.timings.ttftMs));
  const maxItlMs = maxDefined(okWires.map((w) => w.timings.maxItlMs));
  const itlAvgMs = avgDefined(okWires.map((w) => w.timings.avgItlMs));
  const itlP50Ms = avgDefined(okWires.map((w) => w.timings.p50ItlMs));
  const singleWireP95 =
    okWires.length === 1 ? okWires[0]!.timings.p95ItlMs : undefined;
  const wireItlSamples =
    singleWireP95 === undefined
      ? extractCompleteWireItlSamples(okWires)
      : undefined;
  const itlP95Ms =
    singleWireP95 !== undefined
      ? round(singleWireP95)
      : wireItlSamples && wireItlSamples.length > 0
        ? p95Defined(wireItlSamples)
        : p95Defined(okWires.map((w) => w.timings.p95ItlMs));
  const stallCount = okWires.reduce(
    (sum, w) => sum + (w.sseStats?.stallCount ?? 0),
    0,
  );
  const totalStallMs = round(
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
  const totalMs = round(Math.max(durationMs, sumWireMs));
  const outTokens = usage ? effectiveOutputTokens(usage, protocol) : 0;
  const effIn = usage ? effectiveInputTokens(usage, protocol) : 0;
  const e2eTps =
    outTokens > 0 && sumWireMs > 0
      ? round(outTokens / (sumWireMs / 1000))
      : undefined;
  const prefillTps =
    effIn > 0 && ttftMs && okWires.every((w) => w.timings.ttftMs !== undefined)
      ? round((effIn * 1000) / (ttftMs * okWires.length))
      : undefined;

  // Independent one-frame responses cannot form a measured decode interval.
  return {
    ttfbMs,
    ttftMs,
    ttfrMs: avgDefined(streams.map((w) => w.ttfrMs)),
    ttfcMs: avgDefined(streams.map((w) => w.ttfcMs)),
    decodeDurationMs: avgDefined(streams.map((w) => w.decodeDurationMs)),
    totalMs,
    decodeTps: avgDefined(streams.map((w) => w.decodeTps)),
    e2eTps,
    prefillTps,
    tpotMs: avgDefined(streams.map((w) => w.tpotMs)),
    itlAvgMs,
    itlP50Ms,
    itlP95Ms,
    maxItlMs,
    stallCount,
    totalStallMs,
    frameCount,
    fakeStreamingDetected: streams.some((w) => w.fakeStreamingDetected),
  };
}

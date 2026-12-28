import type {
  HeatmapBucket,
  MonitorHeatmap,
  MonitorHeatmapRange,
} from "@llmcheck/spec";

export interface MonitorHeatmapTickInput {
  readonly available: boolean;
  readonly ttftMs?: number;
  readonly latencyMs: number;
  readonly fullBloodScore?: number;
  readonly decodeTps?: number;
  readonly driftDetected?: boolean;
  readonly checkedAt: string;
}

export interface HeatmapWindow {
  readonly hours: number;
  readonly bucketMs: number;
  readonly sinceIso: string;
}

export function getHeatmapWindow(
  range: MonitorHeatmapRange,
  nowMs = Date.now(),
): HeatmapWindow {
  const hours = range === "24h" ? 24 : range === "7d" ? 168 : 720;
  const bucketMs =
    range === "24h" ? 3600_000 : range === "7d" ? 6 * 3600_000 : 24 * 3600_000;
  const sinceIso = new Date(nowMs - hours * 3600_000).toISOString();
  return { hours, bucketMs, sinceIso };
}

interface BucketAccumulator {
  total: number;
  ok: number;
  ttfts: number[];
  latencies: number[];
  fullBloods: number[];
  tpsList: number[];
  driftAlerts: number;
}

export function computeMonitorHeatmap(params: {
  readonly monitorId: string;
  readonly range: MonitorHeatmapRange;
  readonly ticks: readonly MonitorHeatmapTickInput[];
  readonly driftAlertThreshold?: number;
}): MonitorHeatmap {
  const { bucketMs } = getHeatmapWindow(params.range);
  const bucketMap = new Map<number, BucketAccumulator>();
  let totalChecks = 0;
  let totalAvailable = 0;
  const allFullBloods: number[] = [];
  let recentDriftCount = 0;

  for (const tick of params.ticks) {
    totalChecks += 1;
    if (tick.available) totalAvailable += 1;
    const ts = new Date(tick.checkedAt).getTime();
    const bucketStartMs = Math.floor(ts / bucketMs) * bucketMs;
    const b = bucketMap.get(bucketStartMs) ?? {
      total: 0,
      ok: 0,
      ttfts: [],
      latencies: [],
      fullBloods: [],
      tpsList: [],
      driftAlerts: 0,
    };
    b.total += 1;
    if (tick.available) b.ok += 1;
    if (tick.ttftMs !== undefined) b.ttfts.push(tick.ttftMs);
    b.latencies.push(tick.latencyMs);
    if (tick.fullBloodScore !== undefined) {
      b.fullBloods.push(tick.fullBloodScore);
      allFullBloods.push(tick.fullBloodScore);
    }
    if (tick.decodeTps !== undefined) {
      b.tpsList.push(tick.decodeTps);
    }
    if (tick.driftDetected === true) {
      b.driftAlerts += 1;
      recentDriftCount += 1;
    }
    bucketMap.set(bucketStartMs, b);
  }

  const buckets: HeatmapBucket[] = Array.from(bucketMap.entries())
    .sort(([a], [b]) => a - b)
    .map(([startMs, b]) => {
      b.latencies.sort((x, y) => x - y);
      const p95Idx = Math.max(0, Math.ceil(0.95 * b.latencies.length) - 1);
      return {
        bucketStart: new Date(startMs).toISOString(),
        totalChecks: b.total,
        availableChecks: b.ok,
        availabilityRate:
          b.total > 0 ? Math.round((b.ok / b.total) * 10_000) / 10_000 : 0,
        avgTtftMs:
          b.ttfts.length > 0
            ? Math.round(
                (b.ttfts.reduce((s, v) => s + v, 0) / b.ttfts.length) * 100,
              ) / 100
            : undefined,
        p95LatencyMs: b.latencies[p95Idx],
        avgFullBloodScore:
          b.fullBloods.length > 0
            ? Math.round(
                (b.fullBloods.reduce((s, v) => s + v, 0) /
                  b.fullBloods.length) *
                  10,
              ) / 10
            : undefined,
        avgDecodeTps:
          b.tpsList.length > 0
            ? Math.round(
                (b.tpsList.reduce((s, v) => s + v, 0) / b.tpsList.length) * 100,
              ) / 100
            : undefined,
        driftAlerts: b.driftAlerts > 0 ? b.driftAlerts : undefined,
      };
    });

  const driftThreshold = params.driftAlertThreshold ?? 75;
  const overallFullBloodRate =
    allFullBloods.length > 0
      ? Math.round(
          (allFullBloods.reduce((a, b) => a + b, 0) / allFullBloods.length) *
            10,
        ) / 10
      : undefined;

  let latestEvalTick: MonitorHeatmapTickInput | undefined;
  for (let i = params.ticks.length - 1; i >= 0; i--) {
    const t = params.ticks[i];
    if (t && t.driftDetected !== undefined) {
      latestEvalTick = t;
      break;
    }
  }

  const driftStatus: MonitorHeatmap["driftStatus"] =
    allFullBloods.length === 0
      ? undefined
      : latestEvalTick?.driftDetected === true
        ? "drifted"
        : recentDriftCount > 0 ||
            (overallFullBloodRate !== undefined &&
              overallFullBloodRate < Math.min(95, driftThreshold + 10))
          ? "degrading"
          : "stable";

  return {
    monitorId: params.monitorId,
    range: params.range,
    overallAvailability:
      totalChecks > 0
        ? Math.round((totalAvailable / totalChecks) * 10_000) / 10_000
        : 0,
    overallFullBloodRate,
    driftStatus,
    totalChecks,
    buckets,
  };
}

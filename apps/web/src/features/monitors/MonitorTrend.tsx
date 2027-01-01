import React from "react";
import type { MonitorHeatmap } from "@llmcheck/spec";
import {
  formatDateTime,
  formatDurationCompact,
  formatStatus,
  useI18n,
  type Locale,
} from "../../shared/i18n/index.tsx";
import {
  InteractiveTrendChart,
  MonochromeBars,
  UptimeHeatmapStrip,
  type HeatmapBlockItem,
  type TrendPoint,
} from "../../shared/ui/index.ts";

export interface MonitorTrendBucketRow {
  timestampMs: number;
  iso: string;
  timeLabel: string;
  bucket?: MonitorHeatmap["buckets"][number];
}

export interface MonitorTrendSeries {
  unitHours: number;
  rows: MonitorTrendBucketRow[];
  maxP95: number;
}

export function buildMonitorTrendBuckets(
  data: MonitorHeatmap,
  locale: Locale,
  nowMs = Date.now(),
): MonitorTrendSeries {
  const unitHours = data.range === "24h" ? 1 : data.range === "7d" ? 6 : 24;
  const stepMs = unitHours * 3_600_000;
  const end = Math.floor(nowMs / stepMs) * stepMs;
  const size = data.range === "24h" ? 24 : data.range === "7d" ? 28 : 30;
  const start = end - size * stepMs;

  const bucketByStart = new Map(
    data.buckets.map((b) => [Date.parse(b.bucketStart), b]),
  );

  const rows: MonitorTrendBucketRow[] = Array.from(
    { length: size + 1 },
    (_, i) => {
      const timestampMs = start + i * stepMs;
      const iso = new Date(timestampMs).toISOString();
      return {
        timestampMs,
        iso,
        timeLabel: formatDateTime(iso, locale),
        bucket: bucketByStart.get(timestampMs),
      };
    },
  );

  const maxP95 = Math.max(1, ...data.buckets.map((b) => b.p95LatencyMs ?? 0));
  return { unitHours, rows, maxP95 };
}

export function MonitorTrend({ data }: { data: MonitorHeatmap }) {
  const { locale, t } = useI18n();
  const latest = data.buckets.at(-1);
  if (!latest) return null;

  const prior = data.buckets.at(-2);
  const change = prior
    ? 100 * (latest.availabilityRate - prior.availabilityRate)
    : undefined;

  const { unitHours, rows, maxP95 } = buildMonitorTrendBuckets(data, locale);

  const heatmapItems: HeatmapBlockItem[] = rows.map(
    ({ timestampMs, timeLabel, bucket }) => {
      if (!bucket) {
        return {
          key: `av-${timestampMs}`,
          label: timeLabel,
          status: "empty",
          detail: t("无观测数据", "No observations"),
        };
      }
      const status: HeatmapBlockItem["status"] =
        bucket.availabilityRate < 0.9
          ? "err"
          : bucket.availabilityRate < 0.99
            ? "warn"
            : "ok";
      return {
        key: `av-${timestampMs}`,
        label: timeLabel,
        status,
        detail: `${(bucket.availabilityRate * 100).toFixed(1)}% (${bucket.availableChecks}/${bucket.totalChecks}) · P95 ${bucket.p95LatencyMs !== undefined ? formatDurationCompact(bucket.p95LatencyMs) : "—"}`,
      };
    },
  );

  const latencyPoints: TrendPoint[] = rows
    .filter((r) => r.bucket?.p95LatencyMs !== undefined)
    .map(({ timestampMs, timeLabel, bucket }) => ({
      key: `p95-${timestampMs}`,
      label: timeLabel,
      value: Math.round(bucket!.p95LatencyMs!),
      subLabel:
        bucket?.avgTtftMs !== undefined
          ? `TTFT ${formatDurationCompact(bucket.avgTtftMs)}`
          : undefined,
      tone:
        bucket!.p95LatencyMs! > 8000
          ? "err"
          : bucket!.p95LatencyMs! > 3000
            ? "warn"
            : "ok",
    }));

  return (
    <div className="stack-md mt-md">
      <div>
        <div className="section-label mt-0">
          <span>
            {t(
              `可用率热力条 · ${unitHours}h 分桶`,
              `SLA Availability Strip · ${unitHours}h buckets`,
            )}
          </span>
          <span className="section-hint">
            {change !== undefined
              ? t(
                  `较上一分桶 ${change >= 0 ? "+" : ""}${change.toFixed(1)} pp`,
                  `${change >= 0 ? "+" : ""}${change.toFixed(1)} pp vs previous`,
                )
              : t("已观测 1 个分桶", "1 observed bucket")}
          </span>
        </div>
        <UptimeHeatmapStrip
          items={heatmapItems}
          startLabel={rows[0]?.timeLabel}
          endLabel={rows.at(-1)?.timeLabel}
          emptyHint={t(
            "绿 ≥99% · 黄 90–99% · 红 <90%",
            "Green ≥99% · Amber 90–99% · Red <90%",
          )}
        />
      </div>

      <div>
        <div className="section-label mt-0">
          <span>
            {t(
              `P95 延迟曲线 · ${unitHours}h 分桶`,
              `P95 Latency Curve · ${unitHours}h buckets`,
            )}
          </span>
          <span className="section-hint mono">
            {t(
              `峰值 ${formatDurationCompact(maxP95)}`,
              `Peak ${formatDurationCompact(maxP95)}`,
            )}
          </span>
        </div>
        {latencyPoints.length >= 2 ? (
          <InteractiveTrendChart
            points={latencyPoints}
            height={78}
            yMin={0}
            formatValue={(v) => formatDurationCompact(v)}
            ariaLabel={t("P95 延迟趋势", "P95 Latency Trend")}
          />
        ) : (
          <MonochromeBars
            compact
            items={rows.map(({ timestampMs, timeLabel, bucket }, i) => ({
              key: `p95-${timestampMs}`,
              valuePct:
                bucket?.p95LatencyMs !== undefined
                  ? (100 * bucket.p95LatencyMs) / maxP95
                  : 0,
              highlight: Boolean(
                bucket?.p95LatencyMs !== undefined && i === rows.length - 1,
              ),
              title:
                timeLabel +
                (bucket
                  ? ` · P95 ${bucket.p95LatencyMs?.toFixed(0) ?? "—"} ms · TTFT ${bucket.avgTtftMs?.toFixed(0) ?? "—"} ms`
                  : t(" · 无观测数据", " · No observations")),
            }))}
          />
        )}
      </div>

      {data.overallFullBloodRate !== undefined && (
        <div>
          <div className="section-label mt-0">
            <span>
              {t(
                `满血得分 · ${unitHours}h 分桶`,
                `Full-Blood Score · ${unitHours}h buckets`,
              )}
            </span>
            <span className="section-hint mono">
              {data.overallFullBloodRate.toFixed(1)}/100 (
              {formatStatus(data.driftStatus ?? "stable", locale)})
            </span>
          </div>
          <MonochromeBars
            compact
            items={rows.map(({ timestampMs, timeLabel, bucket }) => ({
              key: `fb-${timestampMs}`,
              valuePct: bucket?.avgFullBloodScore ?? 0,
              tone: bucket?.driftAlerts
                ? "err"
                : bucket?.avgFullBloodScore !== undefined &&
                    bucket.avgFullBloodScore < 85
                  ? "warn"
                  : "ok",
              title:
                timeLabel +
                (bucket?.avgFullBloodScore !== undefined
                  ? ` · ${t("满血分", "Full-Blood")} ${bucket.avgFullBloodScore.toFixed(1)}/100${bucket.driftAlerts ? ` · ${t("漂移告警", "Drift alerts")}: ${bucket.driftAlerts}` : ""}`
                  : t(" · 无满血观测", " · No full-blood data")),
            }))}
          />
        </div>
      )}
    </div>
  );
}

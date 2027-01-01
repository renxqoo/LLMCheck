import React, { useEffect, useMemo, useState } from "react";
import {
  ALL_PROTOCOLS,
  type ChannelRecommendation,
  type ChannelReport,
  type CheckSample,
  type ProtocolCheckBreakdown,
  type ProtocolId,
  type TargetSummary,
} from "@llmcheck/spec";
import { api } from "../../api/index.ts";
import {
  formatDateTime,
  formatDurationCompact,
  formatProtocolLabel,
  formatStatus,
  formatVerdict,
  useI18n,
} from "../../shared/i18n/index.tsx";
import { useConcurrency } from "../../shared/ui/ConcurrencyField.tsx";
import {
  AlertBanner,
  Icons,
  MetricTerm,
  ProtocolComparisonChart,
  StatusPill,
  toneForStatus,
} from "../../shared/ui/index.ts";
import { toErrorMessage } from "../../shared/utils/errors.ts";
import {
  computeEnrichedRunMetrics,
  type EnrichedRunMetrics,
} from "../runs/runMetricsHelper.ts";

function localizeCheckChannelName(name: string, locale: "zh" | "en"): string {
  if (locale === "en" && name === "临时渠道") return "Temporary";
  return name;
}

function localizeCheckReason(
  reason: string,
  locale: "zh" | "en",
  code?: string,
): string {
  if (code === "RUN_CONFLICT") {
    return locale === "zh"
      ? "渠道或测试集已变更，未执行本轮。请重新选择后再验收。"
      : "A channel or test set changed. This round did not start. Review and reselect before retrying.";
  }
  if (locale !== "en") return reason;
  const sampleMatch = reason.match(
    /^当前样本全部通过，主备建议至少需要\s*(\d+)\s*轮$/,
  );
  if (sampleMatch) {
    return `All sampled rounds passed; at least ${sampleMatch[1]} rounds are required for Primary/Backup recommendation.`;
  }
  return reason
    .replaceAll("临时渠道", "Temporary")
    .replace(/全部通过/g, "all passed")
    .replace(
      /主备建议至少需要\s*(\d+)\s*轮/g,
      "min $1 rounds for Primary/Backup",
    );
}

function fmtNum(n?: number) {
  return n === undefined ? "—" : n.toFixed(1);
}

function sampleKey(sample: CheckSample): string {
  return sample.runId ?? `${sample.channel}::${sample.model}::r${sample.round}`;
}

function avgNums(values: readonly (number | undefined)[]): number | undefined {
  const valid = values.filter(
    (v): v is number => v !== undefined && Number.isFinite(v),
  );
  if (valid.length === 0) return undefined;
  return valid.reduce((a, b) => a + b, 0) / valid.length;
}

function sumInts(values: readonly (number | undefined)[]): number | undefined {
  const valid = values.filter(
    (v): v is number => v !== undefined && Number.isFinite(v) && v > 0,
  );
  if (valid.length === 0) return undefined;
  return Math.round(valid.reduce((a, b) => a + b, 0));
}

function aggregateCacheHitRatePct(
  rows: readonly {
    effectiveInputTokens?: number;
    verifiedCacheReadTokens?: number;
    cacheReadTokens?: number;
    cacheHitRatePct?: number;
  }[],
): number | undefined {
  const sumEffIn = rows.reduce(
    (sum, row) => sum + (row.effectiveInputTokens ?? 0),
    0,
  );
  const sumVerified = rows.reduce(
    (sum, row) => sum + (row.verifiedCacheReadTokens ?? 0),
    0,
  );
  const sumRawRead = rows.reduce(
    (sum, row) => sum + (row.cacheReadTokens ?? 0),
    0,
  );
  if (sumEffIn > 0 && (sumVerified > 0 || sumRawRead > 0)) {
    return sumVerified > 0
      ? Math.min(100, Math.round((sumVerified / sumEffIn) * 1000) / 10)
      : 0;
  }
  const hasAnyHit = rows.some((row) => row.cacheHitRatePct !== undefined);
  if (!hasAnyHit || rows.length === 0) return undefined;
  const sumPct = rows.reduce((sum, row) => sum + (row.cacheHitRatePct ?? 0), 0);
  return Math.round((sumPct / rows.length) * 10) / 10;
}

function passedMeanTtftMs(m: EnrichedRunMetrics): number | undefined {
  const vals = m.protocolBreakdown
    .filter(
      (p) =>
        p.passed > 0 && p.ttftMs !== undefined && Number.isFinite(p.ttftMs),
    )
    .map((p) => p.ttftMs!);
  if (vals.length === 0) return undefined;
  return Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 10) / 10;
}

function passedMeanTps(m: EnrichedRunMetrics): number | undefined {
  const vals = m.protocolBreakdown
    .filter(
      (p) => p.passed > 0 && p.tps !== undefined && Number.isFinite(p.tps),
    )
    .map((p) => p.tps!);
  if (vals.length === 0) return undefined;
  return Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 10) / 10;
}

interface ChannelResultsProps {
  report: ChannelReport;
  targets: TargetSummary[];
  onOpen: (id: string) => void;
  onMonitor: () => void;
}

export function ChannelResults({
  report,
  targets,
  onOpen,
  onMonitor,
}: ChannelResultsProps) {
  const { locale, t } = useI18n();
  const [watch, setWatch] = useState<{ channel: string; model: string }>();
  const [protocol, setProtocol] = useState<ProtocolId>("openai-chat");
  const [interval, setIntervalSec] = useState(300);
  const [saving, setSaving] = useState(false);
  const {
    field,
    override,
    valid: concurrencyValid,
  } = useConcurrency({
    scope: "cases",
    disabled: saving,
  });
  const [error, setError] = useState("");
  const [expandedRows, setExpandedRows] = useState<Record<string, boolean>>({});
  const [runMetricsById, setRunMetricsById] = useState<
    Record<string, EnrichedRunMetrics>
  >({});

  // Lazily enrich completed samples from their RunDetail + WireExchanges so
  // Agent runs & multi-protocol checks always populate TTFT, TPS, KV Cache, and
  // per-protocol breakdown even for runs persisted before backend enrichment.
  const missingRunIds = useMemo(() => {
    const ids: string[] = [];
    for (const s of report.samples) {
      if (!s.runId || s.state === "pending" || s.state === "running") continue;
      if (runMetricsById[s.runId]) continue;
      if (
        s.ttftMs === undefined ||
        s.tps === undefined ||
        s.cacheHitRatePct === undefined ||
        !s.protocolBreakdown ||
        s.protocolBreakdown.length === 0
      ) {
        ids.push(s.runId);
      }
    }
    return [...new Set(ids)];
  }, [report.samples, runMetricsById]);

  useEffect(() => {
    if (missingRunIds.length === 0) return;
    const ac = new AbortController();
    void Promise.allSettled(
      missingRunIds.slice(0, 12).map(async (runId) => {
        const [runRes, wireRes] = await Promise.allSettled([
          api.getRun(runId, ac.signal),
          api.getWires(runId, undefined, ac.signal),
        ]);
        if (ac.signal.aborted || runRes.status !== "fulfilled") return null;
        const wires = wireRes.status === "fulfilled" ? wireRes.value.wires : [];
        return [
          runId,
          computeEnrichedRunMetrics(runRes.value.run, wires),
        ] as const;
      }),
    ).then((results) => {
      if (ac.signal.aborted) return;
      const patch: Record<string, EnrichedRunMetrics> = {};
      for (const r of results) {
        if (r.status === "fulfilled" && r.value) {
          patch[r.value[0]] = r.value[1];
        }
      }
      if (Object.keys(patch).length > 0) {
        setRunMetricsById((prev) => ({ ...prev, ...patch }));
      }
    });
    return () => ac.abort();
  }, [missingRunIds]);

  const enrichedSamples = useMemo(() => {
    return report.samples.map((s) => {
      const m = s.runId ? runMetricsById[s.runId] : undefined;
      if (!m) return s;
      const verifiedReadFromProtos = m.protocolBreakdown.reduce(
        (sum, p) => sum + (p.verifiedCacheReadTokens ?? 0),
        0,
      );
      const effInFromProtos = m.protocolBreakdown.reduce(
        (sum, p) => sum + (p.effectiveInputTokens ?? 0),
        0,
      );
      return {
        ...s,
        // Never backfill TTFT/TPS from failed cases when 0 cases passed
        ttftMs: s.ttftMs ?? (s.passed > 0 ? passedMeanTtftMs(m) : undefined),
        tps: s.tps ?? (s.passed > 0 ? passedMeanTps(m) : undefined),
        effectiveInputTokens:
          s.effectiveInputTokens ??
          (effInFromProtos > 0
            ? effInFromProtos
            : m.totalInputTokens > 0
              ? m.totalInputTokens
              : undefined),
        verifiedCacheReadTokens:
          s.verifiedCacheReadTokens ??
          (verifiedReadFromProtos > 0
            ? verifiedReadFromProtos
            : !m.fakeCacheSuspected && m.totalCacheReadTokens > 0
              ? m.totalCacheReadTokens
              : undefined),
        cacheReadTokens:
          s.cacheReadTokens ??
          (m.totalCacheReadTokens > 0 ? m.totalCacheReadTokens : undefined),
        cacheCreationTokens:
          s.cacheCreationTokens ??
          (m.totalCacheCreationTokens > 0
            ? m.totalCacheCreationTokens
            : undefined),
        cacheHitRatePct: s.cacheHitRatePct ?? m.cacheHitRatePct,
        cacheSpeedupRatio: s.cacheSpeedupRatio ?? m.cacheSpeedupRatio,
        protocolBreakdown:
          s.protocolBreakdown && s.protocolBreakdown.length > 0
            ? s.protocolBreakdown
            : m.protocolBreakdown,
      };
    });
  }, [report.samples, runMetricsById]);

  const enrichedRankings = useMemo((): ChannelRecommendation[] => {
    return report.rankings.map((r) => {
      const matching = enrichedSamples.filter(
        (s) => s.channel === r.channel && s.model === r.model,
      );
      const completedMatching = matching.filter(
        (s) => s.state !== "pending" && s.state !== "running",
      );
      const byProto = new Map<ProtocolId, ProtocolCheckBreakdown[]>();
      for (const s of matching) {
        for (const p of s.protocolBreakdown ?? []) {
          const list = byProto.get(p.protocol) ?? [];
          list.push(p);
          byProto.set(p.protocol, list);
        }
      }
      const mergedBreakdown: ProtocolCheckBreakdown[] | undefined =
        r.protocolBreakdown && r.protocolBreakdown.length > 0
          ? r.protocolBreakdown
          : byProto.size > 0
            ? [...byProto.entries()].map(([proto, rows]) => ({
                protocol: proto,
                passed: rows.reduce((a, b) => a + b.passed, 0),
                total: rows.reduce((a, b) => a + b.total, 0),
                ttftMs: avgNums(rows.map((x) => x.ttftMs)),
                tps: avgNums(rows.map((x) => x.tps)),
                latencyMs: avgNums(rows.map((x) => x.latencyMs)),
                effectiveInputTokens: sumInts(
                  rows.map((x) => x.effectiveInputTokens),
                ),
                verifiedCacheReadTokens: sumInts(
                  rows.map((x) => x.verifiedCacheReadTokens),
                ),
                cacheReadTokens: sumInts(rows.map((x) => x.cacheReadTokens)),
                cacheHitRatePct: aggregateCacheHitRatePct(rows),
              }))
            : undefined;

      return {
        ...r,
        ttftMs: r.ttftMs ?? avgNums(completedMatching.map((s) => s.ttftMs)),
        tps: r.tps ?? avgNums(completedMatching.map((s) => s.tps)),
        cacheReadTokens:
          r.cacheReadTokens ??
          sumInts(completedMatching.map((s) => s.cacheReadTokens)),
        cacheCreationTokens:
          r.cacheCreationTokens ??
          sumInts(completedMatching.map((s) => s.cacheCreationTokens)),
        cacheHitRatePct:
          r.cacheHitRatePct ?? aggregateCacheHitRatePct(completedMatching),
        cacheSpeedupRatio:
          r.cacheSpeedupRatio ??
          avgNums(completedMatching.map((s) => s.cacheSpeedupRatio)),
        protocolBreakdown: mergedBreakdown,
      };
    });
  }, [report.rankings, enrichedSamples]);

  const finished = report.samples.filter(
    (s) => s.state !== "running" && s.state !== "pending",
  ).length;
  const total = Math.max(1, report.samples.length);
  const pct = Math.min(100, (finished / total) * 100);

  async function monitor() {
    if (!watch) return;
    setSaving(true);
    try {
      const name =
        `${watch.channel}-${watch.model}-${protocol}`.slice(0, 51) +
        "-" +
        crypto.randomUUID().slice(0, 8);
      await api.addMonitor(
        {
          name,
          targetName: watch.channel,
          model: watch.model,
          protocol,
          intervalSec: interval,
          concurrency: override,
          preset: "smoke",
          enabled: true,
          webhooks: [],
          consecutiveFailureThreshold: 2,
        },
        true,
      );
      onMonitor();
    } catch (err) {
      setError(toErrorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  const bestTtftMs = useMemo(() => {
    const vals = enrichedRankings
      .map((r) => r.ttftMs)
      .filter((v): v is number => v !== undefined && Number.isFinite(v));
    return vals.length >= 2 ? Math.min(...vals) : undefined;
  }, [enrichedRankings]);

  const bestTps = useMemo(() => {
    const vals = enrichedRankings
      .map((r) => r.tps)
      .filter((v): v is number => v !== undefined && Number.isFinite(v));
    return vals.length >= 2 ? Math.max(...vals) : undefined;
  }, [enrichedRankings]);

  const toggleRow = (key: string) => {
    setExpandedRows((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  return (
    <div className="stack-md">
      <div role="status" className="row row-wrap gap-md">
        <div className="progress-track progress-track-fluid">
          <div className="progress-fill" style={{ width: `${pct}%` }} />
        </div>
        <StatusPill
          label={t(
            `${
              report.status === "running"
                ? "执行中"
                : report.status === "cancelled"
                  ? "已取消"
                  : "已结束"
            } · ${finished}/${report.samples.length} 次运行`,
            `${
              report.status === "running"
                ? "Running"
                : report.status === "cancelled"
                  ? "Cancelled"
                  : "Completed"
            } · ${finished}/${report.samples.length} runs`,
          )}
          tone={toneForStatus(report.status)}
        />
        {report.testSetName && (
          <span className="pill mono">{report.testSetName}</span>
        )}
        <span className="muted text-sm">
          {formatDateTime(report.createdAt, locale)}
        </span>
      </div>

      {report.samples
        .filter((s) => s.progress)
        .map((s) => (
          <p key={`prog-${sampleKey(s)}`} className="muted m-0">
            {s.channel} · <span className="mono">{s.model}</span> · {s.progress}
          </p>
        ))}

      {enrichedRankings.length >= 2 && (
        <ProtocolComparisonChart
          title={t(
            "多渠道可视化横向对比（通过率 / 首字延迟 / 输出速度）",
            "Visual Channel Head-to-Head Comparison",
          )}
          locale={locale}
          items={enrichedRankings.map((r) => ({
            key: `${r.channel}::${r.model}`,
            label: `${localizeCheckChannelName(r.channel, locale)}`,
            subLabel: r.model,
            passed: r.passed,
            total: r.total,
            passRatePct: r.total > 0 ? (r.passed / r.total) * 100 : 0,
            ttftMs: r.ttftMs,
            tps: r.tps,
            cacheHitPct: r.cacheHitRatePct,
          }))}
        />
      )}

      <div className="table-wrap table-scroll">
        <table className="table">
          <thead>
            <tr>
              <th>{t("模型 / 渠道", "Model / Channel")}</th>
              <th>{t("通过率", "Pass Rate")}</th>
              <th>{t("轮次", "Rounds")}</th>
              <th>
                <MetricTerm term="TTFT" label={t("首字延迟", "TTFT")} />
              </th>
              <th>
                <MetricTerm term="TPS" label={t("输出速度", "Output tok/s")} />
              </th>
              <th>
                <MetricTerm term="KV" label={t("KV 缓存", "KV Cache")} />
              </th>
              <th>{t("平均耗时", "Avg Latency")}</th>
              <th>{t("估算费用", "Est. USD")}</th>
              <th>{t("推荐结论", "Verdict & Rationale")}</th>
              <th>{t("操作", "Action")}</th>
            </tr>
          </thead>
          <tbody>
            {enrichedRankings.map((r) => {
              const rowKey = `${r.channel}::${r.model}`;
              const isExpanded = Boolean(expandedRows[rowKey]);
              const rowSamples = enrichedSamples.filter(
                (s) => s.channel === r.channel && s.model === r.model,
              );
              const rowProtos = r.protocolBreakdown ?? [];
              const hasDetails = rowProtos.length > 0 || rowSamples.length > 0;
              const isFastestTtft =
                bestTtftMs !== undefined &&
                r.ttftMs !== undefined &&
                Math.abs(r.ttftMs - bestTtftMs) < 1;
              const isFastestTps =
                bestTps !== undefined &&
                r.tps !== undefined &&
                Math.abs(r.tps - bestTps) < 0.05;

              return (
                <React.Fragment key={rowKey}>
                  <tr>
                    <td>
                      <div className="mono fw-semibold">{r.model}</div>
                      <div className="muted">
                        {localizeCheckChannelName(r.channel, locale)}
                      </div>
                    </td>
                    <td className="mono">
                      {r.passed}/{r.total} ·{" "}
                      {r.total ? ((r.passed / r.total) * 100).toFixed(0) : 0}%
                    </td>
                    <td className="mono">
                      {r.rounds}/{report.rounds}
                    </td>
                    <td
                      className="mono"
                      title={
                        r.ttftMs !== undefined
                          ? `${r.ttftMs.toFixed(1)} ms`
                          : undefined
                      }
                    >
                      {r.ttftMs !== undefined
                        ? formatDurationCompact(r.ttftMs)
                        : "—"}
                      {isFastestTtft && (
                        <span className="winner-chip">
                          {t("最快", "Fastest")}
                        </span>
                      )}
                    </td>
                    <td className="mono">
                      {fmtNum(r.tps)}
                      {isFastestTps && (
                        <span className="winner-chip">
                          {t("最快", "Fastest")}
                        </span>
                      )}
                    </td>
                    <td className="mono">
                      {r.cacheHitRatePct !== undefined ? (
                        <div>
                          <span className="kv-hit-badge">
                            {r.cacheHitRatePct.toFixed(1)}%
                          </span>
                          <div className="muted text-xs mt-2xs">
                            {t("读", "read")}{" "}
                            {(r.cacheReadTokens ?? 0).toLocaleString()}
                            {r.cacheSpeedupRatio
                              ? ` · ${r.cacheSpeedupRatio.toFixed(2)}x`
                              : ""}
                          </div>
                        </div>
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </td>
                    <td
                      className="mono"
                      title={
                        r.latencyMs !== undefined
                          ? `${r.latencyMs.toFixed(1)} ms`
                          : undefined
                      }
                    >
                      {r.latencyMs !== undefined
                        ? formatDurationCompact(r.latencyMs)
                        : "—"}
                    </td>
                    <td className="mono">${r.usd.toFixed(4)}</td>
                    <td className="check-reason-cell">
                      <div className="row row-wrap gap-xs">
                        <StatusPill
                          label={formatVerdict(r.verdict, locale)}
                          tone={toneForStatus(r.verdict)}
                        />
                        {r.customScore !== undefined && (
                          <span className="pill mono">
                            {r.verdictLabel ? `${r.verdictLabel} · ` : ""}
                            {Number.isInteger(r.customScore)
                              ? r.customScore
                              : r.customScore.toFixed(1)}
                            /100
                          </span>
                        )}
                      </div>
                      <div className="muted mt-xxs">
                        {localizeCheckReason(r.reason, locale, r.reasonCode)}
                      </div>
                    </td>
                    <td>
                      <div className="row gap-xs">
                        {hasDetails && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            aria-expanded={isExpanded}
                            onClick={() => toggleRow(rowKey)}
                          >
                            <span>
                              {isExpanded
                                ? t("收起", "Hide")
                                : t("明细", "Details")}
                            </span>
                            <Icons.ChevronDown
                              size={12}
                              className={isExpanded ? "rotate-180" : undefined}
                            />
                          </button>
                        )}
                        {targets.some((target) => target.name === r.channel) ? (
                          <button
                            className="btn btn-secondary btn-sm"
                            type="button"
                            onClick={() => {
                              setWatch(r);
                              setError("");
                            }}
                          >
                            {t("设巡检", "Watch")}
                          </button>
                        ) : null}
                      </div>
                    </td>
                  </tr>

                  {isExpanded && hasDetails && (
                    <tr className="pk-expand-row">
                      <td colSpan={10} style={{ padding: 0 }}>
                        <div className="pk-expand-box">
                          {rowProtos.length > 0 && (
                            <div>
                              <div className="text-xs fw-semibold muted mb-xs">
                                {t("分协议表现拆解", "Per-Protocol Breakdown")}
                              </div>
                              <div className="table-wrap">
                                <table className="table">
                                  <thead>
                                    <tr>
                                      <th>{t("接口协议", "Protocol")}</th>
                                      <th>{t("通过率", "Pass Rate")}</th>
                                      <th>{t("首字延迟", "TTFT")}</th>
                                      <th>{t("输出 tok/s", "TPS")}</th>
                                      <th>{t("平均耗时", "Avg Latency")}</th>
                                      <th>{t("KV 缓存", "KV Cache")}</th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {rowProtos.map((row) => (
                                      <tr key={`${rowKey}::${row.protocol}`}>
                                        <td>
                                          {formatProtocolLabel(
                                            row.protocol,
                                            locale,
                                          )}
                                        </td>
                                        <td className="mono">
                                          {row.passed}/{row.total}
                                        </td>
                                        <td className="mono">
                                          {row.ttftMs !== undefined
                                            ? formatDurationCompact(row.ttftMs)
                                            : "—"}
                                        </td>
                                        <td className="mono">
                                          {fmtNum(row.tps)}
                                        </td>
                                        <td className="mono">
                                          {row.latencyMs !== undefined
                                            ? formatDurationCompact(
                                                row.latencyMs,
                                              )
                                            : "—"}
                                        </td>
                                        <td className="mono">
                                          {row.cacheHitRatePct !== undefined ? (
                                            <span className="kv-hit-badge">
                                              {row.cacheHitRatePct.toFixed(1)}%
                                              ·{" "}
                                              {(
                                                row.cacheReadTokens ?? 0
                                              ).toLocaleString()}
                                            </span>
                                          ) : (
                                            <span className="muted">—</span>
                                          )}
                                        </td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              </div>
                            </div>
                          )}

                          {rowSamples.length > 0 && (
                            <div>
                              <div className="text-xs fw-semibold muted mb-xs">
                                {t(
                                  "逐轮明细与 Agent 回执",
                                  "Per-Round Samples",
                                )}
                              </div>
                              <div className="table-wrap">
                                <table className="table">
                                  <thead>
                                    <tr>
                                      <th>{t("轮次", "Round")}</th>
                                      <th>{t("状态", "State")}</th>
                                      <th>
                                        {t("通过 / 警告 / 失败", "P/W/F")}
                                      </th>
                                      <th>{t("KV 缓存", "KV Cache")}</th>
                                      <th>
                                        {t("Agent 步数与回执", "Agent Steps")}
                                      </th>
                                      <th>{t("报告", "Run")}</th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {rowSamples.map((s) => (
                                      <tr key={sampleKey(s)}>
                                        <td className="mono">#{s.round}</td>
                                        <td>
                                          <StatusPill
                                            label={formatStatus(
                                              s.state,
                                              locale,
                                            )}
                                            tone={toneForStatus(s.state)}
                                          />
                                          {s.reason && (
                                            <div className="muted text-xs mt-2xs">
                                              {localizeCheckReason(
                                                s.reason,
                                                locale,
                                                s.reasonCode,
                                              )}
                                            </div>
                                          )}
                                        </td>
                                        <td className="mono">
                                          {s.passed} / {s.warnings} /{" "}
                                          {s.failures}
                                        </td>
                                        <td className="mono">
                                          {s.cacheHitRatePct !== undefined ? (
                                            <span className="kv-hit-badge">
                                              {s.cacheHitRatePct.toFixed(1)}% (
                                              {(
                                                s.cacheReadTokens ?? 0
                                              ).toLocaleString()}
                                              )
                                            </span>
                                          ) : (
                                            <span className="muted">—</span>
                                          )}
                                        </td>
                                        <td>
                                          {s.agents.length > 0 ? (
                                            s.agents.map((a) => (
                                              <div
                                                key={`${a.driver}:${a.task}`}
                                                className="mono text-xs muted"
                                              >
                                                {a.driver} · {a.task} ·{" "}
                                                {a.steps}/{a.target} ·{" "}
                                                {a.passed
                                                  ? t("通过", "Pass")
                                                  : t("失败", "Fail")}
                                              </div>
                                            ))
                                          ) : (
                                            <span className="muted">—</span>
                                          )}
                                        </td>
                                        <td>
                                          {s.runId && (
                                            <button
                                              type="button"
                                              className="btn btn-secondary btn-sm"
                                              onClick={() => onOpen(s.runId!)}
                                            >
                                              {t("完整取证", "Inspect")}
                                            </button>
                                          )}
                                        </td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              </div>
                            </div>
                          )}
                        </div>
                      </td>
                    </tr>
                  )}
                </React.Fragment>
              );
            })}
          </tbody>
        </table>
      </div>

      <p className="muted text-xs m-0">
        {t(
          "点击每行右侧「明细」可展开查看按协议拆解与逐轮 Agent 步数；速度与耗时仅统计通过用例，悬停延迟数值可看精确毫秒。",
          "Click Details on any row to expand per-protocol breakdown and per-round samples; hover durations for exact ms.",
        )}
      </p>

      {watch && (
        <div className="inset-tile inset-tile-lg">
          <div className="fw-semibold mb-sm">
            {watch.channel} / <span className="mono">{watch.model}</span> ·{" "}
            {t("定时连通性巡检", "Scheduled Availability Monitor")}
          </div>
          <div className="field-row">
            <label className="field">
              {t("巡检协议", "Monitor Protocol")}
              <select
                value={protocol}
                onChange={(e) => setProtocol(e.target.value as ProtocolId)}
              >
                {ALL_PROTOCOLS.map((p) => (
                  <option key={p} value={p}>
                    {formatProtocolLabel(p, locale)}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              {t("间隔（秒）", "Interval (sec)")}
              <input
                type="number"
                min={15}
                max={86400}
                value={interval}
                onChange={(e) => setIntervalSec(+e.target.value)}
              />
            </label>
          </div>
          {field}
          <p className="muted mt-0 mb-sm">
            {t(
              "服务运行期间自动执行 smoke 检查，会持续使用该渠道的额度。可在「定时巡检」中管理或删除。",
              "Runs periodic smoke checks while the server is active (consumes quota). Manage or remove it in Monitors & SLA.",
            )}
          </p>
          <div className="btn-row mt-0">
            <button
              className="btn btn-primary btn-sm"
              type="button"
              disabled={
                saving ||
                !concurrencyValid ||
                !Number.isInteger(interval) ||
                interval < 15 ||
                interval > 86400
              }
              onClick={() => void monitor()}
            >
              {t("启用定时巡检", "Enable Monitor")}
            </button>
            <button
              className="btn btn-sm"
              type="button"
              disabled={saving}
              onClick={() => setWatch(undefined)}
            >
              {t("取消", "Cancel")}
            </button>
          </div>
          {error && (
            <AlertBanner
              variant="err"
              className="mt-sm"
              onDismiss={() => setError("")}
            >
              {error}
            </AlertBanner>
          )}
        </div>
      )}
    </div>
  );
}

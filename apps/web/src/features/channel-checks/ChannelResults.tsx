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
  formatProtocolLabel,
  formatStatus,
  formatVerdict,
  useI18n,
} from "../../shared/i18n/index.tsx";
import {
  AlertBanner,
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

function localizeCheckReason(reason: string, locale: "zh" | "en"): string {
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
  const [error, setError] = useState("");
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
      return {
        ...s,
        ttftMs: s.ttftMs ?? m.ttftDistribution?.p50Ms,
        tps: s.tps ?? m.avgDecodeTps ?? m.avgE2eTps,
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
                cacheReadTokens: sumInts(rows.map((x) => x.cacheReadTokens)),
                cacheHitRatePct: avgNums(rows.map((x) => x.cacheHitRatePct)),
              }))
            : undefined;

      return {
        ...r,
        ttftMs: r.ttftMs ?? avgNums(matching.map((s) => s.ttftMs)),
        tps: r.tps ?? avgNums(matching.map((s) => s.tps)),
        cacheReadTokens:
          r.cacheReadTokens ?? sumInts(matching.map((s) => s.cacheReadTokens)),
        cacheCreationTokens:
          r.cacheCreationTokens ??
          sumInts(matching.map((s) => s.cacheCreationTokens)),
        cacheHitRatePct:
          r.cacheHitRatePct ?? avgNums(matching.map((s) => s.cacheHitRatePct)),
        cacheSpeedupRatio:
          r.cacheSpeedupRatio ??
          avgNums(matching.map((s) => s.cacheSpeedupRatio)),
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

  const allProtoRows = useMemo(() => {
    const list: Array<{
      channel: string;
      model: string;
      row: ProtocolCheckBreakdown;
    }> = [];
    for (const r of enrichedRankings) {
      for (const row of r.protocolBreakdown ?? []) {
        list.push({ channel: r.channel, model: r.model, row });
      }
    }
    return list;
  }, [enrichedRankings]);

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

      <div className="table-wrap table-scroll">
        <table className="table">
          <thead>
            <tr>
              <th>{t("模型 / 渠道", "Model / Channel")}</th>
              <th>{t("用例通过", "Cases Passed")}</th>
              <th>{t("完成轮数", "Rounds")}</th>
              <th>{t("首字 ms", "TTFT ms")}</th>
              <th>{t("输出 tok/s", "Output tok/s")}</th>
              <th>{t("KV 缓存命中", "KV Cache")}</th>
              <th>{t("用例 ms", "Latency ms")}</th>
              <th>{t("估算 USD", "Est. USD")}</th>
              <th>{t("建议和依据", "Verdict & Rationale")}</th>
              <th>{t("操作", "Action")}</th>
            </tr>
          </thead>
          <tbody>
            {enrichedRankings.map((r) => (
              <tr key={`${r.channel}::${r.model}`}>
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
                <td className="mono">{fmtNum(r.ttftMs)}</td>
                <td className="mono">{fmtNum(r.tps)}</td>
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
                <td className="mono">{fmtNum(r.latencyMs)}</td>
                <td className="mono">${r.usd.toFixed(5)}</td>
                <td className="check-reason-cell">
                  <div className="row row-wrap gap-xs">
                    <StatusPill
                      label={formatVerdict(r.verdict, locale)}
                      tone={toneForStatus(r.verdict)}
                    />
                    {r.customScore !== undefined && (
                      <span className="pill mono">
                        {r.verdictLabel ? `${r.verdictLabel} · ` : ""}
                        {r.customScore}/100
                      </span>
                    )}
                  </div>
                  <div className="muted mt-xxs">
                    {localizeCheckReason(r.reason, locale)}
                  </div>
                </td>
                <td>
                  {targets.some((target) => target.name === r.channel) ? (
                    <button
                      className="btn btn-secondary btn-sm"
                      type="button"
                      onClick={() => {
                        setWatch(r);
                        setError("");
                      }}
                    >
                      {t("设置巡检", "Add Monitor")}
                    </button>
                  ) : (
                    <span className="muted">{t("临时渠道", "Temporary")}</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {allProtoRows.length > 0 && (
        <details className="fold" open={allProtoRows.length > 1}>
          <summary>
            <span>
              {t(
                "按协议拆分对比（TTFT / 输出速度 / KV 缓存）",
                "Per-Protocol Breakdown (TTFT / TPS / KV Cache)",
              )}
            </span>
            <span className="pill">
              {t(
                `${allProtoRows.length} 组协议`,
                `${allProtoRows.length} protocols`,
              )}
            </span>
          </summary>
          <div className="table-wrap table-scroll">
            <table className="table">
              <thead>
                <tr>
                  <th>{t("模型 / 渠道", "Model / Channel")}</th>
                  <th>{t("接口协议", "Protocol")}</th>
                  <th>{t("通过率", "Pass Rate")}</th>
                  <th>{t("首字 ms", "TTFT ms")}</th>
                  <th>{t("输出 tok/s", "Output tok/s")}</th>
                  <th>{t("平均耗时 ms", "Avg Latency ms")}</th>
                  <th>{t("KV 缓存命中", "KV Cache")}</th>
                </tr>
              </thead>
              <tbody>
                {allProtoRows.map(({ channel, model, row }) => (
                  <tr key={`${channel}::${model}::${row.protocol}`}>
                    <td>
                      <span className="mono fw-semibold">{model}</span>{" "}
                      <span className="muted">
                        · {localizeCheckChannelName(channel, locale)}
                      </span>
                    </td>
                    <td>{formatProtocolLabel(row.protocol, locale)}</td>
                    <td className="mono">
                      {row.passed}/{row.total}
                    </td>
                    <td className="mono">{fmtNum(row.ttftMs)}</td>
                    <td className="mono">{fmtNum(row.tps)}</td>
                    <td className="mono">{fmtNum(row.latencyMs)}</td>
                    <td className="mono">
                      {row.cacheHitRatePct !== undefined ? (
                        <span className="kv-hit-badge">
                          {row.cacheHitRatePct.toFixed(1)}% ·{" "}
                          {(row.cacheReadTokens ?? 0).toLocaleString()}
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
        </details>
      )}

      <p className="muted m-0">
        {t(
          "速度与耗时仅统计通过用例；Agent 多步任务自动从抓包报文汇总平均 TTFT 与端到端速度，KV 缓存命中率按各协议有效输入 token 口径计算。",
          "Speed and latency aggregate passing cases; multi-step agent tasks backfill TTFT & E2E TPS from captured wires, and KV cache hit rate uses protocol-aware effective input tokens.",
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
          <p className="muted mt-0 mb-sm">
            {t(
              "服务运行期间自动执行 smoke 检查，会持续使用该渠道的额度。可在「巡检与 SLA」中删除。",
              "Runs periodic smoke checks while the server is active (consumes quota). Manage or remove it in Monitors & SLA.",
            )}
          </p>
          <div className="btn-row mt-0">
            <button
              className="btn btn-primary btn-sm"
              type="button"
              disabled={
                saving ||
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

      <details className="fold" open={enrichedSamples.length <= 8}>
        <summary>
          <span>
            {t("逐轮明细与 Agent 步数", "Per-Round Samples & Agent Steps")}
          </span>
          <span className="pill">
            {t(
              `${enrichedSamples.length} 条记录`,
              `${enrichedSamples.length} samples`,
            )}
          </span>
        </summary>
        <div className="table-wrap table-scroll">
          <table className="table">
            <thead>
              <tr>
                <th>{t("轮次", "Round")}</th>
                <th>{t("渠道", "Channel")}</th>
                <th>{t("模型", "Model")}</th>
                <th>{t("状态", "State")}</th>
                <th>{t("通过 / 警告 / 失败", "Pass / Warn / Fail")}</th>
                <th>{t("KV 缓存", "KV Cache")}</th>
                <th>{t("工具步数和回执", "Agent Steps & Receipt")}</th>
                <th>{t("记录", "Run")}</th>
              </tr>
            </thead>
            <tbody>
              {enrichedSamples.map((s) => (
                <tr key={sampleKey(s)}>
                  <td className="mono">{s.round}</td>
                  <td>{localizeCheckChannelName(s.channel, locale)}</td>
                  <td className="mono">{s.model}</td>
                  <td className="check-reason-cell">
                    <StatusPill
                      label={formatStatus(s.state, locale)}
                      tone={toneForStatus(s.state)}
                    />
                    {s.reason && (
                      <div className="muted mt-xxs">
                        {localizeCheckReason(s.reason, locale)}
                      </div>
                    )}
                  </td>
                  <td className="mono">
                    {s.passed} / {s.warnings} / {s.failures}
                  </td>
                  <td className="mono">
                    {s.cacheHitRatePct !== undefined ? (
                      <span className="kv-hit-badge">
                        {s.cacheHitRatePct.toFixed(1)}% (
                        {(s.cacheReadTokens ?? 0).toLocaleString()})
                      </span>
                    ) : (
                      <span className="muted">—</span>
                    )}
                  </td>
                  <td>
                    {s.agents.map((a) => (
                      <div key={`${a.driver}:${a.task}`} className="mono muted">
                        {a.driver} · {a.task} · {a.steps}/{a.target} ·{" "}
                        {a.passed ? t("通过", "Pass") : t("失败", "Fail")}
                      </div>
                    ))}
                  </td>
                  <td>
                    {s.runId && (
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => onOpen(s.runId!)}
                      >
                        {t("详情", "Inspect")}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  );
}

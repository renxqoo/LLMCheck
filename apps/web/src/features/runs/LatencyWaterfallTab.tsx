import React, { useMemo, useState } from "react";
import type { CaseResult, WireExchange } from "@llmcheck/spec";
import { formatDurationCompact, useI18n } from "../../shared/i18n/index.tsx";
import { Icons, MetricTerm, StatusPill } from "../../shared/ui/index.ts";
import { formatFriendlyCaseTitle } from "./runDiagnosisHelper.ts";
import {
  classifyCaseStreamMode,
  resolveCaseWaterfall,
} from "./runMetricsHelper.ts";

export function LatencyWaterfallTab({
  cases,
  wires = [],
}: {
  cases: CaseResult[];
  wires?: WireExchange[];
}) {
  const { locale, t } = useI18n();
  const [relativeScale, setRelativeScale] = useState(true);

  const rows = useMemo(() => {
    const mapped = cases.map((c) => {
      const wf = resolveCaseWaterfall(c, wires);
      const total = Math.max(1, wf?.totalMs ?? c.durationMs);
      const streamMode = classifyCaseStreamMode(c, wf, wires);
      return { c, wf, total, streamMode };
    });
    const maxTotal = Math.max(1, ...mapped.map((r) => r.total));
    return { mapped, maxTotal };
  }, [cases, wires]);

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2 className="card-title">
            {t(
              "7 阶段延迟瀑布与流式平滑度",
              "7-Stage Latency Waterfall & Streaming Smoothness",
            )}
          </h2>
          <div className="wf-legend mt-xs">
            <span>
              <span
                className="wf-legend-swatch"
                style={{ background: "var(--bar-1)" }}
              />
              <MetricTerm term="TTFB" label={t("首字节 TTFB", "TTFB")} />
            </span>
            <span>
              <span
                className="wf-legend-swatch"
                style={{ background: "var(--bar-3)" }}
              />
              {t("思考耗时", "Thinking")}
            </span>
            <span>
              <span
                className="wf-legend-swatch"
                style={{ background: "var(--ink)" }}
              />
              {t("正文解码", "Decode")}
            </span>
          </div>
        </div>
        <div
          className="segmented segmented-sm"
          role="group"
          aria-label={t("瀑布图比例模式", "Waterfall scale mode")}
        >
          <button
            type="button"
            className={`segmented-btn ${relativeScale ? "active" : ""}`}
            onClick={() => setRelativeScale(true)}
          >
            {t("等比耗时", "Proportional")}
          </button>
          <button
            type="button"
            className={`segmented-btn ${!relativeScale ? "active" : ""}`}
            onClick={() => setRelativeScale(false)}
          >
            {t("各行占比", "100% Share")}
          </button>
        </div>
      </div>

      <div className="table-wrap">
        <table className="table waterfall-table">
          <thead>
            <tr>
              <th className="wf-col-case">
                <MetricTerm
                  term="FAKE_STREAM"
                  label={t("检测项 / 流式判定", "Check / Streaming")}
                />
              </th>
              <th className="wf-col-num">
                <MetricTerm
                  term="TTFT"
                  label={t("首字 / 思考", "TTFT / Think")}
                />
              </th>
              <th className="wf-col-num">
                <MetricTerm
                  term="TPS"
                  label={t("输出 / 预填充", "Decode / Prefill")}
                />
              </th>
              <th className="wf-col-num">
                <MetricTerm term="ITL" label={t("抖动 / TPOT", "ITL / TPOT")} />
              </th>
              <th className="wf-col-bar">{t("阶段瀑布图", "Waterfall")}</th>
            </tr>
          </thead>
          <tbody>
            {rows.mapped.map(({ c, wf, total, streamMode }) => {
              const barScale = relativeScale
                ? Math.max(8, (total / rows.maxTotal) * 100)
                : 100;
              const pTtfb = wf?.ttfbMs
                ? Math.min(100, (wf.ttfbMs / total) * 100)
                : 0;
              const pThink = wf?.thinkingDurationMs
                ? Math.min(100 - pTtfb, (wf.thinkingDurationMs / total) * 100)
                : 0;
              const pDec = Math.max(0, 100 - pTtfb - pThink);
              const ttftVal = wf?.ttftMs ?? c.ttftMs;
              const tpsPrimary = wf?.decodeTps ?? c.tps;
              const tpsDisplay =
                tpsPrimary !== undefined
                  ? `${tpsPrimary} tok/s`
                  : wf?.e2eTps !== undefined
                    ? `${wf.e2eTps} E2E`
                    : "—";

              const latencySubParts: string[] = [];
              if (wf?.ttfbMs !== undefined) {
                latencySubParts.push(
                  `TTFB ${formatDurationCompact(wf.ttfbMs)}`,
                );
              }
              if (
                wf?.ttfcMs !== undefined &&
                (ttftVal === undefined || Math.abs(wf.ttfcMs - ttftVal) >= 20)
              ) {
                latencySubParts.push(
                  `TTFC ${formatDurationCompact(wf.ttfcMs)}`,
                );
              }
              if (
                wf?.thinkingDurationMs !== undefined &&
                wf.thinkingDurationMs > 0
              ) {
                latencySubParts.push(
                  `${t("思考", "Think")} ${formatDurationCompact(wf.thinkingDurationMs)}`,
                );
              }

              const itlMax = wf?.maxItlMs ?? c.maxItlMs;
              const hasItl = wf?.itlP95Ms !== undefined || itlMax !== undefined;
              const friendlyTitle = formatFriendlyCaseTitle(
                c.caseId,
                c.suiteId,
                c.protocol,
                locale,
              );

              return (
                <tr key={`wf-${c.id}`}>
                  <td className="wf-col-case">
                    <div className="wf-case-title">{friendlyTitle}</div>
                    <div className="wf-case-id mono">{c.caseId}</div>
                    <div className="mt-xs">
                      {streamMode === "fake" ? (
                        <span className="badge-alert-err">
                          <Icons.AlertTriangle size={12} />
                          <span>{t("假流式告警", "FAKE STREAM")}</span>
                        </span>
                      ) : streamMode === "real" ? (
                        <StatusPill
                          label={t("真流式", "Real Stream")}
                          tone="ok"
                        />
                      ) : streamMode === "non_stream" ? (
                        <StatusPill
                          label={t("非流式", "Non-stream")}
                          tone="neutral"
                        />
                      ) : null}
                    </div>
                  </td>
                  <td
                    className="mono wf-col-num"
                    title={[
                      wf?.ttfbMs !== undefined ? `TTFB: ${wf.ttfbMs}ms` : null,
                      ttftVal !== undefined
                        ? `TTFT: ${Math.round(ttftVal)}ms`
                        : null,
                      wf?.ttfcMs !== undefined ? `TTFC: ${wf.ttfcMs}ms` : null,
                      wf?.thinkingDurationMs !== undefined
                        ? `Think: ${Math.round(wf.thinkingDurationMs)}ms`
                        : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  >
                    <div className="wf-val-primary">
                      {ttftVal !== undefined
                        ? formatDurationCompact(ttftVal)
                        : "—"}
                    </div>
                    {latencySubParts.length > 0 && (
                      <div className="wf-val-sub">
                        {latencySubParts.join(" · ")}
                      </div>
                    )}
                  </td>
                  <td className="mono wf-col-num">
                    <div className="wf-val-primary">{tpsDisplay}</div>
                    {wf?.prefillTps !== undefined && (
                      <div className="wf-val-sub">
                        {t("预填充", "Prefill")} {Math.round(wf.prefillTps)}
                      </div>
                    )}
                  </td>
                  <td className="mono wf-col-num">
                    <div className="wf-val-primary">
                      {hasItl
                        ? `${wf?.itlP95Ms !== undefined ? formatDurationCompact(wf.itlP95Ms) : "—"} / ${itlMax !== undefined ? formatDurationCompact(itlMax) : "—"}`
                        : "—"}
                    </div>
                    {(wf?.tpotMs !== undefined ||
                      (wf?.stallCount ?? 0) > 0) && (
                      <div className="wf-val-sub">
                        {wf?.tpotMs !== undefined
                          ? `TPOT ${Math.round(wf.tpotMs)}ms`
                          : ""}
                        {wf?.tpotMs !== undefined && (wf?.stallCount ?? 0) > 0
                          ? " · "
                          : ""}
                        {(wf?.stallCount ?? 0) > 0 && (
                          <span className="wf-stall-warn">
                            {wf!.stallCount} {t("次卡顿", "stalls")}
                          </span>
                        )}
                      </div>
                    )}
                  </td>
                  <td className="wf-col-bar">
                    <div
                      className="wf-bar"
                      style={{ width: `${barScale}%` }}
                      title={`${t("总耗时", "Total")} ${Math.round(total).toLocaleString()}ms`}
                    >
                      <div className="wf-ttfb" style={{ width: `${pTtfb}%` }} />
                      <div
                        className="wf-think"
                        style={{ width: `${pThink}%` }}
                      />
                      <div
                        className="wf-decode"
                        style={{ width: `${pDec}%` }}
                      />
                    </div>
                    <div className="wf-val-sub mono mt-2xs">
                      {t("总", "Total")} {formatDurationCompact(total)}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

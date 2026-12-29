import React from "react";
import type { CaseResult, WireExchange } from "@llmcheck/spec";
import { formatDurationCompact, useI18n } from "../../shared/i18n/index.tsx";
import { StatusPill } from "../../shared/ui/index.ts";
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
  const { t } = useI18n();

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
          <p className="card-desc">
            {t(
              "灰度分段：浅灰 = TTFB · 中灰 = 思考耗时 · 深黑 = 可见文本解码；多步 Agent 任务自动从抓包报文汇总平均 TTFT 与吞吐。",
              "Grayscale breakdown: Light = TTFB · Mid = Thinking · Dark = Decode. Multi-step agent tasks auto-aggregate from captured wires.",
            )}
          </p>
        </div>
      </div>
      <div className="table-wrap">
        <table className="table waterfall-table">
          <thead>
            <tr>
              <th className="wf-col-case">
                {t("用例 / 流式", "Case / Stream")}
              </th>
              <th className="wf-col-num">{t("首字 / 思考", "TTFT / Think")}</th>
              <th className="wf-col-num">
                {t("输出 / 预填充", "Decode / Prefill")}
              </th>
              <th className="wf-col-num">{t("抖动 / TPOT", "ITL / TPOT")}</th>
              <th className="wf-col-bar">{t("阶段瀑布图", "Waterfall")}</th>
            </tr>
          </thead>
          <tbody>
            {cases.map((c) => {
              const wf = resolveCaseWaterfall(c, wires);
              const total = Math.max(1, wf?.totalMs ?? c.durationMs);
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
              const streamMode = classifyCaseStreamMode(c, wf, wires);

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

              return (
                <tr key={`wf-${c.id}`}>
                  <td className="wf-col-case">
                    <div className="mono break-anywhere fw-medium">
                      {c.caseId}
                    </div>
                    <div className="mt-xs">
                      {streamMode === "fake" ? (
                        <StatusPill label={t("假流式", "FAKE")} tone="err" />
                      ) : streamMode === "real" ? (
                        <StatusPill label={t("真流式", "Real")} tone="ok" />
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
                        ? `${wf?.itlP95Ms !== undefined ? Math.round(wf.itlP95Ms) : "—"} / ${itlMax !== undefined ? Math.round(itlMax) : "—"}ms`
                        : "—"}
                    </div>
                    {(wf?.tpotMs !== undefined ||
                      (wf?.stallCount ?? 0) > 0) && (
                      <div className="wf-val-sub">
                        {wf?.tpotMs !== undefined ? `TPOT ${wf.tpotMs}ms` : ""}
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

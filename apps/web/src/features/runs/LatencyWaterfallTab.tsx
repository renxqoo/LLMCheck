import React from "react";
import type { CaseResult, WireExchange } from "@llmcheck/spec";
import { useI18n } from "../../shared/i18n/index.tsx";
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
        <table className="table">
          <thead>
            <tr>
              <th>{t("用例", "Case")}</th>
              <th>TTFB</th>
              <th>TTFT</th>
              <th>TTFC</th>
              <th>{t("思考耗时", "Think")}</th>
              <th>{t("输出速度 (TPS)", "Output TPS")}</th>
              <th>{t("预填充 (TPS)", "Prefill TPS")}</th>
              <th>TPOT</th>
              <th>{t("ITL P95 / 最大卡顿", "ITL P95 / Max")}</th>
              <th>{t("流式真伪", "Stream")}</th>
              <th>{t("瀑布图", "Waterfall")}</th>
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
              const tpsPrimary = wf?.decodeTps ?? c.tps;
              const tpsDisplay =
                tpsPrimary !== undefined
                  ? `${tpsPrimary}`
                  : wf?.e2eTps !== undefined
                    ? `${wf.e2eTps} (E2E)`
                    : "—";
              const streamMode = classifyCaseStreamMode(c, wf, wires);
              return (
                <tr key={`wf-${c.id}`}>
                  <td className="mono">{c.caseId}</td>
                  <td className="mono">
                    {wf?.ttfbMs !== undefined ? `${wf.ttfbMs}ms` : "—"}
                  </td>
                  <td className="mono">
                    {wf?.ttftMs !== undefined
                      ? `${wf.ttftMs}ms`
                      : c.ttftMs !== undefined
                        ? `${Math.round(c.ttftMs)}ms`
                        : "—"}
                  </td>
                  <td className="mono">
                    {wf?.ttfcMs !== undefined ? `${wf.ttfcMs}ms` : "—"}
                  </td>
                  <td className="mono">
                    {wf?.thinkingDurationMs !== undefined
                      ? `${Math.round(wf.thinkingDurationMs)}ms`
                      : "—"}
                  </td>
                  <td className="mono">{tpsDisplay}</td>
                  <td className="mono">
                    {wf?.prefillTps !== undefined ? `${wf.prefillTps}` : "—"}
                  </td>
                  <td className="mono">
                    {wf?.tpotMs !== undefined ? `${wf.tpotMs}ms` : "—"}
                  </td>
                  <td className="mono">
                    {wf?.itlP95Ms !== undefined ? `${wf.itlP95Ms}ms` : "—"} /{" "}
                    {wf?.maxItlMs ?? c.maxItlMs ?? "—"}ms
                    {(wf?.stallCount ?? 0) > 0
                      ? ` (${wf!.stallCount} ${t("次卡顿", "stalls")})`
                      : ""}
                  </td>
                  <td>
                    {streamMode === "fake" ? (
                      <StatusPill label={t("假流式", "FAKE")} tone="err" />
                    ) : streamMode === "real" ? (
                      <StatusPill label={t("真流式", "real")} tone="ok" />
                    ) : streamMode === "non_stream" ? (
                      <StatusPill
                        label={t("非流式", "Non-stream")}
                        tone="neutral"
                      />
                    ) : (
                      <span className="muted">—</span>
                    )}
                  </td>
                  <td>
                    <div className="wf-bar">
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

import React, { useMemo } from "react";
import type {
  CaseResult,
  CaseTrajectoryArtifact,
  RunEvent,
  WireExchange,
} from "@llmcheck/spec";
import { useI18n } from "../../shared/i18n/index.tsx";
import { StatusPill } from "../../shared/ui/index.ts";
import { extractAgentStepTelemetry } from "./runMetricsHelper.ts";

interface TrajectoriesTimelineTabProps {
  cases?: CaseResult[];
  artifacts: CaseTrajectoryArtifact[];
  timeline: RunEvent[];
  wires: WireExchange[];
  onJumpToWire: (wire: WireExchange) => void;
}

export function TrajectoriesTimelineTab({
  cases = [],
  artifacts,
  timeline,
  wires,
  onJumpToWire,
}: TrajectoriesTimelineTabProps) {
  const { t } = useI18n();
  const stepRows = useMemo(() => extractAgentStepTelemetry(cases), [cases]);

  return (
    <div className="bento-stack">
      {stepRows.length > 0 && (
        <section className="card">
          <div className="card-head">
            <div>
              <h2 className="card-title">
                {t(
                  `Agent 逐轮 KV 缓存命中与耗时明细 (${stepRows.length} 步)`,
                  `Per-Step KV Cache Hit & Latency Telemetry (${stepRows.length} steps)`,
                )}
              </h2>
              <p className="card-desc">
                {t(
                  "观察多步长任务每轮的 KV 缓存读取增量、命中率变化与耗时趋势，快速识别中途缓存失效或重新预填充。",
                  "Track per-turn KV cache reads, hit rate progression, and step latency to catch mid-session cache invalidation.",
                )}
              </p>
            </div>
          </div>
          <div className="table-wrap table-scroll">
            <table className="table">
              <thead>
                <tr>
                  <th>{t("步数", "Step")}</th>
                  <th>{t("驱动", "Driver")}</th>
                  <th>{t("耗时", "Latency")}</th>
                  <th>{t("有效输入", "Input Tok")}</th>
                  <th>{t("KV 缓存命中读", "KV Cache Read")}</th>
                  <th>{t("缓存命中率", "KV Hit %")}</th>
                  <th>{t("输出 / 思考", "Out / Think")}</th>
                  <th>{t("摘要", "Summary")}</th>
                </tr>
              </thead>
              <tbody>
                {stepRows.map((row) => (
                  <tr key={`${row.caseId}-${row.stepIndex}`}>
                    <td className="mono fw-semibold nowrap">
                      #{row.stepIndex + 1}
                    </td>
                    <td className="mono muted nowrap">{row.driver}</td>
                    <td className="mono nowrap">
                      {Math.round(row.durationMs)}ms
                    </td>
                    <td className="mono nowrap">
                      {row.inputTokens > 0
                        ? row.inputTokens.toLocaleString()
                        : "—"}
                    </td>
                    <td className="mono nowrap">
                      {row.cacheReadTokens > 0 ? (
                        <span className="kv-hit-badge">
                          {row.cacheReadTokens.toLocaleString()}
                        </span>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td className="nowrap">
                      {row.cacheHitRatePct !== undefined ? (
                        <div className="row gap-xs">
                          <div
                            className="progress-track progress-track-sm"
                            style={{ width: 64 }}
                          >
                            <div
                              className="progress-fill"
                              style={{ width: `${row.cacheHitRatePct}%` }}
                            />
                          </div>
                          <span className="mono text-xs">
                            {row.cacheHitRatePct.toFixed(1)}%
                          </span>
                        </div>
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </td>
                    <td className="mono nowrap">
                      {row.outputTokens.toLocaleString()}
                      {row.reasoningTokens > 0
                        ? ` / ${row.reasoningTokens.toLocaleString()}`
                        : ""}
                    </td>
                    <td className="muted">{row.summary || "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {artifacts.length > 0 && (
        <section className="card">
          <div className="card-head">
            <div>
              <h2 className="card-title">
                {t(
                  `场景与 Agent 执行轨迹 (${artifacts.length})`,
                  `Scenario & Agent Trajectories (${artifacts.length})`,
                )}
              </h2>
              <p className="card-desc">
                {t(
                  "点击任意轮次标签可直接跳转至对应的脱敏抓包报文。",
                  "Click any turn chip to jump straight to its captured wire frame.",
                )}
              </p>
            </div>
          </div>
          {artifacts.map((art) => (
            <div key={art.caseId} className="artifact-item">
              <div className="row row-wrap gap-sm mb-sm">
                <strong className="mono">{art.caseId}</strong>
                <span className="pill">{art.template}</span>
                <StatusPill
                  label={
                    art.objectivePassed
                      ? t("验证通过", "VERIFIED")
                      : t("验证失败", "FAILED")
                  }
                  tone={art.objectivePassed ? "ok" : "err"}
                />
              </div>
              <p className="muted mt-0 mb-sm">{art.verificationOutput}</p>
              <div className="chip-group">
                {art.turns.map(
                  (turn) =>
                    turn.wireId && (
                      <button
                        key={turn.wireId}
                        className="chip mono"
                        type="button"
                        onClick={() => {
                          const wire = wires.find((w) => w.id === turn.wireId);
                          if (wire) {
                            onJumpToWire(wire);
                          }
                        }}
                      >
                        {t("第", "Turn ")}
                        {turn.stepIndex + 1}
                        {t("轮", "")} · {turn.requestId ?? turn.wireId}
                      </button>
                    ),
                )}
              </div>
              <div className={art.fileDiffs.length ? "bento-2-eq" : undefined}>
                <div className="console-box">
                  {JSON.stringify(art.turns, null, 2)}
                </div>
                {art.fileDiffs.length > 0 && (
                  <div className="console-box">
                    {JSON.stringify(art.fileDiffs, null, 2)}
                  </div>
                )}
              </div>
            </div>
          ))}
        </section>
      )}

      <section className="card">
        <div className="card-head">
          <div>
            <h2 className="card-title">
              {t(
                `持久化执行时间线 (${timeline.length} 条事件)`,
                `Persistent Execution Timeline (${timeline.length} events)`,
              )}
            </h2>
          </div>
        </div>
        <div className="console-box console-box-md">
          {timeline.length > 0
            ? timeline
                .map(
                  (ev) =>
                    `#${String(ev.seq).padStart(3, "0")} [${ev.timestamp}] ${ev.type} ${JSON.stringify(ev).slice(0, 180)}`,
                )
                .join("\n")
            : t(
                "暂无持久化时间线事件记录。",
                "No persisted timeline events recorded.",
              )}
        </div>
      </section>
    </div>
  );
}

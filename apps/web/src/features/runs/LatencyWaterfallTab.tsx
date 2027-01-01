import React, { useMemo, useState } from "react";
import {
  computeLatencyDistribution,
  type CaseResult,
  type LatencyDistribution,
  type WireExchange,
} from "@llmcheck/spec";
import {
  formatDurationCompact,
  formatProtocolCompact,
  useI18n,
} from "../../shared/i18n/index.tsx";
import {
  Icons,
  LatencyPercentileBar,
  MetricTerm,
  StatusPill,
} from "../../shared/ui/index.ts";
import { formatFriendlyCaseTitle } from "./runDiagnosisHelper.ts";
import {
  classifyCaseStreamMode,
  resolveCaseWaterfall,
} from "./runMetricsHelper.ts";

type WaterfallSort = "order" | "total_desc" | "ttft_desc" | "tps_desc";

function computeDistribution(
  values: number[],
): LatencyDistribution | undefined {
  const dist = computeLatencyDistribution(values);
  return dist.count > 0 ? dist : undefined;
}

export function LatencyWaterfallTab({
  cases,
  wires = [],
  onJumpToWire,
}: {
  cases: CaseResult[];
  wires?: WireExchange[];
  onJumpToWire?: (wireId: string) => void;
}) {
  const { locale, t } = useI18n();
  const [relativeScale, setRelativeScale] = useState(true);
  const [sortBy, setSortBy] = useState<WaterfallSort>("order");
  const [protoFilter, setProtoFilter] = useState<string>("all");
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const protocols = useMemo(
    () => [...new Set(cases.map((c) => c.protocol))],
    [cases],
  );

  const rows = useMemo(() => {
    const scoped =
      protoFilter === "all"
        ? cases
        : cases.filter((c) => c.protocol === protoFilter);
    const mapped = scoped.map((c, idx) => {
      const wf = resolveCaseWaterfall(c, wires);
      const total = Math.max(1, wf?.totalMs ?? c.durationMs);
      const streamMode = classifyCaseStreamMode(c, wf, wires);
      const ttft = wf?.ttftMs ?? c.ttftMs;
      const tps = wf?.decodeTps ?? c.tps ?? wf?.e2eTps;
      return { c, idx, wf, total, streamMode, ttft, tps };
    });

    const sorted = [...mapped].sort((a, b) => {
      if (sortBy === "total_desc") return b.total - a.total;
      if (sortBy === "ttft_desc") return (b.ttft ?? -1) - (a.ttft ?? -1);
      if (sortBy === "tps_desc") return (b.tps ?? -1) - (a.tps ?? -1);
      return a.idx - b.idx;
    });

    const maxTotal = Math.max(1, ...sorted.map((r) => r.total));
    const ttftDist = computeDistribution(
      sorted
        .map((r) => r.ttft)
        .filter((v): v is number => v !== undefined && Number.isFinite(v)),
    );
    const totalDist = computeDistribution(sorted.map((r) => r.total));
    const fakeCount = sorted.filter((r) => r.streamMode === "fake").length;
    const stallTotal = sorted.reduce(
      (sum, r) => sum + (r.wf?.stallCount ?? 0),
      0,
    );

    return { sorted, maxTotal, ttftDist, totalDist, fakeCount, stallTotal };
  }, [cases, wires, protoFilter, sortBy]);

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
                style={{ background: "var(--viz-ttfb)" }}
              />
              <MetricTerm term="TTFB" label={t("首字节 TTFB", "TTFB")} />
            </span>
            <span>
              <span
                className="wf-legend-swatch"
                style={{ background: "var(--viz-warn)" }}
              />
              {t("首字等待", "Prefill/Wait")}
            </span>
            <span>
              <span
                className="wf-legend-swatch"
                style={{ background: "var(--viz-think)" }}
              />
              {t("思考耗时", "Thinking")}
            </span>
            <span>
              <span
                className="wf-legend-swatch"
                style={{ background: "var(--viz-decode)" }}
              />
              {t("正文解码", "Decode")}
            </span>
            {rows.fakeCount > 0 && (
              <span className="text-err fw-semibold">
                <span
                  className="wf-legend-swatch"
                  style={{ background: "var(--viz-err)" }}
                />
                {t(
                  `检出 ${rows.fakeCount} 项假流式`,
                  `${rows.fakeCount} Fake Stream`,
                )}
              </span>
            )}
            {rows.stallTotal > 0 && (
              <span className="wf-stall-warn">
                {t(
                  `累计 ${rows.stallTotal} 次流式卡顿`,
                  `${rows.stallTotal} total stalls`,
                )}
              </span>
            )}
          </div>
        </div>

        <div className="row row-wrap gap-xs">
          <select
            className="select-compact"
            aria-label={t("排序方式", "Sort waterfall")}
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as WaterfallSort)}
          >
            <option value="order">{t("按执行顺序", "Execution Order")}</option>
            <option value="total_desc">
              {t("按总耗时降序", "Slowest Total")}
            </option>
            <option value="ttft_desc">{t("按首字最慢", "Slowest TTFT")}</option>
            <option value="tps_desc">{t("按输出最快", "Fastest TPS")}</option>
          </select>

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
      </div>

      {/* Percentile Distribution Summary Strip */}
      {(rows.ttftDist || rows.totalDist) && (
        <div className="wf-dist-grid mb-md">
          {rows.ttftDist && (
            <LatencyPercentileBar
              label={t("首字延迟分布 (TTFT)", "TTFT Distribution")}
              distribution={rows.ttftDist}
              locale={locale}
            />
          )}
          {rows.totalDist && (
            <LatencyPercentileBar
              label={t("端到端总耗时分布", "End-to-End Total Latency")}
              distribution={rows.totalDist}
              locale={locale}
            />
          )}
        </div>
      )}

      {protocols.length > 1 && (
        <div className="chip-group mt-0 mb-md">
          <button
            type="button"
            className={`chip ${protoFilter === "all" ? "selected" : ""}`}
            onClick={() => setProtoFilter("all")}
          >
            <span>{t("全部协议", "All Protocols")}</span>
            <span className="chip-count">{cases.length}</span>
          </button>
          {protocols.map((p) => (
            <button
              key={p}
              type="button"
              className={`chip ${protoFilter === p ? "selected" : ""}`}
              onClick={() => setProtoFilter(p)}
            >
              <span>{formatProtocolCompact(p, locale)}</span>
              <span className="chip-count">
                {cases.filter((c) => c.protocol === p).length}
              </span>
            </button>
          ))}
        </div>
      )}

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
                  label={t("吞吐 / 预填充", "Throughput / Prefill")}
                />
              </th>
              <th className="wf-col-num">
                <MetricTerm term="ITL" label={t("抖动 / TPOT", "ITL / TPOT")} />
              </th>
              <th className="wf-col-bar">
                {t(
                  "阶段瀑布图（点击行看 7 阶段明细）",
                  "7-Stage Waterfall (Click row)",
                )}
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.sorted.map(({ c, wf, total, streamMode }) => {
              const barScale = relativeScale
                ? Math.max(8, (total / rows.maxTotal) * 100)
                : 100;
              const ttfbMs = Math.max(0, wf?.ttfbMs ?? 0);
              const ttftVal = wf?.ttftMs ?? c.ttftMs;
              const waitMs = Math.max(0, (ttftVal ?? ttfbMs) - ttfbMs);
              const thinkMs = Math.max(0, wf?.thinkingDurationMs ?? 0);
              const pTtfb = Math.min(100, (ttfbMs / total) * 100);
              const pWait = Math.min(100 - pTtfb, (waitMs / total) * 100);
              const pThink = Math.min(
                100 - pTtfb - pWait,
                (thinkMs / total) * 100,
              );
              const pDec = Math.max(0, 100 - pTtfb - pWait - pThink);
              const tpsPrimary = wf?.decodeTps ?? c.tps;
              const tpsDisplay =
                tpsPrimary !== undefined
                  ? `${t("解码", "Decode")} ${tpsPrimary} tok/s`
                  : wf?.e2eTps !== undefined
                    ? `E2E ${wf.e2eTps} tok/s`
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
              const isExpanded = expandedId === c.id;
              const firstWireId = c.wireIds?.[0];

              return (
                <React.Fragment key={`wf-${c.id}`}>
                  <tr
                    className={`wf-clickable-row${isExpanded ? " is-expanded" : ""}${streamMode === "fake" ? " is-fake-row" : ""}`}
                    onClick={() =>
                      setExpandedId((prev) => (prev === c.id ? null : c.id))
                    }
                  >
                    <td className="wf-col-case">
                      <div className="wf-case-title">{friendlyTitle}</div>
                      <div className="wf-case-id mono">{c.caseId}</div>
                      <div className="mt-xs row row-wrap gap-xs">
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
                        {wf && wf.frameCount > 0 && (
                          <span className="muted text-xs mono">
                            {wf.frameCount} {t("帧", "frames")}
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="mono wf-col-num">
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
                          {t("预填充", "Prefill")} {Math.round(wf.prefillTps)}{" "}
                          tok/s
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
                            ? `TPOT ${Math.round(wf.tpotMs)}ms/tok`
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
                      <div className="wf-bar-track">
                        <div
                          className={`wf-bar${streamMode === "fake" ? " wf-bar-fake" : ""}`}
                          style={{ width: `${barScale}%` }}
                          title={`${t("总耗时", "Total")} ${Math.round(total).toLocaleString()}ms`}
                        >
                          <div
                            className="wf-ttfb"
                            style={{ width: `${pTtfb}%` }}
                          />
                          {pWait > 0 && (
                            <div
                              className="wf-wait"
                              style={{ width: `${pWait}%` }}
                            />
                          )}
                          <div
                            className="wf-think"
                            style={{ width: `${pThink}%` }}
                          />
                          <div
                            className="wf-decode"
                            style={{ width: `${pDec}%` }}
                          />
                        </div>
                      </div>
                      <div className="row-between mt-2xs">
                        <span className="wf-val-sub mono">
                          {t("总", "Total")} {formatDurationCompact(total)}
                        </span>
                        <span className="wf-val-sub mono">
                          {Math.round(pTtfb)}% / {Math.round(pWait)}% /{" "}
                          {Math.round(pThink)}% / {Math.round(pDec)}%
                        </span>
                      </div>
                    </td>
                  </tr>

                  {isExpanded && (
                    <tr className="wf-detail-row">
                      <td colSpan={5}>
                        <div className="wf-detail-box">
                          <div className="wf-stage-grid">
                            <div className="wf-stage-pill">
                              <span className="muted text-xs">TTFB</span>
                              <strong className="mono text-sm">
                                {wf?.ttfbMs !== undefined
                                  ? formatDurationCompact(wf.ttfbMs)
                                  : "—"}
                              </strong>
                            </div>
                            <div className="wf-stage-pill">
                              <span className="muted text-xs">TTFT</span>
                              <strong className="mono text-sm">
                                {ttftVal !== undefined
                                  ? formatDurationCompact(ttftVal)
                                  : "—"}
                              </strong>
                            </div>
                            <div className="wf-stage-pill">
                              <span className="muted text-xs">TTFR</span>
                              <strong className="mono text-sm">
                                {wf?.ttfrMs !== undefined
                                  ? formatDurationCompact(wf.ttfrMs)
                                  : "—"}
                              </strong>
                            </div>
                            <div className="wf-stage-pill">
                              <span className="muted text-xs">TTFC</span>
                              <strong className="mono text-sm">
                                {wf?.ttfcMs !== undefined
                                  ? formatDurationCompact(wf.ttfcMs)
                                  : "—"}
                              </strong>
                            </div>
                            <div className="wf-stage-pill">
                              <span className="muted text-xs">
                                {t("思考阶段", "Thinking")}
                              </span>
                              <strong className="mono text-sm">
                                {wf?.thinkingDurationMs !== undefined
                                  ? formatDurationCompact(wf.thinkingDurationMs)
                                  : "—"}
                              </strong>
                            </div>
                            <div className="wf-stage-pill">
                              <span className="muted text-xs">
                                {t("正文解码", "Decode")}
                              </span>
                              <strong className="mono text-sm">
                                {wf?.decodeDurationMs !== undefined
                                  ? formatDurationCompact(wf.decodeDurationMs)
                                  : "—"}
                              </strong>
                            </div>
                            <div className="wf-stage-pill">
                              <span className="muted text-xs">
                                {t("帧数 / 均字", "Frames / Chars")}
                              </span>
                              <strong className="mono text-sm">
                                {wf?.frameCount ?? 0} /{" "}
                                {wf?.avgCharsPerFrame !== undefined
                                  ? wf.avgCharsPerFrame.toFixed(1)
                                  : "—"}
                              </strong>
                            </div>
                          </div>

                          {firstWireId && onJumpToWire && (
                            <div className="mt-sm">
                              <button
                                type="button"
                                className="btn btn-sm"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onJumpToWire(firstWireId);
                                }}
                              >
                                <Icons.ExternalLink size={12} />
                                <span>
                                  {t(
                                    "前往抓包查看逐帧 SSE 时序",
                                    "Inspect SSE Frames in Wire Inspector",
                                  )}
                                </span>
                              </button>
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
    </section>
  );
}

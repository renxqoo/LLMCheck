import React, { useEffect, useMemo, useState } from "react";
import type { WireExchange } from "@llmcheck/spec";
import { formatDurationCompact, useI18n } from "../../shared/i18n/index.tsx";
import { CopyButton, Icons, StatusPill } from "../../shared/ui/index.ts";
import { formatByteSize } from "../../shared/utils/download.ts";
import { parseUpstreamErrorBody } from "../../shared/utils/errorDiagnostics.ts";

interface WireInspectorTabProps {
  wires: WireExchange[];
  selectedWire: WireExchange | null;
  highlightFrameSeq?: number;
  onSelectWire: (wire: WireExchange) => void;
  onCopyError: () => void;
}

type WireFilter = "all" | "error" | "sse" | "json";
type WirePaneTab = "response" | "request" | "frames" | "raw";

function wireStatusTone(w: WireExchange): "ok" | "warn" | "err" {
  if (w.error) return "err";
  if (w.statusCode !== undefined && w.statusCode >= 200 && w.statusCode < 300) {
    return "ok";
  }
  if (w.statusCode !== undefined && w.statusCode >= 300 && w.statusCode < 400) {
    return "warn";
  }
  return "err";
}

function tryPrettyJson(raw: string): {
  formatted: string;
  parsed: unknown | null;
} {
  const trimmed = raw.trim();
  if (!trimmed) return { formatted: "", parsed: null };
  try {
    const parsed = JSON.parse(trimmed);
    return { formatted: JSON.stringify(parsed, null, 2), parsed };
  } catch {
    return { formatted: raw, parsed: null };
  }
}

function extractRequestQuickSummary(
  parsed: unknown,
): Array<{ k: string; v: string }> {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return [];
  }
  const obj = parsed as Record<string, unknown>;
  const chips: Array<{ k: string; v: string }> = [];
  if (typeof obj.model === "string") chips.push({ k: "model", v: obj.model });
  if (typeof obj.stream === "boolean") {
    chips.push({ k: "stream", v: String(obj.stream) });
  }
  if (typeof obj.max_tokens === "number") {
    chips.push({ k: "max_tokens", v: String(obj.max_tokens) });
  } else if (typeof obj.max_completion_tokens === "number") {
    chips.push({
      k: "max_completion_tokens",
      v: String(obj.max_completion_tokens),
    });
  } else if (typeof obj.max_output_tokens === "number") {
    chips.push({ k: "max_output_tokens", v: String(obj.max_output_tokens) });
  }
  if (typeof obj.temperature === "number") {
    chips.push({ k: "temperature", v: String(obj.temperature) });
  }
  if (Array.isArray(obj.messages)) {
    chips.push({ k: "messages", v: `${obj.messages.length}` });
  } else if (Array.isArray(obj.contents)) {
    chips.push({ k: "contents", v: `${obj.contents.length}` });
  }
  if (Array.isArray(obj.tools)) {
    chips.push({ k: "tools", v: `${obj.tools.length}` });
  }
  if (obj.thinking && typeof obj.thinking === "object") {
    chips.push({ k: "thinking", v: JSON.stringify(obj.thinking) });
  } else if (obj.reasoning && typeof obj.reasoning === "object") {
    chips.push({ k: "reasoning", v: JSON.stringify(obj.reasoning) });
  }
  return chips;
}

export function WireInspectorTab({
  wires,
  selectedWire,
  highlightFrameSeq,
  onSelectWire,
  onCopyError,
}: WireInspectorTabProps) {
  const { t } = useI18n();
  const [filter, setFilter] = useState<WireFilter>("all");
  const [query, setQuery] = useState("");
  const [paneTab, setPaneTab] = useState<WirePaneTab>("response");

  // If caller jumped to a specific fault frame, automatically open the SSE Frames tab
  useEffect(() => {
    if (highlightFrameSeq !== undefined && selectedWire?.sseFrames.length) {
      setPaneTab("frames");
    } else if (selectedWire) {
      setPaneTab((prev) =>
        prev === "frames" && selectedWire.sseFrames.length === 0
          ? "response"
          : prev,
      );
    }
  }, [selectedWire, highlightFrameSeq]);

  const counts = useMemo(() => {
    let err = 0;
    let sse = 0;
    let json = 0;
    for (const w of wires) {
      if (wireStatusTone(w) === "err") err += 1;
      if ((w.sseStats?.frameCount ?? 0) > 0 || w.sseFrames.length > 0) {
        sse += 1;
      } else {
        json += 1;
      }
    }
    return { all: wires.length, error: err, sse, json };
  }, [wires]);

  const filteredWires = useMemo(() => {
    const q = query.trim().toLowerCase();
    return wires
      .map((w, origIdx) => ({ w, origIdx }))
      .filter(({ w }) => {
        const isSse =
          (w.sseStats?.frameCount ?? 0) > 0 || w.sseFrames.length > 0;
        if (filter === "error" && wireStatusTone(w) !== "err") return false;
        if (filter === "sse" && !isSse) return false;
        if (filter === "json" && isSse) return false;
        if (!q) return true;
        return (
          w.id.toLowerCase().includes(q) ||
          w.caseId.toLowerCase().includes(q) ||
          w.urlRedacted.toLowerCase().includes(q) ||
          String(w.statusCode ?? "").includes(q) ||
          (w.error ?? "").toLowerCase().includes(q)
        );
      });
  }, [wires, filter, query]);

  const caseTotals = useMemo(() => {
    const map = new Map<string, number>();
    for (const w of wires) {
      map.set(w.caseId, (map.get(w.caseId) ?? 0) + 1);
    }
    return map;
  }, [wires]);

  const caseTurnNumbers = useMemo(() => {
    const seen = new Map<string, number>();
    const map = new Map<string, number>();
    for (const w of wires) {
      const n = (seen.get(w.caseId) ?? 0) + 1;
      seen.set(w.caseId, n);
      map.set(w.id, n);
    }
    return map;
  }, [wires]);

  const maxTotalMs = useMemo(
    () => Math.max(1, ...wires.map((w) => w.timings.totalMs)),
    [wires],
  );

  const parsedResponse = useMemo(
    () =>
      selectedWire
        ? tryPrettyJson(selectedWire.responseBodyPreview)
        : { formatted: "", parsed: null },
    [selectedWire],
  );
  const parsedRequest = useMemo(
    () =>
      selectedWire
        ? tryPrettyJson(selectedWire.requestBodyPreview)
        : { formatted: "", parsed: null },
    [selectedWire],
  );
  const requestChips = useMemo(
    () => extractRequestQuickSummary(parsedRequest.parsed),
    [parsedRequest.parsed],
  );
  const upstreamError = useMemo(() => {
    if (!selectedWire) return null;
    if (
      selectedWire.statusCode !== undefined &&
      selectedWire.statusCode >= 200 &&
      selectedWire.statusCode < 300 &&
      !selectedWire.error
    ) {
      return null;
    }
    return parseUpstreamErrorBody({
      bodyPreview: selectedWire.responseBodyPreview,
    });
  }, [selectedWire]);

  const rawJsonText = useMemo(() => {
    if (!selectedWire) return "";
    return JSON.stringify(
      {
        id: selectedWire.id,
        caseId: selectedWire.caseId,
        traceMode: selectedWire.traceMode,
        method: selectedWire.method,
        urlRedacted: selectedWire.urlRedacted,
        statusCode: selectedWire.statusCode,
        error: selectedWire.error,
        timings: selectedWire.timings,
        sseStats: selectedWire.sseStats,
        requestHeaders: selectedWire.requestHeaders,
        requestBodyPreview: selectedWire.requestBodyPreview,
        responseHeaders: selectedWire.responseHeaders,
        responseBodyPreview: selectedWire.responseBodyPreview,
        sseFramesSample: selectedWire.sseFrames.slice(0, 40),
      },
      null,
      2,
    );
  }, [selectedWire]);

  const frameCount =
    selectedWire?.sseStats?.frameCount ?? selectedWire?.sseFrames.length ?? 0;

  return (
    <section className="card">
      <div className="card-head card-head-compact">
        <div>
          <h2 id="wire-inspector" className="card-title">
            {t(
              `脱敏报文抓包检视器 (${wires.length})`,
              `Redacted Wire Frame Inspector (${wires.length})`,
            )}
          </h2>
          <p className="card-desc">
            {t(
              "类似浏览器 Network 面板：自动格式化请求与响应 JSON、高亮上游报错、可视化 SSE 逐帧间隔，密钥落盘前已自动脱敏。",
              "DevTools-style inspector: pretty-printed Request/Response JSON, highlighted upstream errors, and frame-by-frame SSE timing.",
            )}
          </p>
        </div>
        <div className="row gap-xs">
          {selectedWire?.reproCurl && (
            <CopyButton
              key={`${selectedWire.id}-curl`}
              text={selectedWire.reproCurl}
              label={t("复制报文 curl", "Copy curl")}
              copiedLabel={t("已复制 curl", "Copied")}
              className="btn btn-primary btn-sm"
              iconSize={12}
              onError={onCopyError}
            />
          )}
          {selectedWire && (
            <CopyButton
              key={`${selectedWire.id}-json`}
              text={rawJsonText}
              label={t("复制 JSON", "Copy JSON")}
              copiedLabel={t("已复制", "Copied")}
              className="btn btn-secondary btn-sm"
              iconSize={12}
              onError={onCopyError}
            />
          )}
        </div>
      </div>

      {/* Filter + Search Bar */}
      <div className="row-between row-wrap gap-sm mb-md">
        <div className="chip-group m-0">
          {(
            [
              ["all", t("全部", "All"), counts.all],
              ["error", t("异常 4xx/5xx", "Errors"), counts.error],
              ["sse", t("SSE 流式", "SSE Stream"), counts.sse],
              ["json", t("非流式 JSON", "JSON"), counts.json],
            ] as const
          ).map(([id, label, count]) => (
            <button
              key={id}
              type="button"
              className={`chip ${filter === id ? "selected" : ""}${id !== "all" && count === 0 ? " chip-zero" : ""}`}
              onClick={() => setFilter(id)}
            >
              {id === "error" && count > 0 && (
                <span className="status-dot err" aria-hidden="true" />
              )}
              <span>{label}</span>
              <span className="chip-count">{count}</span>
            </button>
          ))}
        </div>

        <div
          className="input-search-wrap filter-search-compact"
          style={{ width: 230 }}
        >
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t(
              "搜索用例、URL、状态码…",
              "Search case, URL, status…",
            )}
            aria-label={t("筛选抓包报文", "Filter captured wires")}
          />
          <span className="input-search-icon">
            <Icons.Search size={13} />
          </span>
        </div>
      </div>

      <div className="wire-inspector-shell">
        {/* Left Request List */}
        <div
          className="wire-list"
          role="listbox"
          aria-label={t("抓包请求列表", "Captured wire exchanges")}
        >
          {filteredWires.length === 0 ? (
            <div className="muted text-center p-md text-sm">
              {wires.length === 0
                ? t("暂无抓包报文记录。", "No wire exchanges recorded.")
                : t("无匹配的报文记录。", "No wire exchanges match filter.")}
            </div>
          ) : (
            filteredWires.map(({ w, origIdx }) => {
              const turnNum = caseTurnNumbers.get(w.id) ?? 1;
              const totalForCase = caseTotals.get(w.caseId) ?? 1;
              const isSelected = selectedWire?.id === w.id;
              const wFrames = w.sseStats?.frameCount ?? w.sseFrames.length;
              const tone = wireStatusTone(w);
              const barPct = Math.max(
                4,
                Math.min(100, (w.timings.totalMs / maxTotalMs) * 100),
              );
              return (
                <button
                  key={w.id}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  className={`wire-list-item${isSelected ? " active" : ""}${tone === "err" ? " is-err" : ""}`}
                  onClick={() => onSelectWire(w)}
                >
                  <div className="wire-item-head">
                    <span className="wire-item-seq mono">#{origIdx + 1}</span>
                    <span className="wire-item-case mono" title={w.caseId}>
                      {w.caseId}
                    </span>
                    <StatusPill
                      label={
                        w.statusCode !== undefined
                          ? `HTTP ${w.statusCode}`
                          : "ERR"
                      }
                      tone={tone}
                      mono
                    />
                  </div>
                  <div className="wire-item-meta mono">
                    <span>
                      {totalForCase > 1 && (
                        <>
                          {t(
                            `第 ${turnNum}/${totalForCase} 轮`,
                            `T${turnNum}/${totalForCase}`,
                          )}
                          {" · "}
                        </>
                      )}
                      {w.timings.ttftMs !== undefined
                        ? `TTFT ${formatDurationCompact(w.timings.ttftMs)} · `
                        : w.timings.ttfbMs !== undefined
                          ? `TTFB ${formatDurationCompact(w.timings.ttfbMs)} · `
                          : ""}
                      {formatDurationCompact(w.timings.totalMs)}
                    </span>
                    <span className="wire-item-sse">
                      {wFrames > 0 ? `SSE ${wFrames}` : t("JSON", "JSON")}
                    </span>
                  </div>
                  <div className="wire-mini-bar">
                    <div
                      className={`wire-mini-bar-fill tone-${tone}`}
                      style={{ width: `${barPct}%` }}
                    />
                  </div>
                </button>
              );
            })
          )}
        </div>

        {/* Right Structured DevTools Inspector */}
        <div className="wire-detail-pane">
          {!selectedWire ? (
            <div className="inset-tile text-center muted p-md">
              {t(
                "请选择左侧一条抓包记录，查看结构化请求、响应、耗时与 SSE 帧。",
                "Select a wire exchange on the left to inspect headers, payload, timings, and SSE frames.",
              )}
            </div>
          ) : (
            <>
              {/* Summary Header Strip */}
              <div className="wire-summary-head">
                <div className="row row-wrap gap-xs min-w-0">
                  <span className="wire-method-badge mono">
                    {selectedWire.method}
                  </span>
                  <span
                    className="wire-url mono truncate"
                    title={selectedWire.urlRedacted}
                  >
                    {selectedWire.urlRedacted}
                  </span>
                </div>
                <div className="row row-wrap gap-xs mt-xs">
                  <StatusPill
                    label={
                      selectedWire.statusCode !== undefined
                        ? `HTTP ${selectedWire.statusCode}`
                        : t("网络错误", "Network Error")
                    }
                    tone={wireStatusTone(selectedWire)}
                    mono
                  />
                  <span className="pill mono text-xs">
                    {t("总耗时", "Total")}{" "}
                    {formatDurationCompact(selectedWire.timings.totalMs)}
                  </span>
                  {selectedWire.timings.ttfbMs !== undefined && (
                    <span className="pill mono text-xs">
                      TTFB {formatDurationCompact(selectedWire.timings.ttfbMs)}
                    </span>
                  )}
                  {selectedWire.timings.ttftMs !== undefined && (
                    <span className="pill mono text-xs">
                      TTFT {formatDurationCompact(selectedWire.timings.ttftMs)}
                    </span>
                  )}
                  <span className="pill mono text-xs">
                    ↑ {formatByteSize(selectedWire.requestByteLength)} · ↓{" "}
                    {formatByteSize(selectedWire.responseByteLength)}
                  </span>
                  <span className="pill mono text-xs muted">
                    {selectedWire.id}
                  </span>
                </div>

                {/* Visual Timing Proportion Bar */}
                {selectedWire.timings.totalMs > 0 && (
                  <div className="wire-timing-bar mt-sm">
                    {(() => {
                      const total = Math.max(1, selectedWire.timings.totalMs);
                      const ttfb = Math.min(
                        total,
                        selectedWire.timings.ttfbMs ?? 0,
                      );
                      const waitFirst = Math.max(
                        0,
                        Math.min(
                          total - ttfb,
                          (selectedWire.timings.ttftMs ?? ttfb) - ttfb,
                        ),
                      );
                      const body = Math.max(0, total - ttfb - waitFirst);
                      return (
                        <>
                          <div
                            className="wire-t-seg"
                            style={{
                              width: `${(ttfb / total) * 100}%`,
                              background: "var(--viz-ttfb)",
                            }}
                            title={`TTFB: ${formatDurationCompact(ttfb)}`}
                          />
                          {waitFirst > 0 && (
                            <div
                              className="wire-t-seg"
                              style={{
                                width: `${(waitFirst / total) * 100}%`,
                                background: "var(--viz-think)",
                              }}
                              title={`TTFB→TTFT: ${formatDurationCompact(waitFirst)}`}
                            />
                          )}
                          {body > 0 && (
                            <div
                              className="wire-t-seg"
                              style={{
                                width: `${(body / total) * 100}%`,
                                background:
                                  wireStatusTone(selectedWire) === "err"
                                    ? "var(--viz-err)"
                                    : "var(--viz-decode)",
                              }}
                              title={`Stream/Body: ${formatDurationCompact(body)}`}
                            />
                          )}
                        </>
                      );
                    })()}
                  </div>
                )}
              </div>

              {/* Error highlight callout if wire failed */}
              {(selectedWire.error || upstreamError) && (
                <div className="wire-error-callout">
                  <div className="row-between row-wrap gap-xs">
                    <strong className="text-xs text-err">
                      {selectedWire.error
                        ? t("传输层 / 网络错误", "Transport / Network Error")
                        : t("上游返回错误体", "Upstream Error Body")}
                    </strong>
                    {upstreamError?.requestId && (
                      <CopyButton
                        text={upstreamError.requestId}
                        label={`request_id: ${upstreamError.requestId}`}
                        copiedLabel={t("已复制 ID", "Copied")}
                        className="btn btn-sm err-mini-copy mono"
                        iconSize={11}
                        onError={onCopyError}
                      />
                    )}
                  </div>
                  <div className="mono text-xs mt-2xs">
                    {selectedWire.error ?? upstreamError?.message}
                  </div>
                </div>
              )}

              {/* Sub-tabs: Response / Request / SSE Frames / Raw */}
              <div className="wire-subtabs">
                <div className="segmented segmented-sm" role="tablist">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={paneTab === "response"}
                    className={`segmented-btn ${paneTab === "response" ? "active" : ""}`}
                    onClick={() => setPaneTab("response")}
                  >
                    {t("响应内容", "Response")}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={paneTab === "request"}
                    className={`segmented-btn ${paneTab === "request" ? "active" : ""}`}
                    onClick={() => setPaneTab("request")}
                  >
                    {t("请求内容", "Request")}
                  </button>
                  {frameCount > 0 && (
                    <button
                      type="button"
                      role="tab"
                      aria-selected={paneTab === "frames"}
                      className={`segmented-btn ${paneTab === "frames" ? "active" : ""}`}
                      onClick={() => setPaneTab("frames")}
                    >
                      {t(
                        `SSE 帧时序 (${frameCount})`,
                        `SSE Frames (${frameCount})`,
                      )}
                    </button>
                  )}
                  <button
                    type="button"
                    role="tab"
                    aria-selected={paneTab === "raw"}
                    className={`segmented-btn ${paneTab === "raw" ? "active" : ""}`}
                    onClick={() => setPaneTab("raw")}
                  >
                    {t("原始 JSON", "Raw")}
                  </button>
                </div>

                {selectedWire.sseStats && (
                  <div className="row row-wrap gap-xs text-xs mono">
                    {selectedWire.sseStats.hasDoneSentinel ? (
                      <span className="badge-alert-ok">✓ [DONE]</span>
                    ) : selectedWire.sseStats.isEventStream ? (
                      <span className="badge-alert-err">
                        ✕ {t("无结束帧", "No [DONE]")}
                      </span>
                    ) : null}
                    {selectedWire.sseStats.utf8ReplacementCount > 0 && (
                      <span className="badge-alert-err">
                        UTF-8 ✕ {selectedWire.sseStats.utf8ReplacementCount}
                      </span>
                    )}
                    {selectedWire.sseStats.invalidJsonFrames > 0 && (
                      <span className="badge-alert-err">
                        JSON ✕ {selectedWire.sseStats.invalidJsonFrames}
                      </span>
                    )}
                    {selectedWire.sseStats.stallCount > 0 && (
                      <span className="badge-alert-warn">
                        {t(
                          `卡顿 ${selectedWire.sseStats.stallCount} 次`,
                          `${selectedWire.sseStats.stallCount} stalls`,
                        )}
                      </span>
                    )}
                  </div>
                )}
              </div>

              {/* Tab Content */}
              {paneTab === "response" && (
                <div className="stack-sm">
                  <details className="fold-panel">
                    <summary>
                      <span>
                        {t(
                          `响应头 Headers (${Object.keys(selectedWire.responseHeaders).length})`,
                          `Response Headers (${Object.keys(selectedWire.responseHeaders).length})`,
                        )}
                      </span>
                    </summary>
                    <div className="fold-panel-body">
                      <div className="wire-kv-grid mono text-xs">
                        {Object.entries(selectedWire.responseHeaders).map(
                          ([k, v]) => (
                            <React.Fragment key={k}>
                              <span className="muted">{k}</span>
                              <span className="break-anywhere">{v}</span>
                            </React.Fragment>
                          ),
                        )}
                      </div>
                    </div>
                  </details>

                  <pre className="console-box wire-code-box">
                    {parsedResponse.formatted ||
                      t(
                        "（空响应体或纯 SSE 流，请切换「SSE 帧时序」查看）",
                        "(Empty body or SSE stream — open SSE Frames tab)",
                      )}
                  </pre>
                </div>
              )}

              {paneTab === "request" && (
                <div className="stack-sm">
                  {requestChips.length > 0 && (
                    <div className="err-context-strip">
                      {requestChips.map((c) => (
                        <span key={c.k} className="err-ctx-chip tone-info">
                          <span className="err-ctx-k">{c.k}</span>
                          <span className="err-ctx-v mono">{c.v}</span>
                        </span>
                      ))}
                    </div>
                  )}

                  <details className="fold-panel">
                    <summary>
                      <span>
                        {t(
                          `脱敏请求头 Headers (${Object.keys(selectedWire.requestHeaders).length})`,
                          `Redacted Request Headers (${Object.keys(selectedWire.requestHeaders).length})`,
                        )}
                      </span>
                    </summary>
                    <div className="fold-panel-body">
                      <div className="wire-kv-grid mono text-xs">
                        {Object.entries(selectedWire.requestHeaders).map(
                          ([k, v]) => (
                            <React.Fragment key={k}>
                              <span className="muted">{k}</span>
                              <span className="break-anywhere">{v}</span>
                            </React.Fragment>
                          ),
                        )}
                      </div>
                    </div>
                  </details>

                  <pre className="console-box wire-code-box">
                    {parsedRequest.formatted ||
                      t("（无请求体）", "(No request body)")}
                  </pre>
                </div>
              )}

              {paneTab === "frames" && (
                <div className="wire-frames-wrap">
                  {selectedWire.sseFrames.length === 0 ? (
                    <div className="inset-tile text-xs muted">
                      {t(
                        "当前精简抓包模式未保存逐帧详情（请使用 full 抓包模式保留全量 SSE 帧）。",
                        "Compact trace mode omitted individual SSE frames (use full trace mode to persist all frames).",
                      )}
                    </div>
                  ) : (
                    <table className="table wire-frames-table">
                      <thead>
                        <tr>
                          <th className="nowrap">#</th>
                          <th className="nowrap">{t("间隔 +ms", "Delta")}</th>
                          <th className="nowrap">{t("事件", "Event")}</th>
                          <th className="nowrap">{t("大小", "Bytes")}</th>
                          <th>{t("帧内容 (data)", "Frame Payload")}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {selectedWire.sseFrames.slice(0, 120).map((fr) => {
                          const isFault =
                            highlightFrameSeq !== undefined &&
                            fr.seq === highlightFrameSeq;
                          const isStall = fr.deltaMs >= 1500;
                          const isSlow = fr.deltaMs >= 500 && fr.deltaMs < 1500;
                          const hasBadUtf8 = fr.data.includes("\uFFFD");
                          return (
                            <tr
                              key={fr.seq}
                              className={
                                isFault || hasBadUtf8
                                  ? "wire-frame-fault"
                                  : isStall
                                    ? "wire-frame-stall"
                                    : undefined
                              }
                            >
                              <td className="mono nowrap fw-semibold">
                                #{fr.seq}
                                {isFault && (
                                  <span className="assert-sev-tag assert-sev-critical ml-xs">
                                    {t("故障帧", "FAULT")}
                                  </span>
                                )}
                              </td>
                              <td className="mono nowrap">
                                <span
                                  className={
                                    isStall
                                      ? "text-err fw-semibold"
                                      : isSlow
                                        ? "wf-stall-warn"
                                        : "muted"
                                  }
                                >
                                  +{formatDurationCompact(fr.deltaMs)}
                                </span>
                              </td>
                              <td className="mono text-xs nowrap muted">
                                {fr.isComment
                                  ? ":comment"
                                  : (fr.event ?? "message")}
                              </td>
                              <td className="mono text-xs nowrap muted">
                                {fr.byteLength}B
                              </td>
                              <td className="mono text-xs break-anywhere">
                                {fr.data.slice(0, 260)}
                                {fr.data.length > 260 ? "…" : ""}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  )}
                </div>
              )}

              {paneTab === "raw" && (
                <pre className="console-box wire-code-box">{rawJsonText}</pre>
              )}
            </>
          )}
        </div>
      </div>
    </section>
  );
}

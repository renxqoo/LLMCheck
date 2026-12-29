import React from "react";
import type { WireExchange } from "@llmcheck/spec";
import { formatDurationCompact, useI18n } from "../../shared/i18n/index.tsx";
import { CopyButton, StatusPill } from "../../shared/ui/index.ts";

interface WireInspectorTabProps {
  wires: WireExchange[];
  selectedWire: WireExchange | null;
  onSelectWire: (wire: WireExchange) => void;
  onCopyError: () => void;
}

function wireStatusTone(statusCode: number | undefined): "ok" | "warn" | "err" {
  if (statusCode !== undefined && statusCode >= 200 && statusCode < 300) {
    return "ok";
  }
  if (statusCode !== undefined && statusCode >= 300 && statusCode < 400) {
    return "warn";
  }
  return "err";
}

export function WireInspectorTab({
  wires,
  selectedWire,
  onSelectWire,
  onCopyError,
}: WireInspectorTabProps) {
  const { t } = useI18n();

  // Compute per-case turn numbering when a multi-step case produces multiple wires
  const caseTotals = new Map<string, number>();
  for (const w of wires) {
    caseTotals.set(w.caseId, (caseTotals.get(w.caseId) ?? 0) + 1);
  }
  const caseSeen = new Map<string, number>();

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2 id="wire-inspector" className="card-title">
            {t(
              `脱敏报文抓包检视器 (${wires.length})`,
              `Redacted Wire Frame Inspector (${wires.length})`,
            )}
          </h2>
          <p className="card-desc">
            {t(
              "落盘前自动抹除 API 密钥。点击左侧任意请求查看脱敏请求头、耗时与 SSE 原始帧。",
              "Secrets are automatically stripped before storage. Select any exchange to inspect headers, timings, and SSE frames.",
            )}
          </p>
        </div>
        {selectedWire?.reproCurl && (
          <CopyButton
            key={selectedWire.id}
            text={selectedWire.reproCurl}
            label={t("复制报文 curl", "Copy Wire curl")}
            copiedLabel={t("已复制 curl", "Copied wire curl")}
            onError={onCopyError}
          />
        )}
      </div>

      <div className="bento-2">
        <div
          className="wire-list"
          role="listbox"
          aria-label={t("抓包请求列表", "Captured wire exchanges")}
        >
          {wires.length === 0 ? (
            <div className="muted text-center p-md">
              {t("暂无抓包报文记录。", "No wire exchanges recorded.")}
            </div>
          ) : (
            wires.map((w, idx) => {
              const turnNum = (caseSeen.get(w.caseId) ?? 0) + 1;
              caseSeen.set(w.caseId, turnNum);
              const totalForCase = caseTotals.get(w.caseId) ?? 1;
              const isSelected = selectedWire?.id === w.id;
              const frameCount = w.sseStats?.frameCount ?? 0;
              return (
                <button
                  key={w.id}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  className={`wire-list-item${isSelected ? " active" : ""}`}
                  onClick={() => onSelectWire(w)}
                >
                  <div className="wire-item-head">
                    <span className="wire-item-seq mono">#{idx + 1}</span>
                    <span className="wire-item-case mono" title={w.caseId}>
                      {w.caseId}
                    </span>
                    <StatusPill
                      label={
                        w.statusCode !== undefined
                          ? `HTTP ${w.statusCode}`
                          : "ERR"
                      }
                      tone={wireStatusTone(w.statusCode)}
                      mono
                    />
                  </div>
                  <div className="wire-item-meta mono">
                    <span>
                      {totalForCase > 1 && (
                        <>
                          {t(
                            `第 ${turnNum}/${totalForCase} 轮`,
                            `Turn ${turnNum}/${totalForCase}`,
                          )}
                          {" · "}
                        </>
                      )}
                      {w.timings.ttftMs !== undefined
                        ? `TTFT ${formatDurationCompact(w.timings.ttftMs)} · `
                        : w.timings.ttfbMs !== undefined
                          ? `TTFB ${formatDurationCompact(w.timings.ttfbMs)} · `
                          : ""}
                      {t("总", "Total")}{" "}
                      {formatDurationCompact(w.timings.totalMs)}
                    </span>
                    <span className="wire-item-sse">
                      {frameCount > 0
                        ? `SSE ${frameCount}`
                        : t("非流式", "JSON")}
                    </span>
                  </div>
                </button>
              );
            })
          )}
        </div>

        <div className="console-box console-box-tall">
          {selectedWire
            ? JSON.stringify(
                {
                  id: selectedWire.id,
                  traceMode: selectedWire.traceMode,
                  method: selectedWire.method,
                  urlRedacted: selectedWire.urlRedacted,
                  statusCode: selectedWire.statusCode,
                  error: selectedWire.error,
                  timings: selectedWire.timings,
                  sseStats: selectedWire.sseStats,
                  requestHeaders: selectedWire.requestHeaders,
                  requestBodyPreview: selectedWire.requestBodyPreview.slice(
                    0,
                    1200,
                  ),
                  responseHeaders: selectedWire.responseHeaders,
                  responsePreview: selectedWire.responseBodyPreview.slice(
                    0,
                    1200,
                  ),
                  sseFramesSample: selectedWire.sseFrames.slice(0, 25),
                },
                null,
                2,
              )
            : t(
                "请选择一条抓包记录，以查看脱敏请求头、耗时分布和 SSE 帧。",
                "Select a captured wire exchange to inspect redacted headers, timings, and SSE frames.",
              )}
        </div>
      </div>
    </section>
  );
}

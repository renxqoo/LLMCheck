import React from "react";
import type { WireExchange } from "@llmcheck/spec";
import { useI18n } from "../../shared/i18n/index.tsx";
import { CopyButton } from "../../shared/ui/index.ts";

interface WireInspectorTabProps {
  wires: WireExchange[];
  selectedWire: WireExchange | null;
  onSelectWire: (wire: WireExchange) => void;
  onCopyError: () => void;
}

export function WireInspectorTab({
  wires,
  selectedWire,
  onSelectWire,
  onCopyError,
}: WireInspectorTabProps) {
  const { t } = useI18n();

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
        <div className="table-wrap table-scroll">
          <table className="table">
            <thead>
              <tr>
                <th>{t("用例", "Case")}</th>
                <th>HTTP</th>
                <th>{t("TTFB / TTFT / 总耗时", "TTFB / TTFT / Total")}</th>
                <th>SSE</th>
              </tr>
            </thead>
            <tbody>
              {wires.map((w) => (
                <tr
                  key={w.id}
                  className={
                    selectedWire?.id === w.id
                      ? "cursor-pointer row-selected"
                      : "cursor-pointer"
                  }
                  onClick={() => onSelectWire(w)}
                >
                  <td className="mono">{w.caseId}</td>
                  <td className="mono">{w.statusCode ?? "ERR"}</td>
                  <td className="mono">
                    {w.timings.ttfbMs ? Math.round(w.timings.ttfbMs) : "—"}/
                    {w.timings.ttftMs ? Math.round(w.timings.ttftMs) : "—"}/
                    {Math.round(w.timings.totalMs)}ms
                  </td>
                  <td className="mono">{w.sseStats?.frameCount ?? 0}</td>
                </tr>
              ))}
            </tbody>
          </table>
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

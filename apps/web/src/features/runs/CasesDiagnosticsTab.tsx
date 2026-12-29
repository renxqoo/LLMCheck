import React, { useMemo, useState } from "react";
import type { CaseResult } from "@llmcheck/spec";
import {
  dedupeAssertionMessage,
  formatDurationCompact,
  formatProtocolCompact,
  formatProtocolLabel,
  formatStatus,
  localizeRunText,
  useI18n,
} from "../../shared/i18n/index.tsx";
import {
  CopyButton,
  StatusPill,
  toneForStatus,
} from "../../shared/ui/index.ts";
import { computeCaseKvSummary } from "./runMetricsHelper.ts";

const STATUS_FILTERS = [
  "all",
  "failed",
  "warning",
  "flaky",
  "passed",
  "skipped",
] as const;

type StatusFilterKey = (typeof STATUS_FILTERS)[number];

function matchesCaseFilter(status: string, filter: StatusFilterKey): boolean {
  if (filter === "all") return true;
  if (filter === "failed") return status === "failed" || status === "error";
  return status === filter;
}

interface CasesDiagnosticsTabProps {
  cases: CaseResult[];
  onCopyError: () => void;
}

export function CasesDiagnosticsTab({
  cases,
  onCopyError,
}: CasesDiagnosticsTabProps) {
  const { locale, t } = useI18n();
  const [statusFilter, setStatusFilter] = useState<StatusFilterKey>("all");

  const statusCounts = useMemo(() => {
    const counts: Record<StatusFilterKey, number> = {
      all: cases.length,
      failed: 0,
      warning: 0,
      flaky: 0,
      passed: 0,
      skipped: 0,
    };
    for (const c of cases) {
      if (c.status === "failed" || c.status === "error") {
        counts.failed += 1;
      } else if (c.status === "warning") {
        counts.warning += 1;
      } else if (c.status === "flaky") {
        counts.flaky += 1;
      } else if (c.status === "passed") {
        counts.passed += 1;
      } else if (c.status === "skipped") {
        counts.skipped += 1;
      }
    }
    return counts;
  }, [cases]);

  const filteredCases = useMemo(
    () => cases.filter((c) => matchesCaseFilter(c.status, statusFilter)),
    [cases, statusFilter],
  );

  return (
    <section className="card">
      <div className="card-head card-head-compact">
        <div>
          <h2 className="card-title">
            {t("用例矩阵与根因诊断", "Case Matrix & Root-Cause Diagnostics")}
          </h2>
          <p className="card-desc">
            {t(
              "按结果筛选，查看判定公式阈值并一键复制脱敏复现 curl。",
              "Filter by outcome, inspect formula thresholds, and copy 1-click redacted curl repros.",
            )}
          </p>
        </div>
      </div>

      <div className="chip-group mt-0 mb-md">
        {STATUS_FILTERS.map((st) => {
          const count = statusCounts[st];
          const isZero = st !== "all" && count === 0;
          return (
            <button
              key={st}
              type="button"
              className={`chip ${statusFilter === st ? "selected" : ""}${isZero ? " chip-zero" : ""}`}
              onClick={() => setStatusFilter(st)}
            >
              <span>{formatStatus(st, locale)}</span>
              <span className="chip-count">{count}</span>
            </button>
          );
        })}
      </div>

      <div className="table-wrap">
        <table className="table cases-table">
          <thead>
            <tr>
              <th className="case-col-id">{t("规则 / 用例", "Rule / Case")}</th>
              <th className="case-col-protocol">
                {t("协议 / 驱动", "Protocol / Driver")}
              </th>
              <th className="case-col-status">{t("状态", "Status")}</th>
              <th className="case-col-duration">{t("耗时", "Duration")}</th>
              <th className="case-col-diag">
                {t("断言与根因诊断", "Assertions & Diagnostics")}
              </th>
            </tr>
          </thead>
          <tbody>
            {filteredCases.length === 0 ? (
              <tr>
                <td colSpan={5} className="table-empty-cell">
                  {t(
                    "当前筛选条件下暂无用例记录。",
                    "No cases match the selected filter.",
                  )}
                </td>
              </tr>
            ) : (
              filteredCases.map((c) => {
                const kv = computeCaseKvSummary(c);
                const hasTokens = kv.effectiveInput > 0 || kv.outputTokens > 0;
                const attempts = c.attempts ?? 1;
                const fullProtocol = formatProtocolLabel(c.protocol, locale);
                const ttftMs = c.waterfall?.ttftMs ?? c.ttftMs;
                return (
                  <tr key={c.id}>
                    <td className="case-col-id">
                      <div className="case-id">
                        {c.ruleId ? `[${c.ruleId}] ` : ""}
                        {c.caseId}
                      </div>
                      <div className="muted case-title">
                        {localizeRunText(c.title, locale)}
                      </div>
                      {hasTokens && (
                        <div className="case-token-strip mono">
                          <span>
                            {t("输入", "In")}{" "}
                            {kv.effectiveInput.toLocaleString()}
                          </span>
                          <span>·</span>
                          <span>
                            {t("输出", "Out")}{" "}
                            {kv.outputTokens.toLocaleString()}
                          </span>
                          {kv.cacheRead > 0 && (
                            <>
                              <span>·</span>
                              <span className="kv-hit-badge">
                                {t("KV 命中", "KV Hit")}{" "}
                                {kv.cacheRead.toLocaleString()} (
                                {kv.cacheHitRatePct ?? 0}%)
                              </span>
                            </>
                          )}
                          {kv.cacheCreate > 0 && (
                            <>
                              <span>·</span>
                              <span>
                                {t("缓存写", "Cache Write")}{" "}
                                {kv.cacheCreate.toLocaleString()}
                              </span>
                            </>
                          )}
                          {kv.reasoningTokens > 0 && (
                            <>
                              <span>·</span>
                              <span>
                                {t("思考", "Think")}{" "}
                                {kv.reasoningTokens.toLocaleString()}
                              </span>
                            </>
                          )}
                          {kv.speedupRatio && (
                            <>
                              <span>·</span>
                              <span>
                                {t("缓存加速", "Speedup")} {kv.speedupRatio}x
                              </span>
                            </>
                          )}
                        </div>
                      )}
                      {Array.isArray(c.metrics?.reasoningTokensByTurn) && (
                        <div className="muted mt-2xs">
                          {t("每轮思考 Token：", "Reasoning tokens/turn: ")}
                          {c.metrics.reasoningTokensByTurn
                            .map((n) => n ?? t("未上报", "unreported"))
                            .join(" / ")}
                        </div>
                      )}
                      {c.reproCurl && (
                        <CopyButton
                          text={c.reproCurl}
                          label={t("复制脱敏 curl", "Copy Redacted curl")}
                          copiedLabel={t("已复制 curl", "Copied curl")}
                          className="btn btn-secondary btn-sm mt-sm"
                          iconSize={12}
                          onError={onCopyError}
                        />
                      )}
                    </td>
                    <td className="case-col-protocol">
                      <div className="case-protocol-name" title={fullProtocol}>
                        {formatProtocolCompact(c.protocol, locale)}
                      </div>
                      <div className="case-meta-sub">
                        <span className="case-driver-tag">{c.driver}</span>
                        <span
                          className={`case-attempt-tag${attempts > 1 ? " retry" : ""}`}
                          title={t(
                            `共执行 ${attempts} 次尝试`,
                            `${attempts} attempt(s)`,
                          )}
                        >
                          {t(`第 ${attempts} 次`, `att ${attempts}`)}
                        </span>
                      </div>
                    </td>
                    <td className="case-col-status">
                      <StatusPill
                        label={formatStatus(c.status, locale)}
                        tone={toneForStatus(c.status)}
                      />
                    </td>
                    <td
                      className="case-col-duration mono"
                      title={`${Math.round(c.durationMs).toLocaleString()} ms`}
                    >
                      <div className="case-duration-primary">
                        {formatDurationCompact(c.durationMs)}
                      </div>
                      {ttftMs !== undefined && Number.isFinite(ttftMs) && (
                        <div
                          className="case-duration-sub"
                          title={`TTFT ${Math.round(ttftMs).toLocaleString()} ms`}
                        >
                          TTFT {formatDurationCompact(ttftMs)}
                        </div>
                      )}
                    </td>
                    <td className="case-col-diag">
                      {c.assertions.length > 0 && (
                        <div className="case-assertion-list">
                          {c.assertions.map((a) => {
                            const nameText = localizeRunText(a.name, locale);
                            const msgText = dedupeAssertionMessage(
                              nameText,
                              localizeRunText(a.message, locale),
                            );
                            return (
                              <div key={a.id} className="case-assertion-item">
                                <span
                                  className={`status-dot ${a.passed ? "ok" : "err"}`}
                                />
                                <div className="case-assertion-body">
                                  <strong>{nameText}</strong>
                                  {msgText && (
                                    <>
                                      {": "}
                                      <span className="muted">{msgText}</span>
                                    </>
                                  )}
                                  {a.formula && (
                                    <span className="muted mono">
                                      {" "}
                                      [{a.formula} | {a.threshold}]
                                    </span>
                                  )}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                      {(c.diagnostics ?? []).map((dg, i) => (
                        <div
                          key={`${c.id}-${dg.stage}-${dg.category}-${i}`}
                          className="diag-box"
                        >
                          <div className="mono">
                            <strong>
                              [{dg.stage} / {dg.category}]
                            </strong>{" "}
                            {t("归属：", "Owner: ")}
                            <code>{dg.owner}</code>
                          </div>
                          <div>
                            {t("原因：", "Why: ")}
                            {dg.why}
                          </div>
                          <div className="muted">
                            {t("修复建议：", "Fix: ")}
                            {dg.remediation}
                          </div>
                        </div>
                      ))}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}

import React, { useMemo, useState } from "react";
import type { CaseResult } from "@llmcheck/spec";
import {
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

interface CasesDiagnosticsTabProps {
  cases: CaseResult[];
  onCopyError: () => void;
}

export function CasesDiagnosticsTab({
  cases,
  onCopyError,
}: CasesDiagnosticsTabProps) {
  const { locale, t } = useI18n();
  const [statusFilter, setStatusFilter] = useState<string>("all");

  const filteredCases = useMemo(
    () =>
      statusFilter === "all"
        ? cases
        : cases.filter((c) => c.status === statusFilter),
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
        {STATUS_FILTERS.map((st) => (
          <button
            key={st}
            type="button"
            className={`chip ${statusFilter === st ? "selected" : ""}`}
            onClick={() => setStatusFilter(st)}
          >
            {formatStatus(st, locale)}
          </button>
        ))}
      </div>

      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>{t("规则 / 用例", "Rule / Case")}</th>
              <th>{t("协议 / 驱动", "Protocol / Driver")}</th>
              <th>{t("状态", "Status")}</th>
              <th>{t("耗时", "Duration")}</th>
              <th>{t("断言与根因诊断", "Assertions & Diagnostics")}</th>
            </tr>
          </thead>
          <tbody>
            {filteredCases.map((c) => {
              const kv = computeCaseKvSummary(c);
              const hasTokens = kv.effectiveInput > 0 || kv.outputTokens > 0;
              return (
                <tr key={c.id}>
                  <td>
                    <div className="mono fw-semibold">
                      {c.ruleId ? `[${c.ruleId}] ` : ""}
                      {c.caseId}
                    </div>
                    <div className="muted">
                      {localizeRunText(c.title, locale)}
                    </div>
                    {hasTokens && (
                      <div className="case-token-strip mono">
                        <span>
                          {t("输入", "In")} {kv.effectiveInput.toLocaleString()}
                        </span>
                        <span>·</span>
                        <span>
                          {t("输出", "Out")} {kv.outputTokens.toLocaleString()}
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
                      <div className="muted">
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
                  <td>
                    <div>{formatProtocolLabel(c.protocol, locale)}</div>
                    <div className="muted mono">
                      {c.driver} ·{" "}
                      {t(
                        `第 ${c.attempts ?? 1} 次尝试`,
                        `att=${c.attempts ?? 1}`,
                      )}
                    </div>
                  </td>
                  <td>
                    <StatusPill
                      label={formatStatus(c.status, locale)}
                      tone={toneForStatus(c.status)}
                    />
                  </td>
                  <td className="mono">{Math.round(c.durationMs)}ms</td>
                  <td>
                    {c.assertions.map((a) => (
                      <div key={a.id} className="text-md mb-xs">
                        <span
                          className={`status-dot inline-dot ${a.passed ? "ok" : "err"}`}
                        />
                        <strong>{localizeRunText(a.name, locale)}</strong>:{" "}
                        <span className="muted">
                          {localizeRunText(a.message, locale)}
                        </span>
                        {a.formula && (
                          <span className="muted mono">
                            {" "}
                            [{a.formula} | {a.threshold}]
                          </span>
                        )}
                      </div>
                    ))}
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
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

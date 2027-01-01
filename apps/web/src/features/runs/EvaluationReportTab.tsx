import React, { useMemo, useState } from "react";
import type { EvaluationReport, Scorecard } from "@llmcheck/spec";
import {
  dedupeAssertionMessage,
  formatStatus,
  useI18n,
  type Locale,
} from "../../shared/i18n/index.tsx";

function formatRuleDetailsMessage(
  label: string,
  message: string,
  locale: Locale,
): string {
  const deduped = dedupeAssertionMessage(label, message);
  if (locale !== "zh") return deduped;
  const obsMatch = deduped.match(
    /^observed\s+(.+?)\s+(passed|failed)\s+(.+)$/i,
  );
  if (obsMatch) {
    const [, obs, outcome, cond] = obsMatch;
    return outcome?.toLowerCase() === "passed"
      ? `实测 ${obs}，满足 ${cond}`
      : `实测 ${obs}，未满足 ${cond}`;
  }
  const obsExpMatch = deduped.match(/^observed\s+(.+?),\s*expected\s+(.+)$/i);
  if (obsExpMatch) {
    return `实测 ${obsExpMatch[1]}，期望 ${obsExpMatch[2]}`;
  }
  const matchedMatch = deduped.match(/^matched\s*\((.+)\)$/i);
  if (matchedMatch) {
    return `达标（实测 ${matchedMatch[1]}）`;
  }
  return deduped;
}
import { StatusPill } from "../../shared/ui/index.ts";
import {
  buildObservedMetricGroups,
  type MetricSnapshotCategory,
} from "./evaluationMetricsHelper.ts";

interface EvaluationReportTabProps {
  evaluation: EvaluationReport;
  scorecard?: Scorecard;
}

function toneForRuleStatus(
  status: EvaluationReport["ruleResults"][number]["status"],
): "ok" | "warn" | "err" | "neutral" {
  if (status === "pass") return "ok";
  if (status === "warn") return "warn";
  if (status === "fail") return "err";
  return "neutral";
}

function toneForVerdict(
  verdict: EvaluationReport["verdict"],
): "ok" | "warn" | "err" {
  if (verdict === "pass") return "ok";
  if (verdict === "warn") return "warn";
  return "err";
}

export function EvaluationReportTab({
  evaluation,
  scorecard,
}: EvaluationReportTabProps) {
  const { locale, t } = useI18n();
  const [metricCategory, setMetricCategory] = useState<
    "all" | MetricSnapshotCategory
  >("all");

  const metricGroups = useMemo(
    () => buildObservedMetricGroups(evaluation.metrics, locale),
    [evaluation.metrics, locale],
  );

  const totalMetricCount = useMemo(
    () => metricGroups.reduce((sum, g) => sum + g.rows.length, 0),
    [metricGroups],
  );

  const effectiveCategory =
    metricCategory === "all" ||
    metricGroups.some((g) => g.category === metricCategory)
      ? metricCategory
      : "all";

  const visibleGroups = useMemo(
    () =>
      effectiveCategory === "all"
        ? metricGroups
        : metricGroups.filter((g) => g.category === effectiveCategory),
    [metricGroups, effectiveCategory],
  );

  return (
    <section className="card bento-stack">
      <div className="row-between row-wrap gap-md">
        <div className="stack-xs">
          <div className="row row-wrap gap-sm">
            <h3 className="card-title">
              {t("自定义测试集判定报告", "Custom TestSet Verdict")}
            </h3>
            {evaluation.testSetName && (
              <span className="pill mono">
                {evaluation.testSetName}@v{evaluation.testSetVersion ?? 1}
              </span>
            )}
            <StatusPill
              label={`${evaluation.verdictLabel} (${evaluation.customScore}/100)`}
              tone={toneForVerdict(evaluation.verdict)}
            />
          </div>
          <div className="muted text-sm">
            {evaluation.summary}
            {evaluation.baselineName
              ? ` · ${t("对比基线", "Baseline")}: ${evaluation.baselineName}`
              : ""}
          </div>
        </div>

        <div className="row gap-md text-sm">
          <div>
            <span className="muted">
              {evaluation.ruleResults.some(
                (r) => r.status !== "skipped" && r.severity !== "info",
              )
                ? t("规则达标分", "Rule Score")
                : t("自定义得分", "Score")}
              :{" "}
            </span>
            <strong className="mono">{evaluation.customScore}/100</strong>
          </div>
          {((scorecard && scorecard.grade !== "N/A") ||
            (!scorecard &&
              typeof evaluation.metrics["scorecard.overall"] === "number" &&
              evaluation.metrics["scorecard.overall"] > 0)) && (
            <div>
              <span className="muted">{t("基础评分卡", "Scorecard")}: </span>
              <strong className="mono">
                {scorecard
                  ? scorecard.overall
                  : evaluation.metrics["scorecard.overall"]}
                /100
              </strong>
            </div>
          )}
          <div>
            <span className="muted">{t("硬门禁失败", "Hard Fails")}: </span>
            <strong className="mono">{evaluation.hardFailures}</strong>
          </div>
          <div>
            <span className="muted">{t("必过失败", "Req Fails")}: </span>
            <strong className="mono">{evaluation.requiredCasesFailed}</strong>
          </div>
          <div>
            <span className="muted">{t("警告", "Warnings")}: </span>
            <strong className="mono">{evaluation.warnings}</strong>
          </div>
        </div>
      </div>

      {evaluation.ruleResults.length === 0 ? (
        <div className="muted text-sm">
          {t(
            "该测试集未配置汇总指标规则，已按用例通过率与必过项直接判定。",
            "No summary metric rules were configured; verdict is derived from weighted case pass rate.",
          )}
        </div>
      ) : (
        <div className="table-wrap table-scroll">
          <table className="table">
            <thead>
              <tr>
                <th className="nowrap">{t("规则", "Rule")}</th>
                <th className="nowrap">{t("指标字段", "Metric Field")}</th>
                <th className="nowrap">{t("观测值", "Observed")}</th>
                <th className="nowrap">{t("目标条件", "Target")}</th>
                <th className="nowrap">{t("基线对比", "Baseline")}</th>
                <th className="nowrap">{t("状态", "Status")}</th>
                <th>{t("说明", "Details")}</th>
              </tr>
            </thead>
            <tbody>
              {evaluation.ruleResults.map((r) => (
                <tr key={r.ruleId}>
                  <td>
                    <strong>{r.label}</strong>
                    {r.scope && (
                      <div className="muted text-xs mono">
                        {JSON.stringify(r.scope)}
                      </div>
                    )}
                  </td>
                  <td className="mono text-xs nowrap">{r.field}</td>
                  <td className="mono nowrap">
                    {r.observedValue !== undefined && r.observedValue !== null
                      ? String(r.observedValue)
                      : "—"}
                  </td>
                  <td className="mono text-xs nowrap">
                    {r.op}{" "}
                    {r.target !== undefined
                      ? typeof r.target === "string"
                        ? r.target
                        : JSON.stringify(r.target)
                      : ""}
                  </td>
                  <td className="mono text-xs nowrap">
                    {r.baselineValue !== undefined
                      ? `${r.baselineValue} (${r.baselineDelta !== undefined && r.baselineDelta >= 0 ? "+" : ""}${r.baselineDelta ?? 0})`
                      : "—"}
                  </td>
                  <td className="nowrap">
                    <StatusPill
                      label={formatStatus(r.status, locale)}
                      tone={toneForRuleStatus(r.status)}
                    />
                  </td>
                  <td className="text-xs muted">
                    {formatRuleDetailsMessage(r.label, r.message, locale)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Full Observed Metrics Snapshot */}
      <details className="fold-panel mt-0">
        <summary>
          <span className="row gap-sm">
            <span>
              {t("全部观测指标快照", "Full Observed Metrics Snapshot")}
            </span>
            <span className="pill mono">{totalMetricCount}</span>
          </span>
          <span className="fold-summary-hint">
            {t(
              "按维度分组 · 含单位、参考方向与备注说明",
              "Grouped by dimension · with units, target direction & notes",
            )}
          </span>
        </summary>

        <div className="fold-panel-body">
          {totalMetricCount === 0 ? (
            <div className="muted text-sm">
              {t("本次运行暂无观测指标。", "No observed metrics recorded.")}
            </div>
          ) : (
            <>
              {metricGroups.length > 1 && (
                <div className="chip-group mt-0 mb-sm">
                  <button
                    type="button"
                    className={`chip ${effectiveCategory === "all" ? "selected" : ""}`}
                    onClick={() => setMetricCategory("all")}
                  >
                    <span>{t("全部", "All")}</span>
                    <span className="chip-count">{totalMetricCount}</span>
                  </button>
                  {metricGroups.map((group) => (
                    <button
                      key={group.category}
                      type="button"
                      className={`chip ${effectiveCategory === group.category ? "selected" : ""}`}
                      onClick={() => setMetricCategory(group.category)}
                    >
                      <span>{group.label}</span>
                      <span className="chip-count">{group.rows.length}</span>
                    </button>
                  ))}
                </div>
              )}

              <div className="table-wrap metrics-snapshot-wrap">
                <table className="table metrics-snapshot-table">
                  <thead>
                    <tr>
                      <th className="metric-col-name">
                        {t("指标名称 / 字段", "Metric / Key")}
                      </th>
                      <th className="metric-col-val">
                        {t("观测值", "Observed")}
                      </th>
                      <th className="metric-col-dir">
                        {t("参考方向", "Direction")}
                      </th>
                      <th className="metric-col-note">
                        {t("备注说明", "Notes")}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleGroups.map((group) => (
                      <React.Fragment key={group.category}>
                        {effectiveCategory === "all" &&
                          metricGroups.length > 1 && (
                            <tr className="metric-group-tr">
                              <td colSpan={4} className="metric-group-cell">
                                <span>{group.label}</span>
                                <span className="metric-group-count">
                                  {group.rows.length}
                                </span>
                              </td>
                            </tr>
                          )}
                        {group.rows.map((row) => (
                          <tr key={row.key}>
                            <td className="metric-col-name">
                              <div className="metric-name-label">
                                {row.label}
                              </div>
                              <div className="metric-name-key mono">
                                {row.key}
                              </div>
                            </td>
                            <td
                              className="metric-col-val mono"
                              title={row.value.rawText}
                            >
                              <div className="metric-val-primary">
                                {row.value.display}
                              </div>
                              {row.value.subtext && (
                                <div className="metric-val-sub">
                                  {row.value.subtext}
                                </div>
                              )}
                            </td>
                            <td className="metric-col-dir">
                              <span
                                className={`metric-dir-tag dir-${row.direction}`}
                              >
                                {row.directionLabel}
                              </span>
                            </td>
                            <td className="metric-col-note muted">
                              {row.note}
                            </td>
                          </tr>
                        ))}
                      </React.Fragment>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      </details>
    </section>
  );
}

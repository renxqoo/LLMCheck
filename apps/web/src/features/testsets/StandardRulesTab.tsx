import React, { useMemo } from "react";
import {
  ALL_PROTOCOLS,
  METRIC_CATALOG,
  RubricProfileIdSchema,
  type BaselineRecord,
  type EvaluationRule,
  type MetricCatalogEntry,
  type ProtocolId,
  type RubricProfileId,
  type RuleOperator,
  type TestSetStandard,
} from "@llmcheck/spec";
import {
  formatProtocolLabel,
  formatRubricName,
  useI18n,
} from "../../shared/i18n/index.tsx";
import { RuleTargetInput } from "./CsvInput.tsx";
import {
  METRIC_CATEGORY_LABELS,
  METRIC_CATEGORY_ORDER,
  QUICK_SUMMARY_RULE_PRESETS,
  buildVerdictTierPreviews,
  formatAutoRuleLabel,
  formatMetricUnitDisplay,
  getDefaultOperatorAndTarget,
  getOperatorsForMetric,
  isValuelessOperator,
  type ProbeSuiteId,
  type ReadinessIssue,
} from "./testSetHelpers.ts";

interface StandardRulesTabProps {
  standard: TestSetStandard;
  baselines: BaselineRecord[];
  metricsCatalog?: MetricCatalogEntry[];
  dependencyWarnings?: readonly ReadinessIssue[];
  onQuickAddProbe?: (suite: ProbeSuiteId, includeRule?: string) => void;
  readOnly: boolean;
  onChange: (next: TestSetStandard) => void;
}

const VERDICT_STRATEGIES: ReadonlyArray<{
  readonly mode: TestSetStandard["verdictPolicy"]["mode"];
  readonly titleZh: string;
  readonly titleEn: string;
  readonly descZh: string;
  readonly descEn: string;
  readonly tagZh?: string;
  readonly tagEn?: string;
}> = [
  {
    mode: "all_hard_and_score",
    titleZh: "底线全过 + 综合分达标",
    titleEn: "Hard Gates + Weighted Score",
    descZh: "必须先满足全部硬性底线，再看综合加权分是否达标，最适合上线准入。",
    descEn:
      "Requires every hard rule to pass plus weighted score above threshold.",
    tagZh: "推荐",
    tagEn: "Recommended",
  },
  {
    mode: "all_hard_pass",
    titleZh: "仅看硬性底线",
    titleEn: "All Hard Rules Pass",
    descZh: "只要所有硬性底线规则全部通过即判定达标，简单直观。",
    descEn: "Passes whenever all hard-fail rules pass, ignoring score weights.",
  },
  {
    mode: "weighted_score",
    titleZh: "纯综合加权打分",
    titleEn: "Weighted Score Only",
    descZh: "不设一票否决红线，完全按各条规则权重汇总后的总分分级。",
    descEn: "Grades strictly by weighted score tiers without hard-fail gates.",
  },
  {
    mode: "pass_ratio",
    titleZh: "按规则通过比例",
    titleEn: "Rule Pass Ratio",
    descZh: "满足条件的规则数量达到设定百分比即通过，适合大批量评估。",
    descEn:
      "Passes when the fraction of satisfied rules meets the target ratio.",
  },
];

export function StandardRulesTab({
  standard,
  baselines,
  metricsCatalog,
  dependencyWarnings = [],
  onQuickAddProbe,
  readOnly,
  onChange,
}: StandardRulesTabProps) {
  const { locale, t } = useI18n();
  const catalog = useMemo(
    () =>
      (metricsCatalog ?? METRIC_CATALOG).filter(
        (m) => m.scopeLevel === "summary" || m.scopeLevel === "both",
      ),
    [metricsCatalog],
  );

  const groupedCatalog = useMemo(() => {
    const groups: Array<{
      category: MetricCatalogEntry["category"];
      label: string;
      items: MetricCatalogEntry[];
    }> = [];
    for (const cat of METRIC_CATEGORY_ORDER) {
      const items = catalog.filter((m) => m.category === cat);
      if (items.length === 0) continue;
      const [zh, en] = METRIC_CATEGORY_LABELS[cat];
      groups.push({ category: cat, label: locale === "zh" ? zh : en, items });
    }
    return groups;
  }, [catalog, locale]);

  const addRule = (template?: Omit<EvaluationRule, "id">) => {
    const existingIds = new Set(standard.rules.map((r) => r.id));
    let n = standard.rules.length + 1;
    let id = `r-${n}`;
    while (existingIds.has(id)) {
      n += 1;
      id = `r-${n}`;
    }
    const next: EvaluationRule = template
      ? { id, ...template }
      : {
          id,
          field: "ttft.p95Ms",
          op: "<=",
          target: 2000,
          caseSensitive: true,
          severity: "hard_fail",
          missingPolicy: "fail",
          weight: 20,
        };
    onChange({ ...standard, rules: [...standard.rules, next] });
  };

  const updateRule = (index: number, patch: Partial<EvaluationRule>) => {
    onChange({
      ...standard,
      rules: standard.rules.map((r, i) => {
        if (i !== index) return r;
        const merged = { ...r, ...patch };
        if (isValuelessOperator(merged.op)) {
          delete merged.target;
        }
        return merged;
      }),
    });
  };

  const handleFieldChange = (index: number, nextField: string) => {
    const curRule = standard.rules[index]!;
    const meta = catalog.find((m) => m.key === nextField);
    const validOps = getOperatorsForMetric(meta);
    const keepOp = validOps.some((o) => o.value === curRule.op);
    if (keepOp) {
      updateRule(index, { field: nextField });
      return;
    }
    const defaults = getDefaultOperatorAndTarget(meta);
    updateRule(index, {
      field: nextField,
      op: defaults.op,
      target: defaults.target,
      jsonPath: defaults.jsonPath,
    });
  };

  const removeRule = (index: number) => {
    onChange({
      ...standard,
      rules: standard.rules.filter((_, i) => i !== index),
    });
  };

  const policy = standard.verdictPolicy;
  const usesScoreThresholds =
    policy.mode === "all_hard_and_score" || policy.mode === "weighted_score";
  const usesPassRatio = policy.mode === "pass_ratio";
  const verdictTiers = buildVerdictTierPreviews(standard, locale);

  return (
    <div className="stack-md">
      {/* Live 3-Tier Verdict Outcome Preview */}
      <div className="stack-xs">
        <div className="section-label mt-0 mb-0">
          <span>
            {t("最终结论预览（自动实时同步）", "Live Verdict Outcomes")}
          </span>
          <span className="section-hint">
            {t(
              "运行结束后，系统将按以下条件给出最终结论",
              "Runs are graded into these three outcomes",
            )}
          </span>
        </div>
        <div className="ts-verdict-tiers">
          {verdictTiers.map((tier) => (
            <div key={tier.tone} className={`ts-verdict-tier ${tier.tone}`}>
              <div className="ts-verdict-tier-title">
                <span className={`status-dot ${tier.tone}`} />
                <span>{tier.label}</span>
              </div>
              <div className="ts-verdict-tier-desc">{tier.condition}</div>
            </div>
          ))}
        </div>
      </div>

      {/* Missing-Probe Smart Dependency Warnings */}
      {dependencyWarnings.length > 0 && (
        <div className="ts-readiness-list">
          {dependencyWarnings.map((w) => (
            <div key={w.id} className="ts-readiness-item warn">
              <span>{locale === "zh" ? w.messageZh : w.messageEn}</span>
              {w.quickFixProbeSuite && onQuickAddProbe && !readOnly && (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() =>
                    onQuickAddProbe(w.quickFixProbeSuite!, w.quickFixProbeRule)
                  }
                >
                  + {t("一键补充对应探针", "Add Matching Probe")}
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Verdict Strategy & Thresholds */}
      <div className="card card-compact stack-md">
        <div className="stack-xs">
          <div className="fw-semibold text-md">
            {t("判定方式", "Grading Strategy")}
          </div>
          <div className="ts-strategy-grid">
            {VERDICT_STRATEGIES.map((st) => {
              const selected = policy.mode === st.mode;
              return (
                <button
                  key={st.mode}
                  type="button"
                  disabled={readOnly}
                  className={`ts-strategy-card ${selected ? "selected" : ""}`}
                  onClick={() =>
                    onChange({
                      ...standard,
                      verdictPolicy: { ...policy, mode: st.mode },
                    })
                  }
                >
                  <div className="row-between gap-xs">
                    <strong className="text-md">
                      {locale === "zh" ? st.titleZh : st.titleEn}
                    </strong>
                    {st.tagZh && (
                      <span className="pill text-xs">
                        {locale === "zh" ? st.tagZh : st.tagEn}
                      </span>
                    )}
                  </div>
                  <div className="muted text-xs" style={{ lineHeight: 1.45 }}>
                    {locale === "zh" ? st.descZh : st.descEn}
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        {/* Active Threshold Controls */}
        <div className="field-row-3 mb-0" style={{ alignItems: "end" }}>
          {usesScoreThresholds && (
            <>
              <label className="field">
                {t("达标分数线 (0–100)", "Pass Score (0–100)")}
                <div className="ts-input-unit-wrap">
                  <input
                    type="number"
                    min={0}
                    max={100}
                    disabled={readOnly}
                    value={policy.passScore}
                    onChange={(e) =>
                      onChange({
                        ...standard,
                        verdictPolicy: {
                          ...policy,
                          passScore: Math.min(
                            100,
                            Math.max(0, Number(e.target.value) || 0),
                          ),
                        },
                      })
                    }
                  />
                  <span className="ts-input-unit-badge">{t("分", "pts")}</span>
                </div>
              </label>
              <label className="field">
                {t("警告分数线 (0–100)", "Warn Score (0–100)")}
                <div className="ts-input-unit-wrap">
                  <input
                    type="number"
                    min={0}
                    max={100}
                    disabled={readOnly}
                    value={policy.warnScore}
                    onChange={(e) =>
                      onChange({
                        ...standard,
                        verdictPolicy: {
                          ...policy,
                          warnScore: Math.min(
                            100,
                            Math.max(0, Number(e.target.value) || 0),
                          ),
                        },
                      })
                    }
                  />
                  <span className="ts-input-unit-badge">{t("分", "pts")}</span>
                </div>
              </label>
            </>
          )}

          {usesPassRatio && (
            <label className="field">
              {t("最低通过比例 (0–1)", "Min Pass Ratio (0–1)")}
              <input
                type="number"
                min={0}
                max={1}
                step={0.05}
                disabled={readOnly}
                value={policy.minPassRatio}
                onChange={(e) =>
                  onChange({
                    ...standard,
                    verdictPolicy: {
                      ...policy,
                      minPassRatio: Math.min(
                        1,
                        Math.max(0, Number(e.target.value) || 0),
                      ),
                    },
                  })
                }
              />
            </label>
          )}

          <label
            className="row gap-xs text-sm"
            style={{
              height: 38,
              padding: "0 2px",
              gridColumn:
                !usesScoreThresholds && !usesPassRatio ? "span 3" : undefined,
            }}
          >
            <input
              type="checkbox"
              disabled={readOnly}
              checked={policy.failOnRequiredCaseFailed}
              onChange={(e) =>
                onChange({
                  ...standard,
                  verdictPolicy: {
                    ...policy,
                    failOnRequiredCaseFailed: e.target.checked,
                  },
                })
              }
            />
            <span>
              {t(
                "必过探针或测试题失败时一票否决",
                "Fail immediately if any required item fails",
              )}
            </span>
          </label>
        </div>

        {/* Progressive Disclosure: Custom Labels, Golden Baseline & Reference Rubric */}
        <details open={Boolean(standard.baselineName)}>
          <summary
            className="muted text-xs"
            style={{ cursor: "pointer", userSelect: "none" }}
          >
            {t(
              `自定义结论文案与基线回归设置（${standard.baselineName ? `已关联基线 ${standard.baselineName}` : "可选基线对比"} · 参考标准：${formatRubricName(standard.baseRubric, standard.baseRubric, locale)}）`,
              `Custom Verdict Labels, Golden Baseline & Rubric (${standard.baselineName ? `Baseline: ${standard.baselineName}` : "No baseline"} · ${standard.baseRubric})`,
            )}
          </summary>

          <div className="stack-sm mt-xs">
            <div className="field-row-3 mb-0">
              <label className="field">
                {t("达标结论文案", "Pass Label")}
                <input
                  type="text"
                  disabled={readOnly}
                  value={policy.labels.pass}
                  onChange={(e) =>
                    onChange({
                      ...standard,
                      verdictPolicy: {
                        ...policy,
                        labels: { ...policy.labels, pass: e.target.value },
                      },
                    })
                  }
                />
              </label>
              <label className="field">
                {t("告警结论文案", "Warn Label")}
                <input
                  type="text"
                  disabled={readOnly}
                  value={policy.labels.warn}
                  onChange={(e) =>
                    onChange({
                      ...standard,
                      verdictPolicy: {
                        ...policy,
                        labels: { ...policy.labels, warn: e.target.value },
                      },
                    })
                  }
                />
              </label>
              <label className="field">
                {t("不达标结论文案", "Fail Label")}
                <input
                  type="text"
                  disabled={readOnly}
                  value={policy.labels.fail}
                  onChange={(e) =>
                    onChange({
                      ...standard,
                      verdictPolicy: {
                        ...policy,
                        labels: { ...policy.labels, fail: e.target.value },
                      },
                    })
                  }
                />
              </label>
            </div>

            <div className="field-row mb-0">
              <label className="field">
                {t(
                  "关联黄金基线（用于相对历史表现做回归告警）",
                  "Compare Golden Baseline (optional)",
                )}
                <select
                  disabled={readOnly}
                  value={standard.baselineName ?? ""}
                  onChange={(e) =>
                    onChange({
                      ...standard,
                      baselineName: e.target.value || undefined,
                    })
                  }
                >
                  <option value="">
                    {t("不关联基线（仅按绝对阈值判分）", "No baseline")}
                  </option>
                  {baselines.map((b) => (
                    <option key={b.name} value={b.name}>
                      {b.name} ({b.targetName} · {b.overallScore})
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                {t("内置维度参考标准 (Base Rubric)", "Reference Base Rubric")}
                <select
                  disabled={readOnly}
                  value={standard.baseRubric}
                  onChange={(e) =>
                    onChange({
                      ...standard,
                      baseRubric: e.target.value as RubricProfileId,
                    })
                  }
                >
                  {RubricProfileIdSchema.options.map((r) => (
                    <option key={r} value={r}>
                      {formatRubricName(r, r, locale)} ({r})
                    </option>
                  ))}
                </select>
              </label>
            </div>
          </div>
        </details>
      </div>

      {/* Summary Metric Rules */}
      <div className="stack-sm">
        <div className="row-between row-wrap gap-sm">
          <div>
            <strong className="text-md">
              {t(
                `汇总指标门槛规则（${standard.rules.length} 条）`,
                `Summary Metric Rules (${standard.rules.length})`,
              )}
            </strong>
            <div className="muted text-xs">
              {t(
                "对整个测试运行的延迟、缓存、通过率、真伪或 AI 均分设定验收底线。",
                "Set run-level gates on latency, cache hit rate, pass ratio, authenticity, or AI scores.",
              )}
            </div>
          </div>
          {!readOnly && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => addRule()}
            >
              + {t("自定义规则", "Add Rule")}
            </button>
          )}
        </div>

        {/* Quick-Add Presets */}
        {!readOnly && (
          <div className="inset-tile stack-xs">
            <div className="muted text-xs fw-medium">
              {t("一键添加常用验收规则：", "Quick-add common gates:")}
            </div>
            <div className="chip-group m-0">
              {QUICK_SUMMARY_RULE_PRESETS.map((preset) => (
                <button
                  key={preset.label}
                  type="button"
                  className="chip"
                  onClick={() => addRule(preset.rule)}
                >
                  + {locale === "zh" ? preset.labelZh : preset.label}
                </button>
              ))}
            </div>
          </div>
        )}

        {standard.rules.length === 0 ? (
          <div className="inset-tile muted text-sm">
            {t(
              "当前未添加汇总指标规则。运行后系统将直接按用例通过率与必过项给出结论（适合纯提示词或参数并排对比场景）。",
              "No summary rules configured. Verdict uses weighted case pass rate (ideal for compare-only runs).",
            )}
          </div>
        ) : (
          <div className="stack-sm">
            {standard.rules.map((rule, idx) => {
              const fieldMeta = catalog.find((m) => m.key === rule.field);
              const validOps = getOperatorsForMetric(fieldMeta, rule.op);
              const noTarget = isValuelessOperator(rule.op);
              const autoPlaceholder = formatAutoRuleLabel(
                rule,
                catalog,
                locale,
              );
              const unitLabel = fieldMeta
                ? formatMetricUnitDisplay(fieldMeta.unit, locale)
                : "";
              const proSummaryParts: string[] = [];
              if (usesScoreThresholds) {
                proSummaryParts.push(
                  t(`权重 ${rule.weight}`, `Weight ${rule.weight}`),
                );
              }
              proSummaryParts.push(
                rule.missingPolicy === "fail"
                  ? t("缺指标判失败", "Missing → Fail")
                  : rule.missingPolicy === "warn"
                    ? t("缺指标判告警", "Missing → Warn")
                    : t("缺指标跳过", "Missing → Skip"),
              );
              if (rule.scope?.protocol) {
                proSummaryParts.push(
                  formatProtocolLabel(rule.scope.protocol, locale),
                );
              }
              if (rule.baselineCompare) {
                proSummaryParts.push(
                  t(
                    `最大回归 ${Math.round(rule.baselineCompare.maxRegression * 100)}%`,
                    `Max regress ${Math.round(rule.baselineCompare.maxRegression * 100)}%`,
                  ),
                );
              }
              const hasProCustom = Boolean(
                rule.scope?.protocol || rule.baselineCompare,
              );

              return (
                <div
                  key={`${rule.id}-${idx}`}
                  className="card card-compact stack-xs"
                >
                  {/* Primary Clean 1-Row Rule Builder */}
                  <div
                    className={`ts-rule-primary${noTarget ? " no-target" : ""}`}
                  >
                    <select
                      aria-label={t("观测指标", "Metric field")}
                      disabled={readOnly}
                      value={rule.field}
                      onChange={(e) => handleFieldChange(idx, e.target.value)}
                    >
                      {groupedCatalog.map((grp) => (
                        <optgroup key={grp.category} label={grp.label}>
                          {grp.items.map((m) => (
                            <option key={m.key} value={m.key}>
                              {locale === "zh" ? m.labelZh : m.label}
                            </option>
                          ))}
                        </optgroup>
                      ))}
                    </select>

                    <select
                      aria-label={t("条件运算符", "Operator")}
                      disabled={readOnly}
                      value={rule.op}
                      onChange={(e) =>
                        updateRule(idx, {
                          op: e.target.value as RuleOperator,
                        })
                      }
                    >
                      {validOps.map((op) => (
                        <option key={op.value} value={op.value}>
                          {locale === "zh" ? op.labelZh : op.label}
                        </option>
                      ))}
                    </select>

                    {!noTarget && (
                      <div className="ts-input-unit-wrap">
                        <RuleTargetInput
                          className="mono"
                          ariaLabel={t("目标阈值", "Target threshold")}
                          disabled={readOnly}
                          placeholder={
                            rule.op === "between" ? "10, 100" : undefined
                          }
                          syncKey={`${rule.id}:${idx}`}
                          op={rule.op}
                          value={rule.target}
                          onCommit={(target) => updateRule(idx, { target })}
                        />
                        {unitLabel && (
                          <span className="ts-input-unit-badge">
                            {unitLabel}
                          </span>
                        )}
                      </div>
                    )}

                    <select
                      aria-label={t("规则级别", "Rule severity")}
                      disabled={readOnly}
                      value={rule.severity}
                      onChange={(e) =>
                        updateRule(idx, {
                          severity: e.target
                            .value as EvaluationRule["severity"],
                        })
                      }
                    >
                      <option value="hard_fail">
                        {t("硬性底线", "Hard Fail")}
                      </option>
                      <option value="warn">{t("提醒告警", "Warn")}</option>
                      <option value="info">{t("仅作记录", "Info")}</option>
                    </select>

                    {!readOnly && (
                      <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        aria-label={t("移除此规则", "Remove rule")}
                        onClick={() => removeRule(idx)}
                      >
                        ×
                      </button>
                    )}
                  </div>

                  {/* Plain Metric Description + Compact Collapsible Pro Settings */}
                  <div className="row-between row-wrap gap-xs text-xs muted">
                    <span>
                      {fieldMeta
                        ? locale === "zh"
                          ? fieldMeta.descriptionZh
                          : fieldMeta.description
                        : rule.field}
                      {fieldMeta && (
                        <span
                          className="mono"
                          style={{ marginLeft: 6, opacity: 0.7 }}
                        >
                          {fieldMeta.key}
                        </span>
                      )}
                    </span>
                    <span className="nowrap">
                      {proSummaryParts.join(" · ")}
                    </span>
                  </div>

                  <details open={hasProCustom}>
                    <summary
                      className="muted text-xs"
                      style={{ cursor: "pointer", userSelect: "none" }}
                    >
                      {t(
                        "高级选项（自定义名称、缺失策略、权重与限定协议）",
                        "Advanced (Label, missing policy, weight, protocol scope)",
                      )}
                    </summary>
                    <div className="field-row-3 mt-xs mb-0">
                      <label className="field">
                        {t(
                          "自定义显示名（留空自动生成）",
                          "Custom Label (optional)",
                        )}
                        <input
                          type="text"
                          disabled={readOnly}
                          value={rule.label ?? ""}
                          placeholder={autoPlaceholder}
                          onChange={(e) =>
                            updateRule(idx, {
                              label: e.target.value || undefined,
                            })
                          }
                        />
                      </label>

                      <label className="field">
                        {t("未采集到该指标时", "If Metric Missing")}
                        <select
                          disabled={readOnly}
                          value={rule.missingPolicy}
                          onChange={(e) =>
                            updateRule(idx, {
                              missingPolicy: e.target
                                .value as EvaluationRule["missingPolicy"],
                            })
                          }
                        >
                          <option value="fail">
                            {t("判为失败 (fail)", "Fail")}
                          </option>
                          <option value="warn">
                            {t("判为告警 (warn)", "Warn")}
                          </option>
                          <option value="skip">
                            {t("跳过不判 (skip)", "Skip")}
                          </option>
                        </select>
                      </label>

                      <label className="field">
                        {t("限定生效协议", "Scope Protocol")}
                        <select
                          disabled={readOnly}
                          value={rule.scope?.protocol ?? ""}
                          onChange={(e) => {
                            const p = (e.target.value || undefined) as
                              ProtocolId | undefined;
                            const restScope = { ...(rule.scope ?? {}) };
                            if (p) {
                              restScope.protocol = p;
                            } else {
                              delete restScope.protocol;
                            }
                            const hasAny = Object.values(restScope).some(
                              (v) => v !== undefined,
                            );
                            updateRule(idx, {
                              scope: hasAny ? restScope : undefined,
                            });
                          }}
                        >
                          <option value="">{t("全部协议", "All")}</option>
                          {ALL_PROTOCOLS.map((p) => (
                            <option key={p} value={p}>
                              {formatProtocolLabel(p, locale)}
                            </option>
                          ))}
                        </select>
                      </label>
                    </div>

                    {(usesScoreThresholds || standard.baselineName) && (
                      <div className="field-row mt-xs mb-0">
                        {usesScoreThresholds && (
                          <label className="field">
                            {t("规则权重 (0–1000)", "Rule Weight")}
                            <input
                              type="number"
                              min={0}
                              max={1000}
                              disabled={readOnly}
                              value={rule.weight}
                              onChange={(e) =>
                                updateRule(idx, {
                                  weight: Math.max(
                                    0,
                                    Number(e.target.value) || 0,
                                  ),
                                })
                              }
                            />
                          </label>
                        )}
                        {standard.baselineName && (
                          <label className="field">
                            {t(
                              "相对基线最大允许退步比例（如 0.2 = 20%）",
                              "Max Baseline Regression Ratio (0.2 = 20%)",
                            )}
                            <input
                              type="number"
                              min={0}
                              step={0.05}
                              disabled={readOnly}
                              placeholder="0.2"
                              value={rule.baselineCompare?.maxRegression ?? ""}
                              onChange={(e) => {
                                const raw = e.target.value.trim();
                                if (!raw) {
                                  updateRule(idx, {
                                    baselineCompare: undefined,
                                  });
                                } else {
                                  const num = Number(raw);
                                  if (Number.isFinite(num) && num >= 0) {
                                    updateRule(idx, {
                                      baselineCompare: {
                                        mode:
                                          rule.baselineCompare?.mode ?? "ratio",
                                        maxRegression: num,
                                      },
                                    });
                                  }
                                }
                              }}
                            />
                          </label>
                        )}
                      </div>
                    )}
                  </details>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

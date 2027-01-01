import React, { useEffect, useMemo, useState } from "react";
import {
  METRIC_CATALOG,
  type CaseSpecCatalogEntry,
  type MetricCatalogEntry,
  type StandardRubric,
  type SuiteId,
} from "@llmcheck/spec";
import { api } from "../../api/index.ts";
import {
  formatDurationCompact,
  formatRubricDescription,
  formatRubricName,
  formatSuite,
  useI18n,
} from "../../shared/i18n/index.tsx";
import {
  AlertBanner,
  Icons,
  LoadingState,
  StatusPill,
} from "../../shared/ui/index.ts";
import {
  ALL_ERROR_CATEGORIES,
  ATTRIBUTION_OWNER_META,
  FAILURE_STAGE_PIPELINE,
  getOwnerMeta,
} from "../../shared/utils/errorDiagnostics.ts";
import { toErrorMessage } from "../../shared/utils/errors.ts";
import {
  formatMetricCategoryLabel,
  formatMetricDirection,
} from "../runs/evaluationMetricsHelper.ts";
import {
  formatMetricUnitDisplay,
  formatProbeRuleChipLabel,
  METRIC_CATEGORY_ORDER,
} from "../testsets/testSetHelpers.ts";

type CatalogTab = "rules" | "metrics" | "errors";

export function StandardsView() {
  const { locale, t } = useI18n();
  const [activeTab, setActiveTab] = useState<CatalogTab>("rules");
  const [catalog, setCatalog] = useState<CaseSpecCatalogEntry[]>([]);
  const [rubrics, setRubrics] = useState<StandardRubric[]>([]);
  const [loading, setLoading] = useState(true);
  const [suiteFilter, setSuiteFilter] = useState<SuiteId | "all">("all");
  const [query, setQuery] = useState("");
  const [metricCategory, setMetricCategory] = useState<
    MetricCatalogEntry["category"] | "all"
  >("all");
  const [metricQuery, setMetricQuery] = useState("");
  const [errorOwnerFilter, setErrorOwnerFilter] = useState<string>("all");
  const [errorQuery, setErrorQuery] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const ac = new AbortController();
    void api
      .catalog(ac.signal)
      .then((res) => {
        if (!ac.signal.aborted) {
          setCatalog(res.catalog);
          setRubrics(res.rubrics);
        }
      })
      .catch((err) => {
        if (
          !ac.signal.aborted &&
          !(err instanceof Error && err.name === "AbortError")
        ) {
          setError(toErrorMessage(err));
        }
      })
      .finally(() => {
        if (!ac.signal.aborted) {
          setLoading(false);
        }
      });
    return () => ac.abort();
  }, []);

  const suites = useMemo(
    () => Array.from(new Set(catalog.map((c) => c.suiteId))),
    [catalog],
  );

  const suiteCounts = useMemo(() => {
    const counts = new Map<SuiteId, number>();
    for (const c of catalog) {
      counts.set(c.suiteId, (counts.get(c.suiteId) ?? 0) + 1);
    }
    return counts;
  }, [catalog]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return catalog.filter((entry) => {
      if (suiteFilter !== "all" && entry.suiteId !== suiteFilter) return false;
      if (!q) return true;
      const suiteZh = formatSuite(entry.suiteId, "zh").toLowerCase();
      const suiteEn = formatSuite(entry.suiteId, "en").toLowerCase();
      const titleZh = formatProbeRuleChipLabel(
        entry.ruleId,
        entry.title,
        "zh",
      ).toLowerCase();
      return (
        entry.ruleId.toLowerCase().includes(q) ||
        entry.title.toLowerCase().includes(q) ||
        titleZh.includes(q) ||
        entry.objective.toLowerCase().includes(q) ||
        entry.suiteId.toLowerCase().includes(q) ||
        suiteZh.includes(q) ||
        suiteEn.includes(q) ||
        entry.casePattern.toLowerCase().includes(q) ||
        entry.passCriteria.toLowerCase().includes(q) ||
        entry.probeSummary.toLowerCase().includes(q) ||
        entry.productionImpact.toLowerCase().includes(q) ||
        entry.remediationGuide.toLowerCase().includes(q)
      );
    });
  }, [catalog, suiteFilter, query]);

  const metricCategoryCounts = useMemo(() => {
    const counts = new Map<MetricCatalogEntry["category"], number>();
    for (const m of METRIC_CATALOG) {
      counts.set(m.category, (counts.get(m.category) ?? 0) + 1);
    }
    return counts;
  }, []);

  const visibleMetrics = useMemo(() => {
    const q = metricQuery.trim().toLowerCase();
    return METRIC_CATALOG.filter((m) => {
      if (metricCategory !== "all" && m.category !== metricCategory) {
        return false;
      }
      if (!q) return true;
      return (
        m.key.toLowerCase().includes(q) ||
        m.label.toLowerCase().includes(q) ||
        m.labelZh.toLowerCase().includes(q) ||
        m.description.toLowerCase().includes(q) ||
        m.descriptionZh.toLowerCase().includes(q) ||
        m.unit.toLowerCase().includes(q)
      );
    });
  }, [metricCategory, metricQuery]);

  const visibleErrorCategories = useMemo(() => {
    const q = errorQuery.trim().toLowerCase();
    return ALL_ERROR_CATEGORIES.filter((cat) => {
      if (errorOwnerFilter !== "all" && cat.defaultOwner !== errorOwnerFilter) {
        return false;
      }
      if (!q) return true;
      return (
        cat.id.toLowerCase().includes(q) ||
        cat.zhTitle.toLowerCase().includes(q) ||
        cat.enTitle.toLowerCase().includes(q) ||
        cat.zhSummary.toLowerCase().includes(q) ||
        cat.enSummary.toLowerCase().includes(q) ||
        cat.zhFix.toLowerCase().includes(q) ||
        cat.enFix.toLowerCase().includes(q)
      );
    });
  }, [errorOwnerFilter, errorQuery]);

  return (
    <div className="bento-stack">
      <div className="page-header">
        <div>
          <h1 className="page-title">
            {t("规范与指标目录", "Standards & Catalog")}
          </h1>
          <p className="page-subtitle">
            {t(
              "公开透明的版本化评分标准、全部 LC-* 测试规则公式，以及可用于自定义测试集的观测指标字典。",
              "Versioned rubrics, every LC-* rule formula, and the full observable metric catalog for custom TestSets.",
            )}
          </p>
        </div>
        <div
          className="segmented"
          role="tablist"
          aria-label={t("目录切换", "Catalog view")}
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "rules"}
            className={`segmented-btn ${activeTab === "rules" ? "active" : ""}`}
            onClick={() => setActiveTab("rules")}
          >
            {t(
              `评分标准与规则 (${catalog.length})`,
              `Rubrics & Rules (${catalog.length})`,
            )}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "metrics"}
            className={`segmented-btn ${activeTab === "metrics" ? "active" : ""}`}
            onClick={() => setActiveTab("metrics")}
          >
            {t(
              `观测指标字典 (${METRIC_CATALOG.length})`,
              `Metric Catalog (${METRIC_CATALOG.length})`,
            )}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "errors"}
            className={`segmented-btn ${activeTab === "errors" ? "active" : ""}`}
            onClick={() => setActiveTab("errors")}
          >
            {t(
              `错误与排障字典 (${ALL_ERROR_CATEGORIES.length})`,
              `Error Taxonomy (${ALL_ERROR_CATEGORIES.length})`,
            )}
          </button>
        </div>
      </div>

      {error && (
        <AlertBanner variant="err" onDismiss={() => setError(null)}>
          {error}
        </AlertBanner>
      )}

      {activeTab === "errors" ? (
        <div className="bento-stack">
          <section className="card">
            <div className="card-head card-head-compact">
              <div>
                <h2 className="card-title">
                  {t(
                    "9 阶段请求故障定位模型与 7 类归属方",
                    "9-Stage Failure Locator & 7 Attribution Owners",
                  )}
                </h2>
                <p className="card-desc">
                  {t(
                    "每次报错都会自动标注断点位置、标准错误分类、上游原始信息与责任归属，帮助普通用户快速区分「自己配置问题」与「渠道商网关缺陷」。",
                    "Every error is classified by failure stage, canonical category, parsed upstream message, and attribution owner.",
                  )}
                </p>
              </div>
            </div>

            <div className="std-stage-grid mt-sm">
              {FAILURE_STAGE_PIPELINE.map((st) => (
                <div key={st.id} className="inset-tile">
                  <div className="row-between gap-xs">
                    <span className="fw-semibold text-sm">
                      {st.order}. {locale === "zh" ? st.zhLabel : st.enLabel}
                    </span>
                    <span className="mono text-xs muted">{st.id}</span>
                  </div>
                  <div className="muted text-xs mt-2xs">
                    {locale === "zh" ? st.zhDesc : st.enDesc}
                  </div>
                </div>
              ))}
            </div>
          </section>

          <section className="card">
            <div className="card-head card-head-compact">
              <div>
                <h2 className="card-title">
                  {t(
                    `22 类标准错误分类与修复建议（${visibleErrorCategories.length} / ${ALL_ERROR_CATEGORIES.length}）`,
                    `Canonical Error Categories & Remediation (${visibleErrorCategories.length} / ${ALL_ERROR_CATEGORIES.length})`,
                  )}
                </h2>
                <p className="card-desc">
                  {t(
                    "按责任归属方或关键词筛选，查看每类报错的含义与标准排障动作。",
                    "Filter by attribution owner or keyword to inspect error definitions and recommended fixes.",
                  )}
                </p>
              </div>
              <div className="input-search-wrap search-wide">
                <input
                  type="search"
                  placeholder={t(
                    "搜索错误码、现象或修复建议…",
                    "Search error code, symptom, or fix…",
                  )}
                  value={errorQuery}
                  onChange={(e) => setErrorQuery(e.target.value)}
                />
                <span className="input-search-icon">
                  <Icons.Search size={14} />
                </span>
              </div>
            </div>

            <div className="chip-group mt-0 mb-md">
              <button
                type="button"
                className={`chip ${errorOwnerFilter === "all" ? "selected" : ""}`}
                onClick={() => setErrorOwnerFilter("all")}
              >
                <span>{t("全部归属", "All Owners")}</span>
                <span className="chip-count">
                  {ALL_ERROR_CATEGORIES.length}
                </span>
              </button>
              {Object.values(ATTRIBUTION_OWNER_META).map((owner) => {
                const count = ALL_ERROR_CATEGORIES.filter(
                  (c) => c.defaultOwner === owner.id,
                ).length;
                if (count === 0) return null;
                return (
                  <button
                    key={owner.id}
                    type="button"
                    className={`chip ${errorOwnerFilter === owner.id ? "selected" : ""}`}
                    onClick={() => setErrorOwnerFilter(owner.id)}
                  >
                    <span>
                      {locale === "zh" ? owner.zhLabel : owner.enLabel}
                    </span>
                    <span className="chip-count">{count}</span>
                  </button>
                );
              })}
            </div>

            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th className="nowrap">
                      {t("错误类型 / 代码", "Error / Code")}
                    </th>
                    <th className="nowrap">
                      {t("严重度 / 默认归属", "Severity / Owner")}
                    </th>
                    <th>{t("现象说明", "Symptom")}</th>
                    <th>{t("推荐修复建议", "Recommended Remediation")}</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleErrorCategories.map((cat) => {
                    const owner = getOwnerMeta(cat.defaultOwner);
                    return (
                      <tr key={cat.id}>
                        <td>
                          <div className="fw-semibold text-sm">
                            {locale === "zh" ? cat.zhTitle : cat.enTitle}
                          </div>
                          <div className="mono text-xs muted mt-2xs">
                            {cat.id}
                          </div>
                        </td>
                        <td className="nowrap">
                          <div className="stack-xs">
                            <StatusPill
                              label={
                                cat.severity === "critical"
                                  ? t("严重故障", "Critical")
                                  : cat.severity === "warning"
                                    ? t("警告", "Warning")
                                    : t("错误", "Error")
                              }
                              tone={cat.severity === "warning" ? "warn" : "err"}
                            />
                            <span className="text-xs muted">
                              {locale === "zh" ? owner.zhLabel : owner.enLabel}
                            </span>
                          </div>
                        </td>
                        <td className="text-sm">
                          {locale === "zh" ? cat.zhSummary : cat.enSummary}
                        </td>
                        <td className="text-sm muted">
                          {locale === "zh" ? cat.zhFix : cat.enFix}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      ) : activeTab === "metrics" ? (
        <section className="card">
          <div className="card-head card-head-compact">
            <div>
              <h2 className="card-title">
                {t(
                  `观测指标目录（${visibleMetrics.length} / ${METRIC_CATALOG.length} 项）`,
                  `Observable Metric Catalog (${visibleMetrics.length} / ${METRIC_CATALOG.length})`,
                )}
              </h2>
              <p className="card-desc">
                {t(
                  "全部可用于「自定义测试集」达标规则与报告快照的标准指标字段、单位、优化方向及计算口径。",
                  "Standard metric fields, units, target directions, and definitions available in TestSet rules and audit reports.",
                )}
              </p>
            </div>
            <div className="input-search-wrap search-wide">
              <input
                type="search"
                placeholder={t(
                  "搜索指标字段、名称、单位或说明…",
                  "Search metric key, label, unit, or notes…",
                )}
                value={metricQuery}
                onChange={(e) => setMetricQuery(e.target.value)}
              />
              <span className="input-search-icon">
                <Icons.Search size={14} />
              </span>
            </div>
          </div>

          <div className="chip-group mt-0 mb-md">
            <button
              type="button"
              className={`chip ${metricCategory === "all" ? "selected" : ""}`}
              onClick={() => setMetricCategory("all")}
            >
              <span>{t("全部", "All")}</span>
              <span className="chip-count">{METRIC_CATALOG.length}</span>
            </button>
            {METRIC_CATEGORY_ORDER.filter(
              (cat) => (metricCategoryCounts.get(cat) ?? 0) > 0,
            ).map((cat) => (
              <button
                key={cat}
                type="button"
                className={`chip ${metricCategory === cat ? "selected" : ""}`}
                onClick={() => setMetricCategory(cat)}
              >
                <span>{formatMetricCategoryLabel(cat, locale)}</span>
                <span className="chip-count">
                  {metricCategoryCounts.get(cat) ?? 0}
                </span>
              </button>
            ))}
          </div>

          <div className="table-wrap metrics-snapshot-wrap">
            <table className="table metrics-snapshot-table">
              <thead>
                <tr>
                  <th className="metric-col-name">
                    {t("指标名称 / 字段", "Metric / Key")}
                  </th>
                  <th className="nowrap">{t("层级", "Scope")}</th>
                  <th className="nowrap">{t("单位", "Unit")}</th>
                  <th className="metric-col-dir">
                    {t("参考方向", "Direction")}
                  </th>
                  <th className="metric-col-note">
                    {t("备注说明", "Description")}
                  </th>
                </tr>
              </thead>
              <tbody>
                {visibleMetrics.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="table-empty-cell">
                      {t(
                        "未找到匹配的指标字段。",
                        "No metrics match your search.",
                      )}
                    </td>
                  </tr>
                ) : (
                  visibleMetrics.map((m) => (
                    <tr key={m.key}>
                      <td className="metric-col-name">
                        <div className="metric-name-label">
                          {locale === "zh" ? m.labelZh : m.label}
                        </div>
                        <div className="metric-name-key mono">{m.key}</div>
                      </td>
                      <td className="nowrap">
                        <span className="pill">
                          {m.scopeLevel === "summary"
                            ? t("汇总指标", "Summary")
                            : m.scopeLevel === "case"
                              ? t("单题指标", "Case")
                              : t("通用", "Both")}
                        </span>
                      </td>
                      <td className="mono muted nowrap">
                        {formatMetricUnitDisplay(m.unit, locale) || m.unit}
                      </td>
                      <td className="metric-col-dir">
                        <span className={`metric-dir-tag dir-${m.direction}`}>
                          {formatMetricDirection(m.direction, locale)}
                        </span>
                      </td>
                      <td className="metric-col-note muted">
                        {locale === "zh" ? m.descriptionZh : m.description}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>
      ) : loading ? (
        <section className="card">
          <LoadingState
            message={t(
              "正在加载评分规范与指标目录…",
              "Loading rubrics & specification catalog…",
            )}
          />
        </section>
      ) : (
        <>
          <div className="bento-3">
            {rubrics.map((r) => (
              <section key={r.id} className="card">
                <div className="card-head card-head-compact">
                  <div>
                    <h2 className="card-title">
                      {formatRubricName(r.id, r.name, locale)}
                    </h2>
                    <p className="card-desc mono">{r.id}</p>
                  </div>
                  <StatusPill label={`v${r.version}`} tone="ok" mono />
                </div>
                <p className="muted mt-0 mb-md">
                  {formatRubricDescription(r.id, r.description, locale)}
                </p>
                <div className="kv-list">
                  <div className="kv-row">
                    <span className="kv-key">
                      {t("P95 首字延迟 (TTFT)", "P95 TTFT")}
                    </span>
                    <span className="kv-val mono">
                      &le; {formatDurationCompact(r.thresholds.maxP95TtftMs)}
                    </span>
                  </div>
                  <div className="kv-row">
                    <span className="kv-key">
                      {t("最大流式卡顿 (ITL)", "Max Stall ITL")}
                    </span>
                    <span className="kv-val mono">
                      &le; {formatDurationCompact(r.thresholds.maxStallMs)}
                    </span>
                  </div>
                  <div className="kv-row">
                    <span className="kv-key">
                      {t("SLA 可用率要求", "SLA Availability")}
                    </span>
                    <span className="kv-val mono">
                      &ge; {Math.round(r.thresholds.minSlaAvailability * 100)}%
                    </span>
                  </div>
                  <div className="kv-row">
                    <span className="kv-key">
                      {t("计费偏差 (输入 / 输出)", "Usage Drift (in / out)")}
                    </span>
                    <span className="kv-val mono">
                      &le;{" "}
                      {Math.round(r.thresholds.maxUsageInputDriftRatio * 100)}%
                      /{" "}
                      {Math.round(r.thresholds.maxUsageOutputDriftRatio * 100)}%
                    </span>
                  </div>
                  <div className="kv-row">
                    <span className="kv-key">
                      {t("隐藏系统提示词上限", "Hidden System Prompt")}
                    </span>
                    <span className="kv-val mono">
                      &le; {r.thresholds.maxHiddenSystemTokens} tok
                    </span>
                  </div>
                  <div className="kv-row">
                    <span className="kv-key">
                      {t("缓存命中加速比", "Cache Speedup")}
                    </span>
                    <span className="kv-val mono">
                      &ge; {r.thresholds.minCacheSpeedupRatio}x
                    </span>
                  </div>
                  <div className="kv-row">
                    <span className="kv-key">
                      {t("JSD 阈值 / 上下文线性度 R²", "JSD / Context R²")}
                    </span>
                    <span className="kv-val mono">
                      &le; {r.thresholds.maxJsdSameModel} / &ge;{" "}
                      {r.thresholds.minContextLinearityR2}
                    </span>
                  </div>
                  <div className="kv-row">
                    <span className="kv-key">
                      {t("语音识别字错率 (CER)", "Audio STT CER")}
                    </span>
                    <span className="kv-val mono">
                      &le; {r.thresholds.maxAudioCer}
                    </span>
                  </div>
                </div>
              </section>
            ))}
          </div>

          <section className="card">
            <div className="card-head card-head-compact">
              <div>
                <h2 className="card-title">
                  {t(
                    `公开测试规范目录（${visible.length} / ${catalog.length} 条规则）`,
                    `Public Test Specification Catalog (${visible.length} / ${catalog.length} rules)`,
                  )}
                </h2>
                <p className="card-desc">
                  {t(
                    "按测试套件或关键词筛选，查看每条规则的精确判定公式与排障修复建议。",
                    "Filter by suite or keyword to inspect exact pass formulas and remediation guides.",
                  )}
                </p>
              </div>
              <div className="input-search-wrap search-wide">
                <input
                  type="search"
                  placeholder={t(
                    "搜索规则 ID、套件、判定标准或修复建议…",
                    "Search rule ID, suite, criteria, or fix…",
                  )}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
                <span className="input-search-icon">
                  <Icons.Search size={14} />
                </span>
              </div>
            </div>
            <div className="chip-group mt-0 mb-md">
              <button
                type="button"
                className={`chip ${suiteFilter === "all" ? "selected" : ""}`}
                onClick={() => setSuiteFilter("all")}
              >
                <span>{t("全部", "All")}</span>
                <span className="chip-count">{catalog.length}</span>
              </button>
              {suites.map((s) => (
                <button
                  key={s}
                  type="button"
                  className={`chip ${suiteFilter === s ? "selected" : ""}`}
                  onClick={() => setSuiteFilter(s)}
                >
                  <span>{formatSuite(s, locale)}</span>
                  <span className="chip-count">{suiteCounts.get(s) ?? 0}</span>
                </button>
              ))}
            </div>

            <div className="table-wrap standards-table-wrap">
              <table className="table standards-table">
                <thead>
                  <tr>
                    <th className="std-col-id">{t("规则 ID", "Rule ID")}</th>
                    <th className="std-col-suite">
                      {t("套件 / 匹配模式", "Suite / Pattern")}
                    </th>
                    <th className="std-col-obj">
                      {t("测试目标与探针", "Objective & Probe")}
                    </th>
                    <th className="std-col-criteria">
                      {t("通过判定标准", "Pass Criteria")}
                    </th>
                    <th className="std-col-fix">
                      {t("生产影响与修复建议", "Impact & Remediation")}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {visible.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="table-empty-cell">
                        {t(
                          "没有符合筛选条件的测试规则。",
                          "No specification rules match your filter.",
                        )}
                      </td>
                    </tr>
                  ) : (
                    visible.map((entry) => {
                      const localizedTitle =
                        locale === "zh"
                          ? formatProbeRuleChipLabel(
                              entry.ruleId,
                              entry.title,
                              "zh",
                            )
                          : entry.title;
                      const showEnglishTitle =
                        locale === "zh" && localizedTitle !== entry.title;
                      return (
                        <tr key={entry.ruleId}>
                          <td className="mono fw-semibold std-col-id">
                            {entry.ruleId}
                          </td>
                          <td className="std-col-suite">
                            <div className="fw-medium">
                              {formatSuite(entry.suiteId, locale)}
                            </div>
                            <div className="muted mono text-xs break-anywhere mt-2xs">
                              {entry.casePattern}
                            </div>
                          </td>
                          <td className="std-col-obj">
                            <div className="fw-semibold">{localizedTitle}</div>
                            {showEnglishTitle && (
                              <div className="muted text-xs mt-2xs">
                                {entry.title}
                              </div>
                            )}
                            <div className="muted mt-2xs">
                              {entry.objective}
                            </div>
                            <div className="muted text-xs mt-xxs">
                              <strong>{t("探针：", "Probe: ")}</strong>
                              {entry.probeSummary}
                            </div>
                          </td>
                          <td className="std-col-criteria">
                            <code className="text-xs break-anywhere">
                              {entry.passCriteria}
                            </code>
                          </td>
                          <td className="text-sm std-col-fix">
                            <div>{entry.productionImpact}</div>
                            <div className="muted mt-xxs">
                              <strong>{t("修复：", "Fix: ")}</strong>
                              {entry.remediationGuide}
                            </div>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}
    </div>
  );
}

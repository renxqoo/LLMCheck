import React, { useEffect, useMemo, useState } from "react";
import type {
  CaseSpecCatalogEntry,
  StandardRubric,
  SuiteId,
} from "@llmcheck/spec";
import { api } from "../../api/index.ts";
import {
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
import { toErrorMessage } from "../../shared/utils/errors.ts";

export function StandardsView() {
  const { locale, t } = useI18n();
  const [catalog, setCatalog] = useState<CaseSpecCatalogEntry[]>([]);
  const [rubrics, setRubrics] = useState<StandardRubric[]>([]);
  const [loading, setLoading] = useState(true);
  const [suiteFilter, setSuiteFilter] = useState<SuiteId | "all">("all");
  const [query, setQuery] = useState("");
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

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return catalog.filter((entry) => {
      if (suiteFilter !== "all" && entry.suiteId !== suiteFilter) return false;
      if (!q) return true;
      return (
        entry.ruleId.toLowerCase().includes(q) ||
        entry.title.toLowerCase().includes(q) ||
        entry.objective.toLowerCase().includes(q) ||
        entry.suiteId.toLowerCase().includes(q)
      );
    });
  }, [catalog, suiteFilter, query]);

  return (
    <div className="bento-stack">
      <div className="page-header">
        <div>
          <h1 className="page-title">
            {t("规范与指标目录", "Standards & Catalog")}
          </h1>
          <p className="page-subtitle">
            {t(
              "公开透明的版本化评分标准，以及全部 LC-* 测试规则定义与通过公式（无黑盒打分）。",
              "Versioned, transparent rubrics and every LC-* rule specification exported alongside audit reports.",
            )}
          </p>
        </div>
        <div className="input-search-wrap search-wide">
          <input
            type="search"
            placeholder={t(
              "搜索规则 ID、套件或判定标准…",
              "Search rule ID, suite, or criteria…",
            )}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <span className="input-search-icon">
            <Icons.Search size={14} />
          </span>
        </div>
      </div>

      {error && (
        <AlertBanner variant="err" onDismiss={() => setError(null)}>
          {error}
        </AlertBanner>
      )}

      {loading ? (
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
                      &le; {r.thresholds.maxP95TtftMs}ms
                    </span>
                  </div>
                  <div className="kv-row">
                    <span className="kv-key">
                      {t("最大流式卡顿 (ITL)", "Max Stall ITL")}
                    </span>
                    <span className="kv-val mono">
                      &le; {r.thresholds.maxStallMs}ms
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
                    `公开测试规范目录（${visible.length} 条规则）`,
                    `Public Test Specification Catalog (${visible.length} rules)`,
                  )}
                </h2>
                <p className="card-desc">
                  {t(
                    "按测试套件筛选，查看每条规则的精确判定公式与排障修复建议。",
                    "Filter by audit suite to inspect exact pass formulas and remediation guides.",
                  )}
                </p>
              </div>
            </div>
            <div className="chip-group mt-0 mb-md">
              <button
                type="button"
                className={`chip ${suiteFilter === "all" ? "selected" : ""}`}
                onClick={() => setSuiteFilter("all")}
              >
                {t("全部", "all")}
              </button>
              {suites.map((s) => (
                <button
                  key={s}
                  type="button"
                  className={`chip ${suiteFilter === s ? "selected" : ""}`}
                  onClick={() => setSuiteFilter(s)}
                >
                  {formatSuite(s, locale)}
                </button>
              ))}
            </div>

            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>{t("规则 ID", "Rule ID")}</th>
                    <th>{t("套件 / 匹配模式", "Suite / Pattern")}</th>
                    <th>{t("测试目标与探针", "Objective & Probe")}</th>
                    <th>{t("通过判定标准", "Pass Criteria")}</th>
                    <th>{t("生产影响与修复建议", "Impact & Remediation")}</th>
                  </tr>
                </thead>
                <tbody>
                  {visible.map((entry) => (
                    <tr key={entry.ruleId}>
                      <td className="mono fw-semibold">{entry.ruleId}</td>
                      <td className="mono">
                        <div>{entry.suiteId}</div>
                        <div className="muted">{entry.casePattern}</div>
                      </td>
                      <td>
                        <div className="fw-semibold">{entry.title}</div>
                        <div className="muted">{entry.objective}</div>
                        <div className="muted mt-xxs">
                          {t("探针：", "Probe: ")}
                          {entry.probeSummary}
                        </div>
                      </td>
                      <td className="mono text-sm">{entry.passCriteria}</td>
                      <td className="text-md">
                        <div>{entry.productionImpact}</div>
                        <div className="muted mt-xxs">
                          {t("修复：", "Fix: ")}
                          {entry.remediationGuide}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}
    </div>
  );
}

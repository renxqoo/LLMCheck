import { countCaseMatrixVariants } from "@llmcheck/spec";
import React from "react";
import type { MetricCatalogEntry, TestSetRecord } from "@llmcheck/spec";
import {
  formatProtocolLabel,
  formatSuite,
  useI18n,
} from "../../shared/i18n/index.tsx";
import { Icons, StatusPill } from "../../shared/ui/index.ts";
import {
  PROBE_SUITE_META,
  buildVerdictTierPreviews,
  formatAutoRuleLabel,
  localizeProbeLabel,
  localizeRuleLabel,
  localizeTemplateMeta,
  summarizeTestSetScope,
  type ProbeSuiteId,
} from "./testSetHelpers.ts";

interface TemplatePreviewCardProps {
  record: TestSetRecord;
  metricsCatalog: readonly MetricCatalogEntry[];
  onClone: () => void;
  onRun: () => void;
  onExport: (format: "yaml" | "json") => void;
}

export function TemplatePreviewCard({
  record,
  metricsCatalog,
  onClone,
  onRun,
  onExport,
}: TemplatePreviewCardProps) {
  const { locale, t } = useI18n();
  const def = record.definition;
  const scope = summarizeTestSetScope(def);
  const meta = localizeTemplateMeta(
    record.name,
    record.title,
    record.description,
    locale,
  );
  const verdictTiers = def.standard
    ? buildVerdictTierPreviews(def.standard, locale)
    : [];

  return (
    <div className="bento-stack">
      {/* Header & Clear Primary CTAs */}
      <div className="stack-sm">
        <div className="row-between row-wrap gap-md">
          <div className="stack-xs" style={{ flex: 1, minWidth: 260 }}>
            <div className="row row-wrap gap-sm">
              <strong style={{ fontSize: 18, letterSpacing: "-0.015em" }}>
                {meta.title}
              </strong>
              <span className="pill">{meta.badge}</span>
              <span className="pill mono text-xs">{record.name}</span>
            </div>
            {meta.description && (
              <div className="muted text-sm" style={{ lineHeight: 1.55 }}>
                {meta.description}
              </div>
            )}
          </div>

          <div className="row row-wrap gap-xs">
            <button type="button" className="btn btn-primary" onClick={onClone}>
              <Icons.Copy size={14} />
              <span>{t("复制并自定义编辑", "Use & Customize")}</span>
            </button>
            <button type="button" className="btn btn-secondary" onClick={onRun}>
              <span>{t("直接去试跑", "Run Directly")}</span>
              <Icons.ArrowRight size={14} />
            </button>
          </div>
        </div>

        <div className="inset-tile row-between row-wrap gap-sm text-xs">
          <span className="fw-medium">{meta.audience}</span>
          <div className="row gap-xs">
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => onExport("yaml")}
            >
              {t("导出 YAML", "Export YAML")}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => onExport("json")}
            >
              {t("导出 JSON", "Export JSON")}
            </button>
          </div>
        </div>
      </div>

      {/* Scope Summary Tiles */}
      <div className="inset-grid-4">
        <div className="inset-tile">
          <div className="inset-tile-label">
            {t("专业探针", "Built-in Probes")}
          </div>
          <div className="inset-tile-value">{scope.enabledProbes}</div>
          <div className="inset-tile-sub">
            {def.defaults.protocols
              .map((p) => formatProtocolLabel(p, locale))
              .join(" · ")}
          </div>
        </div>
        <div className="inset-tile">
          <div className="inset-tile-label">
            {t("业务测试题", "Custom Cases")}
          </div>
          <div className="inset-tile-value">
            {scope.customCases}
            {scope.expandedVariants > scope.customCases
              ? ` (×${scope.expandedVariants})`
              : ""}
          </div>
          <div className="inset-tile-sub">
            {scope.expandedVariants > 0
              ? t(
                  `共展开 ${scope.expandedVariants} 组参数变体`,
                  `${scope.expandedVariants} expanded variant(s)`,
                )
              : t("纯官方探针检测", "Built-in probes only")}
          </div>
        </div>
        <div className="inset-tile">
          <div className="inset-tile-label">
            {t("达标规则", "Verdict Rules")}
          </div>
          <div className="inset-tile-value">{scope.totalRules}</div>
          <div className="inset-tile-sub">
            {scope.hardSummaryRules > 0
              ? t(
                  `含 ${scope.hardSummaryRules} 条硬性底线`,
                  `${scope.hardSummaryRules} hard gate(s)`,
                )
              : t("无硬性拦截（适合对比）", "Compare-only (no hard gates)")}
          </div>
        </div>
        <div className="inset-tile">
          <div className="inset-tile-label">
            {t("默认预算上限", "Budget Cap")}
          </div>
          <div className="inset-tile-value">
            ${(def.defaults.budget?.maxUsd ?? 1.5).toFixed(2)}
          </div>
          <div className="inset-tile-sub">
            {t(
              `并发 ${def.defaults.concurrency} · 驱动 ${def.defaults.drivers.join(", ")}`,
              `Concurrency ${def.defaults.concurrency} · ${def.defaults.drivers.join(", ")}`,
            )}
          </div>
        </div>
      </div>

      {/* Included Probes */}
      {def.probes.length > 0 && (
        <div className="card card-compact stack-sm">
          <div className="section-label mt-0 mb-0">
            <span>{t("包含的专业探针", "Included Built-in Probes")}</span>
            <span className="section-hint">
              {t(`${def.probes.length} 项`, `${def.probes.length} probe(s)`)}
            </span>
          </div>
          <div className="stack-xs">
            {def.probes.map((p) => {
              const pMeta = PROBE_SUITE_META[p.suite as ProbeSuiteId];
              return (
                <div key={p.id} className="inset-tile stack-xs">
                  <div className="row-between row-wrap gap-sm">
                    <div className="row row-wrap gap-sm">
                      <span className="pill">
                        {formatSuite(p.suite, locale)}
                      </span>
                      <strong>
                        {localizeProbeLabel(
                          p.label,
                          formatSuite(p.suite, locale),
                          locale,
                        )}
                      </strong>
                    </div>
                    <div className="row gap-xs">
                      {p.includeRules && p.includeRules.length > 0 && (
                        <span className="muted mono text-xs">
                          {p.includeRules.join(", ")}
                        </span>
                      )}
                      {p.required && (
                        <StatusPill
                          label={t("必过项", "Required")}
                          tone="neutral"
                        />
                      )}
                    </div>
                  </div>
                  {pMeta && (
                    <div className="muted text-xs">
                      {locale === "zh" ? pMeta.summaryZh : pMeta.summaryEn}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Included Custom Cases */}
      {def.cases.length > 0 && (
        <div className="card card-compact stack-sm">
          <div className="section-label mt-0 mb-0">
            <span>{t("包含的业务测试题", "Included Custom Cases")}</span>
            <span className="section-hint">
              {t(`${def.cases.length} 题`, `${def.cases.length} case(s)`)}
            </span>
          </div>
          <div className="stack-xs">
            {def.cases.map((c) => {
              const v = countCaseMatrixVariants(c, def.defaults.matrix);
              return (
                <div key={c.id} className="inset-tile stack-xs">
                  <div className="row-between row-wrap gap-sm">
                    <div className="row row-wrap gap-sm">
                      <strong>{c.title || c.id}</strong>
                      {v > 1 && (
                        <StatusPill
                          label={t(`展开 ${v} 组变体`, `${v} variants`)}
                          tone="ok"
                          mono
                        />
                      )}
                      {c.useTools && c.calls.length > 0 && (
                        <StatusPill
                          label={t("含工具回环", "Tool Roundtrip")}
                          tone="neutral"
                        />
                      )}
                      {c.aiReview?.enabled && (
                        <StatusPill
                          label={t("含 AI 裁判", "AI Review")}
                          tone="neutral"
                        />
                      )}
                    </div>
                    <span className="muted text-xs">
                      {t(
                        `${c.rules.length} 条单题条件`,
                        `${c.rules.length} case rule(s)`,
                      )}
                    </span>
                  </div>
                  {c.prompt && (
                    <div className="muted text-xs" style={{ lineHeight: 1.5 }}>
                      {c.prompt.length > 180
                        ? `${c.prompt.slice(0, 180)}…`
                        : c.prompt}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Verdict Tiers & Rules */}
      {def.standard && (
        <div className="card card-compact stack-sm">
          <div className="section-label mt-0 mb-0">
            <span>{t("达标判定方式与规则", "Verdict Outcomes & Rules")}</span>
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
          {def.standard.rules.length > 0 && (
            <div className="chip-group mb-0">
              {def.standard.rules.map((r) => (
                <span key={r.id} className="pill">
                  <span
                    className={`status-dot ${r.severity === "hard_fail" ? "err" : r.severity === "warn" ? "warn" : "neutral"}`}
                  />
                  <span>
                    {localizeRuleLabel(r.label, locale) ||
                      formatAutoRuleLabel(r, metricsCatalog, locale)}
                  </span>
                </span>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Expert Inspection */}
      <details className="inset-tile">
        <summary
          className="muted text-xs"
          style={{ cursor: "pointer", userSelect: "none" }}
        >
          {t(
            "查看完整原始 JSON 定义（专家参考）",
            "Inspect Raw JSON Definition",
          )}
        </summary>
        <pre
          className="mono text-xs mt-xs"
          style={{
            margin: "8px 0 0",
            maxHeight: 320,
            overflow: "auto",
            whiteSpace: "pre-wrap",
          }}
        >
          {JSON.stringify(
            {
              name: record.name,
              title: record.title,
              description: record.description,
              tags: record.tags,
              definition: record.definition,
            },
            null,
            2,
          )}
        </pre>
      </details>
    </div>
  );
}

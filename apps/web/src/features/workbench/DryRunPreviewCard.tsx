import React from "react";
import type { PlannedRun } from "@llmcheck/spec";
import { useI18n } from "../../shared/i18n/index.tsx";
import { Icons, InsetTile } from "../../shared/ui/index.ts";

interface DryRunPreviewCardProps {
  planned: PlannedRun;
  onClose: () => void;
}

export function DryRunPreviewCard({
  planned,
  onClose,
}: DryRunPreviewCardProps) {
  const { t } = useI18n();

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2 className="card-title">
            {t("执行计划与成本预估", "Dry-Run Cost Preview")}
          </h2>
          <p className="card-desc">
            {t("目标", "Target")}:{" "}
            <span className="mono">{planned.targetLabel}</span> ·{" "}
            {t("预设", "Preset")}:{" "}
            <span className="mono">{planned.preset}</span>
          </p>
        </div>
        <button
          type="button"
          className="icon-btn"
          aria-label={t("关闭预览", "Close preview")}
          onClick={onClose}
        >
          <Icons.X size={14} />
        </button>
      </div>

      <div className="inset-grid mb-md">
        <InsetTile
          label={t("计划用例数", "Planned Cases")}
          value={planned.caseCount}
          sub={t(
            `包含 ${planned.suites.length} 个套件`,
            `${planned.suites.length} suite(s)`,
          )}
        />
        <InsetTile
          label={t("预估费用", "Estimated Spend")}
          value={`$${planned.estimatedTotalUsd.toFixed(4)}`}
          sub={t(
            `上限 $${planned.budgetLimitUsd.toFixed(2)} · 约 ${planned.estimatedTotalTokens.toLocaleString()} tok${planned.estimatedJudgeUsd ? ` · 含裁判 $${planned.estimatedJudgeUsd.toFixed(4)}` : ""}${planned.pricingMultiplier ? ` · ${planned.pricingMultiplier}x` : ""}`,
            `Cap $${planned.budgetLimitUsd.toFixed(2)} · ~${planned.estimatedTotalTokens.toLocaleString()} tok${planned.estimatedJudgeUsd ? ` · judge $${planned.estimatedJudgeUsd.toFixed(4)}` : ""}${planned.pricingMultiplier ? ` · ${planned.pricingMultiplier}x` : ""}`,
          )}
        />
      </div>

      {planned.fallbackPricingModels &&
        planned.fallbackPricingModels.length > 0 && (
          <p className="muted mt-0 mb-sm text-xs">
            {t(
              `以下模型未命中定价表，已按默认单价估算：${planned.fallbackPricingModels.join(", ")}`,
              `Fallback default pricing used for: ${planned.fallbackPricingModels.join(", ")}`,
            )}
          </p>
        )}

      <div className="table-wrap table-scroll">
        <table className="table">
          <thead>
            <tr>
              <th>{t("用例", "Case")}</th>
              <th>{t("协议", "Protocol")}</th>
              <th>{t("驱动", "Driver")}</th>
              <th>{t("预估 USD", "Est. USD")}</th>
            </tr>
          </thead>
          <tbody>
            {planned.cases.slice(0, 20).map((c) => (
              <tr key={`${c.caseId}-${c.model}-${c.driver}`}>
                <td className="mono">{c.caseId}</td>
                <td className="mono muted">{c.protocol}</td>
                <td className="mono muted">{c.driver}</td>
                <td className="mono">
                  ${c.estimatedUsd.toFixed(4)}
                  {c.pricingBasis === "fixed" ? " [fixed]" : ""}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {planned.cases.length > 20 && (
        <p className="muted mt-sm mb-0">
          {t(
            `仅展示前 20 条，共 ${planned.cases.length} 个计划用例。`,
            `Showing first 20 of ${planned.cases.length} planned cases.`,
          )}
        </p>
      )}
    </section>
  );
}

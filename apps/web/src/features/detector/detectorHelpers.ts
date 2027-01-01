import type { RunEvent } from "@llmcheck/spec";
import { formatStatus, type Locale } from "../../shared/i18n/index.tsx";
import {
  formatWireInlineMeta,
  localizeStepSummary,
} from "../../shared/live/liveRunState.ts";
import type { AlertVariant } from "../../shared/ui/AlertBanner.tsx";

const FOLLOWUP_REASON_LABELS: Readonly<
  Record<string, readonly [string, string]>
> = {
  insufficient: ["有效样本数不足", "insufficient valid replies"],
  "narrow-margin": [
    "Top-1 与 Top-2 分差偏小",
    "narrow margin between top-1 and top-2",
  ],
  "shared-reference-disagreement": [
    "主副引擎结论存在分歧",
    "primary/supplemental ranker disagreement",
  ],
  "same-family-siblings": [
    "Top-1/Top-2 为同家族相近版本，需第 3 轮精排区分",
    "top candidates are same-family siblings requiring 3rd-round rerank",
  ],
  "substitution-verification": [
    "疑似换模，需第 3 轮精排与概率校准确认",
    "suspected substitution requires 3rd-round calibrated rerank",
  ],
  "low-confidence": ["置信度偏低", "low confidence"],
  "single-sample": ["仅有单轮样本", "single sample only"],
};

export function formatFollowupReasons(
  reasons: readonly string[],
  locale: Locale,
): string {
  return reasons
    .map((reason) => {
      const pair = FOLLOWUP_REASON_LABELS[reason];
      if (!pair) return reason;
      return locale === "zh" ? pair[0] : pair[1];
    })
    .join(locale === "zh" ? "、" : ", ");
}

export function verdictAlertVariant(verdict: string): AlertVariant {
  switch (verdict) {
    case "verified_genuine":
    case "likely_genuine":
      return "ok";
    case "confirmed_tampered_or_substituted":
      return "err";
    case "suspicious":
    case "inconclusive":
      return "warn";
    default:
      return "info";
  }
}

export function formatForensicEvent(ev: RunEvent, locale: Locale): string {
  const zh = locale === "zh";
  switch (ev.type) {
    case "run.started":
      return zh
        ? `▶ 任务已启动：共 ${ev.totalCases} 项取证用例（目标：${ev.targetName}）`
        : `▶ Run started: ${ev.totalCases} forensic case(s) (target: ${ev.targetName})`;
    case "case.started":
      return zh
        ? `• [${ev.protocol}] 启动 ${ev.caseId}（模型：${ev.model}）`
        : `• [${ev.protocol}] Starting ${ev.caseId} (model: ${ev.model})`;
    case "wire.captured": {
      const meta = formatWireInlineMeta(ev, locale);
      return zh ? `  ↳ 请求完成：${meta}` : `  ↳ Wire: ${meta}`;
    }
    case "budget.updated":
      return zh
        ? `  $ 累计估算：$${ev.estimatedCostUsd.toFixed(4)} / $${ev.budgetLimitUsd.toFixed(2)}（${ev.totalTokens} token）`
        : `  $ Budget: $${ev.estimatedCostUsd.toFixed(4)} / $${ev.budgetLimitUsd.toFixed(2)} (${ev.totalTokens} tokens)`;
    case "step.completed":
      return zh
        ? `  ↳ 步骤 ${ev.stepIndex + 1}/${ev.totalSteps}：${localizeStepSummary(ev.summary, locale)}`
        : `  ↳ Step ${ev.stepIndex + 1}/${ev.totalSteps}: ${localizeStepSummary(ev.summary, locale)}`;
    case "case.finished":
      return `[${formatStatus(ev.result.status, locale)}] ${ev.result.caseId} (${Math.round(ev.result.durationMs)}ms)`;
    case "run.completed": {
      const statusText =
        ev.summary.status === "cancelled"
          ? zh
            ? "已取消"
            : "Cancelled"
          : zh
            ? "已完成"
            : "Completed";
      return zh
        ? `■ ${statusText} — 真伪评分 ${ev.summary.scorecard.modelAuthenticity.score}/100 · 估算费用 $${ev.summary.estimatedCostUsd.toFixed(4)}`
        : `■ ${statusText} — Authenticity ${ev.summary.scorecard.modelAuthenticity.score}/100 · Est. $${ev.summary.estimatedCostUsd.toFixed(4)}`;
    }
  }
}

/**
 * Produces short, non-colliding labels for bar charts so sibling models like
 * `deepseek-v4.1-flash-1214`, `deepseek-v4.1-flash-1017`, and `deepseek-v4.1-flash`
 * stay visually distinct instead of all truncating to `deepseek-v4.1-`.
 */
export function buildUniqueCandidateLabels(
  modelIds: readonly string[],
  maxLength = 12,
): string[] {
  const baseShort = (id: string): string => {
    const stripped = id.replace(/^(claude|anthropic)-/, "");
    return stripped.length <= maxLength
      ? stripped
      : `${stripped.slice(0, maxLength - 1)}…`;
  };

  const initial = modelIds.map(baseShort);
  const counts = new Map<string, number>();
  for (const label of initial) {
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }

  return modelIds.map((id, idx) => {
    const label = initial[idx]!;
    if ((counts.get(label) ?? 0) <= 1) {
      return label;
    }
    const stripped = id.replace(/^(claude|anthropic)-/, "");
    if (stripped.length <= maxLength) {
      return stripped;
    }
    // Preserve distinguishing tail within narrow bar column width (e.g. `…flash-1214`)
    const tailLen = Math.max(6, maxLength - 1);
    return `…${stripped.slice(-tailLen)}`;
  });
}

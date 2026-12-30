import React from "react";
import type { SequenceDetectorAnalysis } from "@llmcheck/spec";
import {
  formatAbilityTitle,
  formatSequenceProtocol,
  formatStatus,
  formatVerdict,
  localizeAbilitySummary,
  localizeDetectorEvidence,
  useI18n,
} from "../../shared/i18n/index.tsx";
import {
  ActionDropdown,
  AlertBanner,
  EmptyState,
  Icons,
  LoadingState,
  type ActionDropdownItem,
} from "../../shared/ui/index.ts";
import {
  formatFollowupReasons,
  verdictAlertVariant,
} from "./detectorHelpers.ts";

interface SequenceResultPanelProps {
  analysis: SequenceDetectorAnalysis | null;
  loading?: boolean;
  loadingTarget?: string;
  mode?: "api" | "manual";
  onRetryPrecision?: () => void;
  onJumpToEnroll?: (modelId: string) => void;
  onPreview?: () => void;
  onShareCard?: () => void;
  onExportPdf?: () => void;
  onExport?: (format: "md" | "json" | "html") => void;
}

const RANK_BAR_SHADES = [
  "var(--ink)",
  "var(--bar-4)",
  "var(--bar-3)",
  "var(--bar-2)",
  "var(--bar-1)",
] as const;

export function SequenceResultPanel({
  analysis,
  loading = false,
  loadingTarget,
  mode = "api",
  onRetryPrecision,
  onJumpToEnroll,
  onPreview,
  onShareCard,
  onExportPdf,
  onExport,
}: SequenceResultPanelProps) {
  const { locale, t } = useI18n();

  if (!analysis && loading) {
    return (
      <LoadingState
        message={
          loadingTarget
            ? t(
                `正在检测 "${loadingTarget}"（2–3 轮序列探针，推理模型可能需要 30–90 秒）…`,
                `Probing "${loadingTarget}" (2–3 sequence rounds; reasoning models may take 30–90s)…`,
              )
            : t(
                "正在运行序列指纹分析…",
                "Running sequence fingerprint analysis…",
              )
        }
      />
    );
  }

  if (!analysis) {
    return (
      <EmptyState
        icon={<Icons.Fingerprint size={18} />}
        title={
          mode === "manual"
            ? t("等待粘贴模型回复", "Ready for offline reply analysis")
            : t("等待运行真伪检测", "Ready to inspect model authenticity")
        }
        description={
          mode === "manual"
            ? t(
                "先点击左侧「生成 2+1 探针提示词」，发送给目标模型后将回复粘贴到输入框，即可在本地离线完成比对。",
                "Generate the 2+1 challenge prompts on the left, send them to your target model, and paste the replies to match offline.",
              )
            : t(
                "在左侧选择已保存目标或填写 Base URL、API Key 与模型 ID 后，即可点击开始检测。",
                "Select a saved target or enter Base URL, API Key, and model ID on the left to start.",
              )
        }
      />
    );
  }

  const top = analysis.primaryCandidates.slice(0, 5);
  const top1 = top[0];
  const isOutOfBank = analysis.decision === "out_of_bank";
  const allThreeRan = mode === "api" && analysis.diagnostics.length >= 3;
  const heroTone = verdictAlertVariant(analysis.verdict);
  const maxVal = Math.max(
    0.01,
    ...top.map((c) => c.probability ?? c.similarity),
  );

  const heroTitle = isOutOfBank
    ? t("参考库外模型（未录入）", "Model Not in Reference Bank")
    : formatVerdict(analysis.verdict, locale);

  const heroScoreText =
    isOutOfBank && top1?.probability != null
      ? `${(top1.probability * 100).toFixed(1)}%`
      : `${(analysis.confidence * 100).toFixed(0)}%`;

  const heroSummary = (() => {
    const claimed = analysis.claimedModel;
    const hit = top1?.modelId;
    const hitPct =
      top1 != null
        ? `${((top1.probability ?? top1.similarity) * 100).toFixed(1)}%`
        : "";
    if (isOutOfBank && claimed && hit) {
      return t(
        `宣称名称 "${claimed}" 尚未收录在当前 ${analysis.coverage.bankModelCount} 个模型指纹库中；底层序列指纹最接近 "${hit}"（${hitPct}）。`,
        `Claimed ID "${claimed}" is not in the ${analysis.coverage.bankModelCount}-model bank yet; closest fingerprint match is "${hit}" (${hitPct}).`,
      );
    }
    if (
      (analysis.verdict === "confirmed_tampered_or_substituted" ||
        analysis.verdict === "suspicious") &&
      claimed &&
      hit
    ) {
      return t(
        `宣称模型为 "${claimed}"，但实测序列指纹最接近 "${hit}"（${hitPct}），疑似存在换模或降级。`,
        `Claimed "${claimed}", but sequence fingerprint aligns closest with "${hit}" (${hitPct}), indicating likely substitution.`,
      );
    }
    if (
      (analysis.verdict === "verified_genuine" ||
        analysis.verdict === "likely_genuine") &&
      hit
    ) {
      return t(
        `实测序列指纹与 "${hit}" 高度一致（${hitPct}），未发现替换或异常特征。`,
        `Sequence fingerprint aligns closely with "${hit}" (${hitPct}) with no substitution signals.`,
      );
    }
    if (hit) {
      return t(
        `当前最接近参考模型 "${hit}"（${hitPct}），建议增加有效轮次或切换高精度协议以提升置信度。`,
        `Closest reference model is "${hit}" (${hitPct}); run additional rounds or precision mode for higher confidence.`,
      );
    }
    return t(
      "未提取到足够的有效数字序列，请检查探针回复。",
      "Not enough valid integer sequences extracted; inspect probe replies.",
    );
  })();

  return (
    <div className="stack-md">
      {loading && (
        <AlertBanner variant="info">
          {loadingTarget
            ? t(
                `正在重新检测 "${loadingTarget}"（推理模型可能耗时 30–90 秒），下方暂时显示上一轮结果…`,
                `Detecting "${loadingTarget}" (reasoning models may take 30–90s); previous result shown dimmed below…`,
              )
            : t(
                "正在运行新一轮检测，下方暂时显示上一轮结果…",
                "Running new detection; previous result shown dimmed below…",
              )}
        </AlertBanner>
      )}

      <div className={`stack-md${loading ? " result-panel-stale" : ""}`}>
        {/* 1. Unmistakable Color-Coded Verdict Hero */}
        <div className={`verdict-hero verdict-hero-${heroTone}`}>
          <div className="verdict-hero-top">
            <span className="verdict-hero-title">{heroTitle}</span>
            <span className="verdict-hero-score">{heroScoreText}</span>
          </div>
          <p className="verdict-hero-desc">{heroSummary}</p>
          <div className="verdict-hero-meta">
            <span>
              {t("有效回复", "Replies")}:{" "}
              <strong className="mono">
                {analysis.usedOutputs}/{analysis.diagnostics.length}
              </strong>
            </span>
            <span>·</span>
            <span>
              {t("分差", "Margin")}:{" "}
              <strong className="mono">{analysis.topMargin ?? "—"}</strong>
            </span>
            <span>·</span>
            <span>{formatSequenceProtocol(analysis.protocol, locale)}</span>
            {analysis.sequenceShape && (
              <>
                <span>·</span>
                <span>
                  {analysis.sequenceShape.modelLike
                    ? t("防伪门禁通过", "Anti-spoof PASS")
                    : t("疑似脚本伪造", "Non-LLM REJECT")}
                </span>
              </>
            )}
          </div>
          <div className="row-between row-wrap gap-sm mt-xs">
            <div className="export-bar">
              {onPreview && (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={onPreview}
                >
                  <Icons.FileText size={12} />
                  <span>{t("预览报告", "Preview Report")}</span>
                </button>
              )}
              {onShareCard && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={onShareCard}
                >
                  <Icons.Share size={12} />
                  <span>{t("生成鉴真长图", "Share Card")}</span>
                </button>
              )}
              {(onExportPdf || onExport) && (
                <ActionDropdown
                  label={t("导出", "Export")}
                  icon={<Icons.Download size={12} />}
                  align="left"
                  items={[
                    ...(onExportPdf
                      ? [
                          {
                            id: "pdf",
                            label: t("打印 / 导出 PDF", "Print / PDF"),
                            hint: ".pdf",
                            icon: <Icons.Printer size={13} />,
                            onClick: onExportPdf,
                          } satisfies ActionDropdownItem,
                        ]
                      : []),
                    ...(onExport
                      ? [
                          {
                            id: "html",
                            label: t("网页报告", "HTML Report"),
                            hint: ".html",
                            icon: <Icons.Download size={13} />,
                            onClick: () => onExport("html"),
                          },
                          {
                            id: "md",
                            label: "Markdown",
                            hint: ".md",
                            icon: <Icons.Download size={13} />,
                            onClick: () => onExport("md"),
                          },
                          {
                            id: "json",
                            label: t("原始数据", "Raw JSON"),
                            hint: ".json",
                            icon: <Icons.Download size={13} />,
                            onClick: () => onExport("json"),
                          },
                        ]
                      : []),
                  ]}
                />
              )}
            </div>
            {isOutOfBank && analysis.claimedModel && onJumpToEnroll && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => onJumpToEnroll(analysis.claimedModel!)}
              >
                <span>{t("去指纹库录入此模型", "Enroll in Bank")}</span>
                <Icons.ArrowRight size={13} />
              </button>
            )}
          </div>
        </div>

        {/* 2. Follow-up Action Banner (when recommended) */}
        {analysis.followup.recommended && (
          <AlertBanner
            variant="warn"
            action={
              mode === "api" && onRetryPrecision ? (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm shrink-0"
                  disabled={loading}
                  onClick={onRetryPrecision}
                >
                  {t("精准模式重测", "Retry Precision")}
                </button>
              ) : undefined
            }
          >
            {allThreeRan
              ? t(
                  `建议切换精准模式重测（${formatFollowupReasons(analysis.followup.reasons, locale)}）`,
                  `Re-run in Precision mode (${formatFollowupReasons(analysis.followup.reasons, locale)})`,
                )
              : t(
                  `建议补测第 3 轮（${formatFollowupReasons(analysis.followup.reasons, locale)}）`,
                  `3rd probe recommended (${formatFollowupReasons(analysis.followup.reasons, locale)})`,
                )}
          </AlertBanner>
        )}

        {/* 3. Unified Ranked Candidate List (replaces duplicate vertical chart + separate table) */}
        {top.length > 0 && (
          <div>
            <div className="section-label mt-0">
              <span>
                {t("候选模型匹配排名 (Top 5)", "Top Candidate Matches")}
              </span>
              <span className="section-hint">
                {analysis.probabilityScope === "reference-closed-set"
                  ? t("闭集校准概率", "Closed-Set Probability")
                  : t("相对相似度", "Relative Similarity")}
              </span>
            </div>
            <div className="rank-list">
              {top.map((cand, idx) => {
                const val = cand.probability ?? cand.similarity;
                const widthPct = Math.max(
                  4,
                  Math.min(100, (val / maxVal) * 100),
                );
                const suppRank =
                  analysis.supplementalCandidates.findIndex(
                    (s) => s.modelId === cand.modelId,
                  ) + 1;
                const barColor =
                  RANK_BAR_SHADES[Math.min(idx, RANK_BAR_SHADES.length - 1)];
                return (
                  <div
                    key={cand.modelId}
                    className={`rank-row${idx === 0 ? " rank-row-top" : ""}`}
                  >
                    <span className="rank-idx">{idx + 1}</span>
                    <div className="rank-main">
                      <div className="rank-head">
                        <span className="rank-model">{cand.modelId}</span>
                        <span className="rank-family">{cand.familyName}</span>
                        {suppRank > 0 && (
                          <span className="pill mono">
                            {t(`副库 #${suppRank}`, `Supp #${suppRank}`)}
                          </span>
                        )}
                      </div>
                      <div className="rank-bar-track">
                        <div
                          className="rank-bar-fill"
                          style={{
                            width: `${widthPct}%`,
                            background: barColor,
                          }}
                        />
                      </div>
                    </div>
                    <div className="rank-metrics">
                      <span className="rank-pct">
                        {(val * 100).toFixed(1)}%
                      </span>
                      <span className="rank-sub">
                        {t("主分", "score")} {cand.score.toFixed(2)}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* 4. Compact Per-Probe Diagnostics */}
        {analysis.diagnostics.length > 0 && (
          <div>
            <div className="section-label mt-0">
              <span>{t("逐轮探针解析", "Probe Diagnostics")}</span>
              <span className="section-hint">
                {t("已解析 / 目标整数数", "parsed / expected ints")}
              </span>
            </div>
            <div className="diag-strip">
              {analysis.diagnostics.map((d) => (
                <span
                  key={d.index}
                  className={`diag-pill ${d.accepted ? "ok" : "err"}`}
                  title={
                    d.accepted
                      ? t(
                          `探针 #${d.index + 1} 通过：解析 ${d.parsedNumbers} 个整数（格式：${formatStatus(d.unwrappedFormat ?? "plain", locale)}）`,
                          `Probe #${d.index + 1} accepted: ${d.parsedNumbers} ints (${d.unwrappedFormat ?? "plain"})`,
                        )
                      : t(
                          `探针 #${d.index + 1} 未通过：仅解析 ${d.parsedNumbers}/${d.expectedCount} 个整数（最少需要 ${d.minimumNumbers} 个）`,
                          `Probe #${d.index + 1} rejected: only ${d.parsedNumbers}/${d.expectedCount} ints (min ${d.minimumNumbers})`,
                        )
                  }
                >
                  <span>#{d.index + 1}</span>
                  <span>{d.accepted ? "✓" : "✗"}</span>
                  <span>
                    {d.parsedNumbers}/{d.expectedCount}
                  </span>
                  {!d.accepted && <span>(&lt;{d.minimumNumbers})</span>}
                  {d.unwrappedFormat && d.unwrappedFormat !== "plain" && (
                    <span>· {formatStatus(d.unwrappedFormat, locale)}</span>
                  )}
                </span>
              ))}
            </div>
          </div>
        )}

        {/* 5. Optional Companion Ability Quick Check */}
        {analysis.abilityQuickCheck && (
          <div>
            <div className="section-label mt-0">
              <span>{t("并发能力快检", "Quick Ability Check")}</span>
              <span className="section-hint mono">
                {analysis.abilityQuickCheck.passedCount}/
                {analysis.abilityQuickCheck.totalCount} (
                {Math.round(analysis.abilityQuickCheck.overallScore * 100)}%)
              </span>
            </div>
            <div className="kv-list mt-0">
              {analysis.abilityQuickCheck.items.map((item) => (
                <div className="kv-row" key={item.id}>
                  <span className="kv-key">
                    {item.passed ? "✓" : "✕"}{" "}
                    {formatAbilityTitle(item.title, locale)}
                  </span>
                  <span className="kv-val">
                    {localizeAbilitySummary(item.summary, locale)}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* 6. Collapsible Technical Details (keeps main result surface clean) */}
        {(analysis.evidence.length > 0 || analysis.sequenceShape) && (
          <details className="fold-panel">
            <summary>
              <span>
                {t(
                  `查看技术证据与防伪细节（${analysis.evidence.length} 条）`,
                  `Technical Evidence & Shape Gate (${analysis.evidence.length})`,
                )}
              </span>
            </summary>
            <div className="fold-panel-body stack-sm">
              {analysis.sequenceShape && (
                <div className="kv-list mt-0">
                  <div className="kv-row">
                    <span className="kv-key">
                      {t("序列形态防伪门禁", "Sequence Shape Gate")}
                    </span>
                    <span className="kv-val mono">
                      {analysis.sequenceShape.modelLike
                        ? t("通过", "PASS")
                        : t("拦截", "REJECT")}{" "}
                      ({t("自相关", "r1")}=
                      {analysis.sequenceShape.autocorrelation}，
                      {t("小步长占比", "small")}=
                      {analysis.sequenceShape.smallStepShare}，
                      {t("邻近对占比", "near")}=
                      {analysis.sequenceShape.nearbyPairShare})
                    </span>
                  </div>
                  <div className="kv-row">
                    <span className="kv-key">
                      {t("参考库版本", "Reference Bank")}
                    </span>
                    <span className="kv-val mono">
                      {formatStatus(analysis.coverage.bankSource, locale)} (
                      {analysis.coverage.bankModelCount})
                    </span>
                  </div>
                </div>
              )}
              {analysis.evidence.length > 0 && (
                <div className="console-box">
                  {analysis.evidence
                    .map(
                      (line) => `• ${localizeDetectorEvidence(line, locale)}`,
                    )
                    .join("\n")}
                </div>
              )}
            </div>
          </details>
        )}
      </div>
    </div>
  );
}

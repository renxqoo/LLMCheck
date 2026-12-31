import React from "react";
import type { FingerprintReport } from "@llmcheck/spec";
import {
  formatFlag,
  formatLayer,
  formatProtocolLabel,
  formatStatus,
  formatVerdict,
  localizeFingerprintLayerSummary,
  useI18n,
} from "../../shared/i18n/index.tsx";
import {
  CandidateRankChart,
  InsetTile,
  StatusPill,
  toneForStatus,
} from "../../shared/ui/index.ts";

export function FingerprintForensicsSection({
  reports,
}: {
  reports: FingerprintReport[];
}) {
  const { locale, t } = useI18n();

  if (reports.length === 0) return null;

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2 className="card-title">
            {t(
              "7 引擎模型真伪与满血度取证",
              "7-Engine Model Authenticity Forensics",
            )}
          </h2>
          <p className="card-desc">
            {t(
              "融合加密思考签名反证、序列指纹、单 Token JSD 散度、分词器边界与防作弊能力验证，全面核查是否存在套壳、换模或量化降级。",
              "Statistical fingerprinting, full-blood composite scoring, and per-layer cryptographic & behavioral verification.",
            )}
          </p>
        </div>
      </div>

      <div className="stack-lg">
        {reports.map((fp) => {
          const stats = fp.statisticalSummary;
          const topCandidates = fp.topCandidates.slice(0, 5);
          const activeLayers = fp.layers.filter((l) => l.status !== "skipped");
          const abortedLayers = fp.layers.filter(
            (l) =>
              l.details?.aborted === true ||
              l.summary.includes("budget limit reached") ||
              l.summary.includes("run aborted"),
          );
          const outOfBank = stats?.sequenceDecision === "out_of_bank";
          const isMismatchVerdict =
            fp.verdict === "confirmed_tampered_or_substituted" ||
            fp.verdict === "suspicious";

          return (
            <div
              key={`${fp.claimedModel}-${fp.protocol}`}
              className="divider-bottom"
            >
              <div className="row-between row-wrap gap-sm mb-md">
                <div className="row row-wrap gap-sm">
                  <strong className="mono text-base-strong">
                    {fp.claimedModel}
                  </strong>
                  <span className="pill">
                    {formatProtocolLabel(fp.protocol, locale)}
                  </span>
                  {stats?.sequenceBankSource && (
                    <span className="pill">
                      {formatStatus(stats.sequenceBankSource, locale)}
                    </span>
                  )}
                  <StatusPill
                    label={formatVerdict(fp.verdict, locale)}
                    tone={toneForStatus(fp.verdict)}
                  />
                </div>
                {fp.flags.length > 0 && (
                  <div className="row row-wrap gap-xs">
                    {fp.flags.map((flag) => (
                      <span key={flag} className="badge-alert-err">
                        {formatFlag(flag, locale)}
                      </span>
                    ))}
                  </div>
                )}
              </div>

              {(abortedLayers.length > 0 ||
                activeLayers.length === 0 ||
                outOfBank) && (
                <div
                  className="inset-tile mb-md text-xs"
                  style={{
                    background: "var(--warn-bg)",
                    border: "1px solid var(--warn-border)",
                    color: "var(--warn-ink)",
                    lineHeight: 1.5,
                  }}
                >
                  {abortedLayers.length > 0
                    ? t(
                        `部分指纹检测层（${abortedLayers.length} 项）因触发单次预算上限或任务中止而提前结束；建议调高单次预算上限后重测。`,
                        `${abortedLayers.length} fingerprint layer(s) were interrupted by the run budget cap or abort signal; raise the budget cap and re-run for complete verification.`,
                      )
                    : activeLayers.length === 0
                      ? t(
                          "全部指纹检测层均未采集到有效样本（常见原因：上游不支持该模型名返回 404/错误，或预算在检测前已耗尽）。",
                          "All fingerprint layers were skipped with no valid samples (commonly HTTP 404 for an unavailable model name or budget exhaustion).",
                        )
                      : t(
                          `模型「${fp.claimedModel}」尚未收录在当前序列指纹库（${formatStatus(stats?.sequenceBankSource ?? "builtin-starter", locale)}）中，仅展示最接近的参考模型候选；可在「模型验真 → 指纹库」同步真实库或录入官方基线。`,
                          `Model "${fp.claimedModel}" is not enrolled in the active sequence bank (${stats?.sequenceBankSource ?? "builtin-starter"}); sync the open bank or calibrate a baseline for definitive matching.`,
                        )}
                </div>
              )}

              <div className="inset-grid-4 mb-md">
                <InsetTile
                  label={t("满血综合分", "Full-Blood Score")}
                  value={
                    fp.fullBloodScore !== undefined
                      ? `${fp.fullBloodScore.toFixed(1)}/100`
                      : "—"
                  }
                  sub={t(
                    "身份 + 上下文 + 量化",
                    "Identity + context + quantization",
                  )}
                />
                <InsetTile
                  label={t("真伪评分", "Authenticity")}
                  value={`${fp.authenticityScore}/100`}
                  sub={t(
                    `置信度 ${(fp.confidence * 100).toFixed(0)}%`,
                    `Confidence ${(fp.confidence * 100).toFixed(0)}%`,
                  )}
                />
                <InsetTile
                  label={t("序贯检验与置换检验", "SPRT / Permutation")}
                  value={
                    stats?.sprtDecision
                      ? formatStatus(stats.sprtDecision, locale)
                      : "—"
                  }
                  sub={
                    stats?.permutationPValue !== undefined
                      ? `p = ${stats.permutationPValue.toFixed(3)}`
                      : t("统计判定", "Statistical gate")
                  }
                />
                <InsetTile
                  label={t("平均分布散度 (JSD)", "Mean JSD (CI95)")}
                  value={
                    stats?.meanSmoothedJsd !== undefined
                      ? stats.meanSmoothedJsd.toFixed(3)
                      : "—"
                  }
                  sub={
                    stats?.bootstrapCi95
                      ? `[${stats.bootstrapCi95[0].toFixed(3)}, ${stats.bootstrapCi95[1].toFixed(3)}]`
                      : stats?.tokenizerCosine !== undefined
                        ? t(
                            `分词相似度 ${stats.tokenizerCosine.toFixed(3)}`,
                            `Tok cos ${stats.tokenizerCosine.toFixed(3)}`,
                          )
                        : t("分布距离", "Distance")
                  }
                />
              </div>

              {topCandidates.length > 0 && (
                <div className="bento-2-eq mb-md">
                  <CandidateRankChart
                    title={t(
                      "候选模型后验匹配 (Top 5)",
                      "Candidate Posterior Match",
                    )}
                    hint={
                      isMismatchVerdict
                        ? t(
                            "红色条表示与宣称模型不符",
                            "Red = diverges from claimed",
                          )
                        : t("后验概率分布", "Posterior match")
                    }
                    maxLabelLength={26}
                    items={topCandidates.map((c, idx) => {
                      const raw = c.posteriorProbability ?? c.similarity;
                      return {
                        modelId: c.modelId,
                        family: c.family,
                        value: raw,
                        isClaimed: c.modelId === fp.claimedModel,
                        isMismatch: idx === 0 && isMismatchVerdict,
                        title: `${c.modelId}: ${(raw * 100).toFixed(1)}% (JSD ${c.jsdDistance})`,
                      };
                    })}
                  />

                  <div className="table-wrap">
                    <table className="table">
                      <thead>
                        <tr>
                          <th className="nowrap">
                            {t("候选模型", "Candidate")}
                          </th>
                          <th className="nowrap">{t("后验", "Posterior")}</th>
                          <th className="nowrap">JSD</th>
                          <th className="nowrap">{t("序列", "Seq")}</th>
                          <th className="nowrap">{t("单 Token", "1-Tok")}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {topCandidates.map((c) => (
                          <tr key={c.modelId}>
                            <td className="nowrap">
                              <div className="mono fw-semibold text-xs">
                                {c.modelId}
                              </div>
                              <div className="muted text-xs">{c.family}</div>
                            </td>
                            <td className="mono fw-semibold nowrap text-xs">
                              {c.posteriorProbability !== undefined
                                ? `${(c.posteriorProbability * 100).toFixed(1)}%`
                                : `${(c.similarity * 100).toFixed(1)}%`}
                            </td>
                            <td className="mono nowrap text-xs">
                              {c.jsdDistance.toFixed(3)}
                            </td>
                            <td className="mono nowrap text-xs">
                              {c.engineScores?.sequence !== undefined
                                ? `${(c.engineScores.sequence * 100).toFixed(0)}%`
                                : "—"}
                            </td>
                            <td className="mono nowrap text-xs">
                              {c.engineScores?.singleToken !== undefined
                                ? `${(c.engineScores.singleToken * 100).toFixed(0)}%`
                                : "—"}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th className="nowrap">{t("检测层", "Layer")}</th>
                      <th className="nowrap">{t("状态", "Status")}</th>
                      <th>{t("取证结论", "Evidence")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {fp.layers.map((l) => (
                      <tr key={l.layer}>
                        <td className="mono nowrap text-xs fw-semibold">
                          {formatLayer(l.layer, locale)}
                        </td>
                        <td className="nowrap">
                          <StatusPill
                            label={formatStatus(l.status, locale)}
                            tone={toneForStatus(l.status)}
                          />
                        </td>
                        <td className="text-sm">
                          {localizeFingerprintLayerSummary(l.summary, locale)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

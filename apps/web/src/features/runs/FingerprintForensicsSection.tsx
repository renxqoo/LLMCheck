import React from "react";
import type { FingerprintReport } from "@llmcheck/spec";
import {
  formatFlag,
  formatLayer,
  formatStatus,
  formatVerdict,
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
              "统计指纹、满血综合分以及逐层加密与行为校验详情。",
              "Statistical fingerprinting, full-blood composite scoring, and per-layer cryptographic & behavioral verification.",
            )}
          </p>
        </div>
      </div>

      <div className="stack-lg">
        {reports.map((fp) => {
          const stats = fp.statisticalSummary;
          const topCandidates = fp.topCandidates.slice(0, 5);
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
                  <span className="pill mono">{fp.protocol}</span>
                  <StatusPill
                    label={formatVerdict(fp.verdict, locale)}
                    tone={toneForStatus(fp.verdict)}
                  />
                </div>
                {fp.flags.length > 0 && (
                  <div className="row row-wrap gap-xs">
                    {fp.flags.map((flag) => (
                      <span key={flag} className="pill">
                        {formatFlag(flag, locale)}
                      </span>
                    ))}
                  </div>
                )}
              </div>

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
                <div className="bento-2 mb-md">
                  <div className="table-wrap">
                    <table className="table">
                      <thead>
                        <tr>
                          <th>{t("候选模型", "Candidate")}</th>
                          <th>{t("后验概率", "Posterior")}</th>
                          <th>JSD</th>
                          <th>Logprob</th>
                          <th>{t("单 Token", "Single-Tok")}</th>
                          <th>{t("分词器", "Tokenizer")}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {topCandidates.map((c) => (
                          <tr key={c.modelId}>
                            <td>
                              <div className="mono fw-semibold">
                                {c.modelId}
                              </div>
                              <div className="muted">{c.family}</div>
                            </td>
                            <td className="mono fw-semibold">
                              {c.posteriorProbability !== undefined
                                ? `${(c.posteriorProbability * 100).toFixed(1)}%`
                                : `${(c.similarity * 100).toFixed(1)}%`}
                            </td>
                            <td className="mono">{c.jsdDistance.toFixed(3)}</td>
                            <td className="mono">
                              {c.engineScores?.logprob !== undefined
                                ? `${(c.engineScores.logprob * 100).toFixed(0)}%`
                                : "—"}
                            </td>
                            <td className="mono">
                              {c.engineScores?.singleToken !== undefined
                                ? `${(c.engineScores.singleToken * 100).toFixed(0)}%`
                                : "—"}
                            </td>
                            <td className="mono">
                              {c.engineScores?.tokenizer !== undefined
                                ? `${(c.engineScores.tokenizer * 100).toFixed(0)}%`
                                : "—"}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  <CandidateRankChart
                    title={t("候选模型后验匹配", "Candidate Posterior Match")}
                    maxLabelLength={12}
                    items={topCandidates.map((c) => {
                      const raw = c.posteriorProbability ?? c.similarity;
                      return {
                        modelId: c.modelId,
                        family: c.family,
                        value: raw,
                        title: `${c.modelId}: ${(raw * 100).toFixed(1)}% (JSD ${c.jsdDistance})`,
                      };
                    })}
                  />
                </div>
              )}

              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>{t("检测层", "Layer")}</th>
                      <th>{t("状态", "Status")}</th>
                      <th>{t("取证结论", "Evidence")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {fp.layers.map((l) => (
                      <tr key={l.layer}>
                        <td className="mono">{formatLayer(l.layer, locale)}</td>
                        <td>
                          <StatusPill
                            label={formatStatus(l.status, locale)}
                            tone={toneForStatus(l.status)}
                          />
                        </td>
                        <td>{l.summary}</td>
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

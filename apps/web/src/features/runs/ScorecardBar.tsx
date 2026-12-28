import React from "react";
import type { DimensionScore, Scorecard } from "@llmcheck/spec";
import { useI18n } from "../../shared/i18n/index.tsx";
import { StatusPill, type StatusTone } from "../../shared/ui/index.ts";

function scoreTone(score: number, tested: boolean): StatusTone {
  if (!tested) return "neutral";
  if (score >= 85) return "ok";
  if (score >= 65) return "warn";
  return "err";
}

interface DimItem {
  label: string;
  dim?: DimensionScore;
  unitLabel: string;
}

export function ScorecardBar({ scorecard }: { scorecard: Scorecard }) {
  const { t } = useI18n();
  const testedOverall = scorecard.grade !== "N/A";
  const dims: DimItem[] = [
    {
      label: t("稳定性", "Stability"),
      dim: scorecard.stability,
      unitLabel: t("通过", "passed"),
    },
    {
      label: t("协议与流式", "Protocol & Stream"),
      dim: scorecard.protocolCompliance,
      unitLabel: t("通过", "passed"),
    },
    {
      label: t("计费与缓存", "Billing & Cache"),
      dim: scorecard.billingIntegrity,
      unitLabel: t("通过", "passed"),
    },
    {
      label: t("模型真伪", "Authenticity"),
      dim: scorecard.modelAuthenticity,
      unitLabel: t("通过校验", "genuine"),
    },
    {
      label: t("模型能力", "Model Quality"),
      dim: scorecard.modelQuality,
      unitLabel: t("通过", "passed"),
    },
    {
      label: t("安全对齐", "Safety & Alignment"),
      dim: scorecard.safetyAlignment,
      unitLabel: t("通过", "passed"),
    },
  ];

  const testedDims = dims.filter((d) => (d.dim?.testedCount ?? 0) > 0);
  const untestedDims = dims.filter((d) => (d.dim?.testedCount ?? 0) === 0);

  return (
    <div className="stack-sm">
      <div className="scorecard-layout">
        <section className="card scorecard-hero">
          <div>
            <div className="row-between gap-sm">
              <span className="muted fw-medium">
                {t("综合评分", "Composite Score")}
              </span>
              <span className="pill pill-solid">
                {t(`评级 ${scorecard.grade}`, `Grade ${scorecard.grade}`)}
              </span>
            </div>
            <div className="hero-metric mt-sm">
              {testedOverall ? scorecard.overall : "—"}
              <span className="scorecard-hero-unit">/ 100</span>
            </div>
            <div className="mt-sm">
              <StatusPill
                label={
                  testedOverall
                    ? t(
                        `已评估 ${testedDims.length}/${dims.length} 个维度`,
                        `${testedDims.length} of ${dims.length} dimensions evaluated`,
                      )
                    : t("尚未产生有效评分", "Not yet scored")
                }
                tone={scoreTone(scorecard.overall, testedOverall)}
              />
            </div>
          </div>

          <div>
            <div className="progress-track">
              <div
                className="progress-fill"
                style={{
                  width: testedOverall
                    ? `${Math.min(100, scorecard.overall)}%`
                    : "0%",
                }}
              />
            </div>
            <div className="scorecard-scale">
              <span>0</span>
              <span>{t("评分标准加权总分", "Weighted rubric score")}</span>
              <span>100</span>
            </div>
          </div>
        </section>

        {testedDims.length > 0 ? (
          <div className="score-dim-grid">
            {testedDims.map(({ label, dim, unitLabel }) => {
              const score = dim?.score ?? 0;
              return (
                <div key={label} className="score-dim-card">
                  <div className="row-between gap-sm">
                    <span className="score-dim-label">{label}</span>
                    <span
                      className={`status-dot ${scoreTone(score, true)}`}
                      title={`${score}/100`}
                    />
                  </div>
                  <div>
                    <div className="hero-metric-sm">{score}</div>
                    <div className="muted mt-2xs">
                      {dim
                        ? `${dim.passedCount}/${dim.testedCount} ${unitLabel}`
                        : "—"}
                    </div>
                  </div>
                  <div className="progress-track progress-track-sm">
                    <div
                      className="progress-fill"
                      style={{ width: `${Math.min(100, score)}%` }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <section className="card">
            <div className="muted">
              {t(
                "本次运行尚未完成可评分维度（可能已取消、超时或全部用例跳过）。请展开下方「用例诊断」或「报文抓包」排查具体原因。",
                "No scored dimensions yet (run may have been cancelled, timed out, or skipped). Inspect Cases or Wires below.",
              )}
            </div>
          </section>
        )}
      </div>

      {untestedDims.length > 0 && testedDims.length > 0 && (
        <div className="scorecard-untested-bar">
          <span>{t("本次未包含维度：", "Not tested in this run:")}</span>
          {untestedDims.map((d) => (
            <span key={d.label} className="pill">
              {d.label}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

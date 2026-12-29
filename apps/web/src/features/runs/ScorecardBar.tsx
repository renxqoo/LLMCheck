import React, { useMemo } from "react";
import type {
  DimensionScore,
  RunDetail,
  Scorecard,
  WireExchange,
} from "@llmcheck/spec";
import { useI18n } from "../../shared/i18n/index.tsx";
import { Icons, StatusPill, type StatusTone } from "../../shared/ui/index.ts";
import {
  buildRunDiagnosticHighlights,
  buildRunRecommendation,
} from "./runDiagnosisHelper.ts";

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

export function ScorecardBar({
  scorecard,
  detail,
  wires = [],
}: {
  scorecard: Scorecard;
  detail?: RunDetail;
  wires?: WireExchange[];
}) {
  const { locale, t } = useI18n();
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

  const recommendation = useMemo(
    () => (detail ? buildRunRecommendation(detail, locale) : null),
    [detail, locale],
  );
  const findings = useMemo(
    () => (detail ? buildRunDiagnosticHighlights(detail, wires, locale) : []),
    [detail, wires, locale],
  );

  return (
    <div className="stack-sm">
      <div className="verdict-hero-grid">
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
              {recommendation ? (
                <span
                  className={
                    recommendation.tone === "ok"
                      ? "badge-alert-ok"
                      : recommendation.tone === "err"
                        ? "badge-alert-err"
                        : recommendation.tone === "warn"
                          ? "badge-alert-warn"
                          : "pill"
                  }
                >
                  {recommendation.tone === "err" ||
                  recommendation.tone === "warn" ? (
                    <Icons.AlertTriangle size={12} />
                  ) : recommendation.tone === "ok" ? (
                    <Icons.Check size={12} />
                  ) : null}
                  <span>{recommendation.label}</span>
                </span>
              ) : (
                <StatusPill
                  label={
                    testedOverall
                      ? t(
                          `已评估 ${testedDims.length}/${dims.length} 个维度`,
                          `${testedDims.length} of ${dims.length} dimensions`,
                        )
                      : t("尚未产生有效评分", "Not yet scored")
                  }
                  tone={scoreTone(scorecard.overall, testedOverall)}
                />
              )}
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
              <span>
                {t(
                  `已评 ${testedDims.length}/${dims.length} 维度`,
                  `${testedDims.length}/${dims.length} dims`,
                )}
              </span>
              <span>100</span>
            </div>
          </div>
        </section>

        <section className="diagnosis-box">
          <div className="row-between row-wrap gap-sm">
            <strong className="text-md">
              {t("一分钟诊断摘要", "1-Minute Diagnostic Summary")}
            </strong>
            {testedDims.length > 0 && (
              <div className="row row-wrap gap-xs">
                {testedDims.map(({ label, dim }) => {
                  const s = dim?.score ?? 0;
                  return (
                    <StatusPill
                      key={label}
                      label={`${label} ${s}`}
                      tone={scoreTone(s, true)}
                      mono
                    />
                  );
                })}
              </div>
            )}
          </div>

          {findings.length > 0 ? (
            <div className="diagnosis-list">
              {findings.map((item) => (
                <div key={item.id} className={`diagnosis-item ${item.tone}`}>
                  <span className="shrink-0 mt-2xs">
                    {item.tone === "ok" ? (
                      <Icons.Check size={14} />
                    ) : (
                      <Icons.AlertTriangle size={14} />
                    )}
                  </span>
                  <div className="min-w-0">
                    <strong>{item.title}：</strong>
                    <span>{item.detail}</span>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="muted text-sm">
              {t(
                "本次运行尚未产生可诊断维度（可能正在运行、已取消或全部跳过）。请查看下方用例明细或抓包报文。",
                "No diagnostic findings yet (run may be active, cancelled, or skipped). Check cases or wires below.",
              )}
            </div>
          )}

          {untestedDims.length > 0 && testedDims.length > 0 && (
            <div className="row row-wrap gap-xs items-center text-xs muted">
              <span>{t("未包含维度：", "Not included:")}</span>
              {untestedDims.map((d) => (
                <span key={d.label} className="pill text-xs">
                  {d.label}
                </span>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

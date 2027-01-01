import type { RunSummary } from "@llmcheck/spec";
import { formatStatus, useI18n } from "../i18n/index.tsx";
import { runOutcomeTone } from "../utils/runStatus.ts";
import React from "react";

export type StatusTone = "ok" | "warn" | "err" | "neutral";

export function toneForStatus(status: string): StatusTone {
  switch (status) {
    case "passed":
    case "pass":
    case "completed":
    case "verified_genuine":
    case "likely_genuine":
    case "primary":
    case "stable":
    case "synced-open":
    case "custom-enrolled":
    case "accept_same":
    case "ranked":
      return "ok";
    case "warning":
    case "warn":
    case "flaky":
    case "suspicious":
    case "inconclusive":
    case "limited":
    case "backup":
    case "sample":
    case "running":
    case "pending":
    case "degrading":
    case "degraded":
    case "builtin-starter":
    case "continue":
    case "partial":
    case "out_of_bank":
      return "warn";
    case "failed":
    case "fail":
    case "error":
    case "hold":
    case "cancelled":
    case "budget_exceeded":
    case "aborted_on_restart":
    case "drifted":
    case "confirmed_tampered_or_substituted":
    case "reject_different":
    case "not_model":
    case "unscorable":
      return "err";
    default:
      return "neutral";
  }
}

export function StatusPill({
  label,
  tone = "neutral",
  mono = false,
}: {
  label: string;
  tone?: StatusTone;
  mono?: boolean;
}) {
  return (
    <span className={`pill ${mono ? "mono" : ""}`}>
      <span className={`status-dot ${tone}`} />
      <span>{label}</span>
    </span>
  );
}

export function RunOutcomePill({ run }: { run: RunSummary }) {
  const { locale, t } = useI18n();
  const label =
    run.status !== "completed"
      ? formatStatus(run.status, locale)
      : !run.gatePassed
        ? t("门禁未通过", "Gate failed")
        : run.evaluation
          ? `${run.evaluation.verdictLabel} · ${run.evaluation.customScore}`
          : run.scorecard.grade === "N/A"
            ? t("未评分", "Unscored")
            : `${run.scorecard.grade} · ${run.scorecard.overall}`;
  return <StatusPill label={label} tone={runOutcomeTone(run)} mono />;
}

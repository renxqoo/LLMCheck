import React from "react";
import type { RunEvent } from "@llmcheck/spec";
import {
  formatStatus,
  useI18n,
  type Locale,
} from "../../shared/i18n/index.tsx";
import {
  AlertBanner,
  EmptyState,
  Icons,
  StatusPill,
} from "../../shared/ui/index.ts";

export function formatWorkbenchRunEvent(ev: RunEvent, locale: Locale): string {
  const isZh = locale === "zh";
  switch (ev.type) {
    case "case.finished": {
      const dur = `${Math.round(ev.result.durationMs)}ms`;
      const ttft = ev.result.ttftMs
        ? ` ttft=${Math.round(ev.result.ttftMs)}ms`
        : "";
      return `[${formatStatus(ev.result.status, locale)}] ${ev.result.caseId} (${dur}${ttft})`;
    }
    case "step.completed":
      return isZh
        ? `  ↳ 步骤 ${ev.stepIndex + 1}/${ev.totalSteps}: ${ev.summary}`
        : `  ↳ step ${ev.stepIndex + 1}/${ev.totalSteps}: ${ev.summary}`;
    case "budget.updated":
      return isZh
        ? `  $ 预算消耗: $${ev.estimatedCostUsd.toFixed(4)} / $${ev.budgetLimitUsd.toFixed(2)} (${ev.totalTokens} 词元)`
        : `  $ budget: $${ev.estimatedCostUsd.toFixed(4)} / $${ev.budgetLimitUsd.toFixed(2)} (${ev.totalTokens} tok)`;
    case "run.completed":
      return isZh
        ? `■ 运行结束: ${formatStatus(ev.summary.status, locale)} — 评级 ${ev.summary.scorecard.grade} (${ev.summary.scorecard.overall}/100)`
        : `■ Completed: ${ev.summary.status.toUpperCase()} — Grade ${ev.summary.scorecard.grade} (${ev.summary.scorecard.overall}/100)`;
    default:
      return ev.type;
  }
}

interface LiveTelemetryCardProps {
  activeRunId: string | null;
  logs: string[];
  streamError: string | null;
  onClearLogs: () => void;
  onDismissStreamError: () => void;
  onLaunch: () => void;
}

export function LiveTelemetryCard({
  activeRunId,
  logs,
  streamError,
  onClearLogs,
  onDismissStreamError,
  onLaunch,
}: LiveTelemetryCardProps) {
  const { t } = useI18n();

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2 className="card-title">
            {t("实时 SSE 遥测流", "Live SSE Telemetry")}
          </h2>
          <p className="card-desc">
            {t(
              "实时推送用例结果、多步骤进度与预算消耗。",
              "Real-time case completions, multi-step progress, and spend updates.",
            )}
          </p>
        </div>
        <div className="row gap-xs">
          <StatusPill
            label={activeRunId ? t("推送中", "Streaming") : t("空闲", "Idle")}
            tone={activeRunId ? "ok" : "neutral"}
          />
          {logs.length > 0 && !activeRunId && (
            <button
              type="button"
              className="icon-btn"
              title={t("清空日志", "Clear log")}
              aria-label={t("清空日志", "Clear log")}
              onClick={onClearLogs}
            >
              <Icons.Refresh size={14} />
            </button>
          )}
        </div>
      </div>

      {streamError && (
        <AlertBanner
          variant="err"
          className="mb-md"
          onDismiss={onDismissStreamError}
        >
          {streamError}
        </AlertBanner>
      )}

      {logs.length > 0 ? (
        <div className="console-box">{logs.join("\n")}</div>
      ) : (
        <EmptyState
          icon={<Icons.Activity size={18} />}
          title={t("等待启动审计任务", "Waiting for an audit run")}
          description={t(
            "可先点击「预览计划」估算 Token 与费用，或直接启动实时审计在此查看事件流。",
            "Use Dry-Run Plan to inspect estimated tokens and spend, or launch directly to stream frames here.",
          )}
          action={
            <button
              type="button"
              className="btn btn-primary"
              onClick={onLaunch}
              disabled={Boolean(activeRunId)}
            >
              <span>{t("启动实时审计", "Launch Live Audit")}</span>
              <Icons.ArrowRight size={14} />
            </button>
          }
        />
      )}
    </section>
  );
}

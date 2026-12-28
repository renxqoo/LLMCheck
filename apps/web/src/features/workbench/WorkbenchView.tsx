import React, { useCallback, useReducer, useState } from "react";
import type { PlannedRun, TargetSummary } from "@llmcheck/spec";
import { api, type DriverStatusItem } from "../../api/index.ts";
import { useRunStream } from "../../hooks/index.ts";
import { useI18n } from "../../shared/i18n/index.tsx";
import { AlertBanner, Icons, StatusPill } from "../../shared/ui/index.ts";
import { toErrorMessage } from "../../shared/utils/errors.ts";
import { ConnectionMatrixCard } from "./ConnectionMatrixCard.tsx";
import { DryRunPreviewCard } from "./DryRunPreviewCard.tsx";
import {
  LiveTelemetryCard,
  formatWorkbenchRunEvent,
} from "./LiveTelemetryCard.tsx";
import { ProbeTuningCard } from "./ProbeTuningCard.tsx";
import {
  buildRunPayload,
  createInitialWorkbenchState,
  workbenchReducer,
  type WorkbenchAction,
} from "./buildRunPayload.ts";

export interface WorkbenchViewProps {
  targets: TargetSummary[];
  drivers: DriverStatusItem[];
  onRunFinished: (runId: string) => void;
}

export function WorkbenchView({
  targets,
  drivers,
  onRunFinished,
}: WorkbenchViewProps) {
  const { locale, t } = useI18n();
  const [state, rawDispatch] = useReducer(
    workbenchReducer,
    targets[0]?.name ?? "",
    createInitialWorkbenchState,
  );
  const [planned, setPlanned] = useState<PlannedRun | null>(null);
  const [error, setError] = useState<string | null>(null);

  const {
    activeRunId,
    logs,
    streamError,
    startStream,
    clearLogs,
    clearError: clearStreamError,
  } = useRunStream();

  const dispatch = useCallback((action: WorkbenchAction) => {
    rawDispatch(action);
    setPlanned(null);
  }, []);

  const handlePlan = async () => {
    setError(null);
    try {
      const res = await api.planRun(buildRunPayload(state));
      setPlanned(res.plan);
    } catch (err) {
      setError(toErrorMessage(err));
    }
  };

  const handleLaunch = async () => {
    setError(null);
    clearStreamError();
    clearLogs();
    try {
      const { runId } = await api.startRun(buildRunPayload(state));
      startStream(runId, {
        initialLogs: [
          t(
            `▶ 已启动审计任务 ${runId} — 正在订阅实时 SSE 事件流…`,
            `▶ Launched run ${runId} — subscribing to SSE stream...`,
          ),
        ],
        maxLogs: 200,
        formatEvent: (ev) => formatWorkbenchRunEvent(ev, locale),
        onCompleted: (completedRunId) => {
          onRunFinished(completedRunId);
        },
      });
    } catch (err) {
      setError(toErrorMessage(err));
    }
  };

  const handleCancel = async () => {
    if (!activeRunId) return;
    try {
      await api.cancelRun(activeRunId);
    } catch (err) {
      setError(toErrorMessage(err));
    }
  };

  return (
    <div className="bento-stack">
      <div className="page-header">
        <div>
          <h1 className="page-title">{t("审计工作台", "Audit Workbench")}</h1>
          <p className="page-subtitle">
            {t(
              "配置协议矩阵、SDK 驱动、指纹取证深度与硬预算上限，支持计划预览和实时 SSE 审计。",
              "Configure protocol matrices, SDK drivers, authenticity depth, and budget caps before running live probes.",
            )}
          </p>
        </div>
        <div className="header-actions">
          <StatusPill
            label={
              activeRunId
                ? t(`运行中 ${activeRunId}`, `Running ${activeRunId}`)
                : t("就绪", "Ready")
            }
            tone={activeRunId ? "warn" : "ok"}
            mono={Boolean(activeRunId)}
          />
          <button
            type="button"
            className="btn"
            onClick={() => void handlePlan()}
            disabled={Boolean(activeRunId)}
          >
            {t("预览计划", "Dry-Run Plan")}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void handleLaunch()}
            disabled={Boolean(activeRunId)}
          >
            <span>
              {activeRunId
                ? t("审计运行中…", "Audit Running…")
                : t("启动实时审计", "Launch Live Audit")}
            </span>
            {!activeRunId && <Icons.ArrowRight size={14} />}
          </button>
          {activeRunId && (
            <button
              type="button"
              className="btn btn-danger"
              onClick={() => void handleCancel()}
            >
              {t("取消运行", "Cancel Run")}
            </button>
          )}
        </div>
      </div>

      {error && (
        <AlertBanner variant="err" onDismiss={() => setError(null)}>
          {error}
        </AlertBanner>
      )}

      <div className="bento-2">
        <div className="bento-stack">
          <ConnectionMatrixCard
            state={state}
            targets={targets}
            drivers={drivers}
            dispatch={dispatch}
          />
          <ProbeTuningCard state={state} dispatch={dispatch} />
        </div>

        <div className="bento-stack">
          <LiveTelemetryCard
            activeRunId={activeRunId}
            logs={logs}
            streamError={streamError}
            onClearLogs={clearLogs}
            onDismissStreamError={clearStreamError}
            onLaunch={() => void handleLaunch()}
          />
          {planned && (
            <DryRunPreviewCard
              planned={planned}
              onClose={() => setPlanned(null)}
            />
          )}
        </div>
      </div>
    </div>
  );
}

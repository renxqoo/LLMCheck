import React, {
  useCallback,
  useEffect,
  useReducer,
  useRef,
  useState,
} from "react";
import type {
  PlannedRun,
  RunSummary,
  TargetSummary,
  TestSetSummary,
} from "@llmcheck/spec";
import { api, type DriverStatusItem } from "../../api/index.ts";
import { useRunStream } from "../../hooks/index.ts";
import { useI18n } from "../../shared/i18n/index.tsx";
import { AlertBanner, Icons, StatusPill } from "../../shared/ui/index.ts";
import { toErrorMessage } from "../../shared/utils/errors.ts";
import { localizeTemplateMeta } from "../testsets/testSetHelpers.ts";
import { ConnectionMatrixCard } from "./ConnectionMatrixCard.tsx";
import { DryRunPreviewCard } from "./DryRunPreviewCard.tsx";
import {
  LiveTelemetryCard,
  formatWorkbenchRunEvent,
} from "./LiveTelemetryCard.tsx";
import { ProbeTuningCard } from "./ProbeTuningCard.tsx";
import {
  buildEffectiveRunPayload,
  createInitialWorkbenchState,
  workbenchReducer,
  type WorkbenchAction,
} from "./buildRunPayload.ts";

export interface WorkbenchViewProps {
  targets: TargetSummary[];
  testSets?: TestSetSummary[];
  runs?: RunSummary[];
  active?: boolean;
  initialTestSetName?: { name: string; seq: number } | null;
  drivers: DriverStatusItem[];
  onRunStarted?: () => void;
  onRunFinished: (runId: string) => void;
  onNavigateTestSets?: () => void;
}

export function WorkbenchView({
  targets,
  testSets = [],
  runs = [],
  active = true,
  initialTestSetName,
  drivers,
  onRunStarted,
  onRunFinished,
  onNavigateTestSets,
}: WorkbenchViewProps) {
  const { locale, t } = useI18n();
  const [state, rawDispatch] = useReducer(
    workbenchReducer,
    targets[0]?.name ?? "",
    createInitialWorkbenchState,
  );
  const [planned, setPlanned] = useState<PlannedRun | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);

  useEffect(() => {
    if (initialTestSetName?.name) {
      rawDispatch({
        type: "PATCH",
        patch: { testSetName: initialTestSetName.name },
      });
      setPlanned(null);
    }
  }, [initialTestSetName]);

  const {
    activeRunId,
    liveState,
    streamError,
    startStream,
    clearLogs,
    clearError: clearStreamError,
  } = useRunStream();

  const reattachedRunIdRef = useRef<string | null>(null);
  const onRunFinishedRef = useRef(onRunFinished);
  const activeRef = useRef(active);
  onRunFinishedRef.current = onRunFinished;
  activeRef.current = active;

  // Automatically re-attach to any actively running audit run after page reload
  // (excluding Detector-owned standalone single-suite fingerprint runs)
  useEffect(() => {
    if (activeRunId) {
      reattachedRunIdRef.current = activeRunId;
      return;
    }
    if (!active) return;
    const running = runs.find(
      (r) =>
        r.status === "running" &&
        !(r.suites.length === 1 && r.suites[0] === "fingerprint"),
    );
    if (!running || reattachedRunIdRef.current === running.id) return;
    reattachedRunIdRef.current = running.id;
    startStream(running.id, {
      locale,
      maxLogs: 300,
      formatEvent: (ev) => formatWorkbenchRunEvent(ev, locale),
      onCompleted: (completedRunId) => {
        setCancelling(false);
        if (activeRef.current) {
          onRunFinishedRef.current(completedRunId);
        }
      },
      onError: () => {
        setCancelling(false);
      },
    });
  }, [runs, active, activeRunId, locale, startStream]);

  // Clear stale TestSet selection if it was deleted in the TestSets tab
  useEffect(() => {
    const trimmed = state.testSetName.trim();
    if (
      trimmed &&
      testSets.length > 0 &&
      !testSets.some((ts) => ts.name === trimmed)
    ) {
      rawDispatch({ type: "PATCH", patch: { testSetName: "" } });
    }
  }, [testSets, state.testSetName]);

  const dispatch = useCallback((action: WorkbenchAction) => {
    rawDispatch(action);
    setPlanned(null);
  }, []);

  const activeTestSet = state.testSetName.trim()
    ? (testSets.find((ts) => ts.name === state.testSetName.trim()) ?? null)
    : null;

  const buildEffectivePayload = () =>
    buildEffectiveRunPayload(state, activeTestSet);

  const handlePlan = async () => {
    setError(null);
    try {
      const res = await api.planRun(buildEffectivePayload());
      setPlanned(res.plan);
    } catch (err) {
      setError(toErrorMessage(err));
    }
  };

  const handleLaunch = async () => {
    setError(null);
    setCancelling(false);
    clearStreamError();
    clearLogs();
    try {
      const { runId } = await api.startRun(buildEffectivePayload());
      onRunStarted?.();
      startStream(runId, {
        locale,
        maxLogs: 300,
        formatEvent: (ev) => formatWorkbenchRunEvent(ev, locale),
        onCompleted: (completedRunId) => {
          setCancelling(false);
          onRunFinished(completedRunId);
        },
        onError: () => {
          setCancelling(false);
        },
      });
    } catch (err) {
      setError(toErrorMessage(err));
    }
  };

  const handleCancel = async () => {
    if (!activeRunId) return;
    setCancelling(true);
    try {
      await api.cancelRun(activeRunId);
    } catch (err) {
      setCancelling(false);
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

      {testSets.length > 0 && (
        <section className="card card-compact">
          <div className="row-between row-wrap gap-md">
            <label className="field" style={{ flex: 1, minWidth: 260 }}>
              <span>
                {t(
                  "自定义测试集（选中后自动按该测试集的探针、参数矩阵与判定标准运行）",
                  "Custom TestSet (uses its probes, parameter matrices, and verdict rules)",
                )}
              </span>
              <select
                value={state.testSetName}
                onChange={(e) =>
                  dispatch({
                    type: "PATCH",
                    patch: { testSetName: e.target.value },
                  })
                }
              >
                <option value="">
                  {t(
                    "不使用自定义测试集（按下方预设/套件配置运行）",
                    "None — use preset / suite controls below",
                  )}
                </option>
                {testSets.map((ts) => {
                  const displayTitle = ts.isTemplate
                    ? localizeTemplateMeta(
                        ts.name,
                        ts.title,
                        ts.description,
                        locale,
                      ).title
                    : ts.title;
                  return (
                    <option key={ts.id} value={ts.name}>
                      {ts.isTemplate
                        ? t("[模板] ", "[Template] ")
                        : `[v${ts.version}] `}
                      {displayTitle} ({ts.name} · {ts.probeCount}P/
                      {ts.caseCount}C/{ts.ruleCount}R)
                    </option>
                  );
                })}
              </select>
            </label>
            <div className="row gap-xs">
              {state.testSetName && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() =>
                    dispatch({ type: "PATCH", patch: { testSetName: "" } })
                  }
                >
                  {t("切回内置预设", "Clear TestSet")}
                </button>
              )}
              {onNavigateTestSets && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={onNavigateTestSets}
                >
                  {t("管理与编辑测试集", "Manage TestSets")}
                </button>
              )}
            </div>
          </div>
        </section>
      )}

      {activeRunId && (
        <LiveTelemetryCard
          activeRunId={activeRunId}
          liveState={liveState}
          streamError={streamError}
          cancelling={cancelling}
          onCancel={() => void handleCancel()}
          onOpenReport={onRunFinished}
          onClearLogs={clearLogs}
          onDismissStreamError={clearStreamError}
          onLaunch={() => void handleLaunch()}
        />
      )}

      <div className="bento-2">
        <div className="bento-stack">
          <ConnectionMatrixCard
            state={state}
            targets={targets}
            drivers={drivers}
            activeTestSet={activeTestSet}
            dispatch={dispatch}
          />
          {!activeTestSet && (
            <ProbeTuningCard state={state} dispatch={dispatch} />
          )}
        </div>

        <div className="bento-stack workbench-live-sticky">
          {!activeRunId && (
            <LiveTelemetryCard
              activeRunId={activeRunId}
              liveState={liveState}
              streamError={streamError}
              cancelling={cancelling}
              onCancel={() => void handleCancel()}
              onOpenReport={onRunFinished}
              onClearLogs={clearLogs}
              onDismissStreamError={clearStreamError}
            />
          )}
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

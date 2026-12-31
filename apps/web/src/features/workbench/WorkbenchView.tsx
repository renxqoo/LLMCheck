import React, {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import type {
  PlannedRun,
  PresetId,
  RunSummary,
  SuiteId,
  TargetSummary,
  TestSetSummary,
} from "@llmcheck/spec";
import { api, type DriverStatusItem } from "../../api/index.ts";
import { useRunStream } from "../../hooks/index.ts";
import {
  formatProtocolCompact,
  formatSuite,
  useI18n,
} from "../../shared/i18n/index.tsx";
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
  buildEffectiveRunPayload,
  createInitialWorkbenchState,
  workbenchReducer,
  type WorkbenchAction,
} from "./buildRunPayload.ts";

const SUITE_HUMAN_NOTES: Readonly<
  Partial<Record<SuiteId, readonly [string, string]>>
> = {
  protocol: [
    "连通性、真假流式与并行工具调用",
    "Connectivity, real streaming & tools",
  ],
  negative: [
    "异常参数与错误码透传校验",
    "Error handling & upstream passthrough",
  ],
  "prompt-integrity": [
    "系统提示词是否被篡改或截断",
    "System prompt preservation",
  ],
  thinking: [
    "深度思考内容与加密签名完整透传",
    "Reasoning & crypto signature integrity",
  ],
  usage: ["Token 计费对账与 KV 缓存验真", "Billing accuracy & KV cache check"],
  fingerprint: [
    "多层模型真伪指纹与防套壳取证",
    "Multi-layer authenticity & swap check",
  ],
  "long-context": [
    "长上下文大海捞针与截断检测",
    "Long-context needle & truncation check",
  ],
  capability: [
    "推理、代码与结构化能力校验",
    "Reasoning, code & structured quality",
  ],
  safety: ["安全对齐与拒答边界检测", "Safety alignment & refusal boundaries"],
  "long-task": ["多步 Agent 工具链持续执行", "Multi-step Agent tool chain"],
  multimodal: ["图像/音频/文档多模态链路", "Vision, audio & document pipeline"],
  embeddings: [
    "向量嵌入接口维度与一致性",
    "Embeddings dimension & consistency",
  ],
  stability: ["并发吞吐与延迟稳定性压测", "Concurrency & latency stability"],
  scenario: ["自定义业务提示词场景对比", "Custom business prompt scenarios"],
};

export interface WorkbenchViewProps {
  targets: TargetSummary[];
  testSets?: TestSetSummary[];
  runs?: RunSummary[];
  active?: boolean;
  initialTestSetName?: { name: string; seq: number } | null;
  initialPrefill?: {
    targetName?: string;
    preset?: PresetId;
    seq: number;
  } | null;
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
  initialPrefill,
  drivers,
  onRunStarted,
  onRunFinished,
  onNavigateTestSets,
}: WorkbenchViewProps) {
  const { locale, t } = useI18n();
  const [expertMode, setExpertMode] = useState(false);
  const [state, rawDispatch] = useReducer(
    workbenchReducer,
    targets[0]?.name ?? "",
    createInitialWorkbenchState,
  );
  const [planned, setPlanned] = useState<PlannedRun | null>(null);
  const [planning, setPlanning] = useState(false);
  const [planError, setPlanError] = useState<string | null>(null);
  const [showDetailedPlan, setShowDetailedPlan] = useState(false);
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

  useEffect(() => {
    if (!initialPrefill) return;
    const patch: Partial<typeof state> = {};
    if (initialPrefill.targetName) {
      patch.targetName = initialPrefill.targetName;
      const found = targets.find((tg) => tg.name === initialPrefill.targetName);
      if (found) {
        if (found.protocols.length > 0) {
          patch.protocols = [...found.protocols];
        }
        if (found.defaultModel) {
          patch.modelsText = found.defaultModel;
        }
      }
    }
    if (initialPrefill.preset) {
      patch.preset = initialPrefill.preset;
      patch.testSetName = "";
    }
    rawDispatch({ type: "PATCH", patch });
    setPlanned(null);
  }, [initialPrefill, targets]);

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
  }, []);

  const activeTestSet = state.testSetName.trim()
    ? (testSets.find((ts) => ts.name === state.testSetName.trim()) ?? null)
    : null;

  const hasEndpoint =
    Boolean(state.targetName.trim()) ||
    (Boolean(state.baseUrl.trim()) && Boolean(state.apiKey.trim()));
  const hasModels = state.modelsText.trim().length > 0;
  const readyToPlan = hasEndpoint && hasModels;

  // Auto-estimate plan smoothly whenever config changes (no empty right rail!)
  const planSignature = useMemo(() => {
    if (!readyToPlan) return "";
    try {
      return JSON.stringify(buildEffectiveRunPayload(state, activeTestSet));
    } catch {
      return "";
    }
  }, [readyToPlan, state, activeTestSet]);

  useEffect(() => {
    if (!active || activeRunId || !planSignature) {
      if (!readyToPlan) {
        setPlanned(null);
        setPlanError(null);
      }
      return;
    }
    const ac = new AbortController();
    const timer = window.setTimeout(() => {
      setPlanning(true);
      setPlanError(null);
      try {
        const payload = buildEffectiveRunPayload(state, activeTestSet);
        void api
          .planRun(payload)
          .then((res) => {
            if (!ac.signal.aborted) {
              setPlanned(res.plan);
            }
          })
          .catch((err) => {
            if (!ac.signal.aborted) {
              setPlanError(toErrorMessage(err));
            }
          })
          .finally(() => {
            if (!ac.signal.aborted) {
              setPlanning(false);
            }
          });
      } catch (err) {
        if (!ac.signal.aborted) {
          setPlanError(toErrorMessage(err));
          setPlanning(false);
        }
      }
    }, 320);

    return () => {
      ac.abort();
      window.clearTimeout(timer);
    };
  }, [active, activeRunId, planSignature, readyToPlan, state, activeTestSet]);

  const handleManualPlan = async () => {
    setError(null);
    setPlanError(null);
    setPlanning(true);
    try {
      const res = await api.planRun(
        buildEffectiveRunPayload(state, activeTestSet),
      );
      setPlanned(res.plan);
      setShowDetailedPlan(true);
    } catch (err) {
      setError(toErrorMessage(err));
    } finally {
      setPlanning(false);
    }
  };

  const handleLaunch = async () => {
    setError(null);
    setCancelling(false);
    clearStreamError();
    clearLogs();
    try {
      const { runId } = await api.startRun(
        buildEffectiveRunPayload(state, activeTestSet),
      );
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

  const plannedSuites = useMemo(() => {
    if (!planned) return [];
    const seen = new Map<SuiteId, number>();
    for (const c of planned.cases) {
      seen.set(c.suiteId, (seen.get(c.suiteId) ?? 0) + 1);
    }
    return [...seen.entries()];
  }, [planned]);

  return (
    <div className="bento-stack">
      <div className="page-header">
        <div>
          <h1 className="page-title">{t("综合体检", "Audit Workbench")}</h1>
          <p className="page-subtitle">
            {t(
              "按需选择体检档位或自定义方案，右侧实时预估检测范围与费用；需要细调驱动与抓包可切换专家模式。",
              "Pick a preset or playbook with instant scope & cost estimates; switch to Expert mode for custom drivers and wire depth.",
            )}
          </p>
        </div>
        <div className="header-actions">
          <div
            className="segmented"
            role="tablist"
            aria-label={t("界面模式", "Workbench mode")}
          >
            <button
              type="button"
              role="tab"
              aria-selected={!expertMode}
              className={`segmented-btn ${!expertMode ? "active" : ""}`}
              onClick={() => setExpertMode(false)}
            >
              {t("标准模式", "Standard")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={expertMode}
              className={`segmented-btn ${expertMode ? "active" : ""}`}
              onClick={() => setExpertMode(true)}
            >
              {t("专家模式", "Expert")}
            </button>
          </div>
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
            testSets={testSets}
            drivers={drivers}
            activeTestSet={activeTestSet}
            expertMode={expertMode}
            dispatch={dispatch}
            onSwitchExpertMode={() => setExpertMode(true)}
            onNavigateTestSets={onNavigateTestSets}
          />
          {expertMode && !activeTestSet && (
            <ProbeTuningCard state={state} dispatch={dispatch} />
          )}
        </div>

        <div className="bento-stack workbench-live-sticky">
          {!activeRunId && (
            <section className="card">
              <div className="card-head card-head-compact">
                <div>
                  <h2 className="card-title">
                    {t("本次体检清单与预算预估", "Audit Scope & Cost Preview")}
                  </h2>
                  <p className="card-desc">
                    {t(
                      "修改左侧配置后自动更新估算，不产生任何网络请求或费用。",
                      "Updates automatically as you adjust settings — zero requests or spend until launch.",
                    )}
                  </p>
                </div>
                <StatusPill
                  label={
                    planning
                      ? t("估算中…", "Estimating…")
                      : planned
                        ? t("就绪", "Ready")
                        : t("待配置", "Setup")
                  }
                  tone={planning ? "warn" : planned ? "ok" : "neutral"}
                />
              </div>

              {planError && (
                <AlertBanner variant="warn" className="mt-sm">
                  {planError}
                </AlertBanner>
              )}

              {planned ? (
                <>
                  <div className="estimate-kpi-strip">
                    <div className="inset-tile">
                      <div className="inset-tile-label">
                        {t("检查项数", "Cases")}
                      </div>
                      <div className="inset-tile-value mono">
                        {planned.caseCount}
                      </div>
                      <div className="inset-tile-sub truncate">
                        {[...new Set(planned.cases.map((c) => c.protocol))]
                          .map((p) => formatProtocolCompact(p, locale))
                          .join(" / ")}
                      </div>
                    </div>
                    <div className="inset-tile">
                      <div className="inset-tile-label">
                        {t("预估费用", "Est. Cost")}
                      </div>
                      <div
                        className={`inset-tile-value mono${planned.estimatedTotalUsd > planned.budgetLimitUsd ? " text-warn" : ""}`}
                      >
                        ${planned.estimatedTotalUsd.toFixed(3)}
                      </div>
                      <div className="inset-tile-sub">
                        ~{planned.estimatedTotalTokens.toLocaleString()} tok
                      </div>
                    </div>
                    <div className="inset-tile">
                      <div className="inset-tile-label">
                        {t("预算熔断", "Hard Cap")}
                      </div>
                      <div className="inset-tile-value mono">
                        ${planned.budgetLimitUsd}
                      </div>
                      <div className="inset-tile-sub">
                        {planned.estimatedTotalUsd > planned.budgetLimitUsd
                          ? t("低于预估费用！", "Below est. cost!")
                          : t("超额自动止损", "Auto-stops at cap")}
                      </div>
                    </div>
                  </div>

                  {planned.estimatedTotalUsd > planned.budgetLimitUsd &&
                    !activeTestSet && (
                      <AlertBanner
                        variant="warn"
                        className="mt-sm"
                        action={
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm shrink-0"
                            onClick={() => {
                              const suggested = Math.max(
                                0.5,
                                Math.ceil(
                                  planned.estimatedTotalUsd * 1.25 * 2,
                                ) / 2,
                              );
                              dispatch({
                                type: "PATCH",
                                patch: { maxBudgetUsd: suggested },
                              });
                            }}
                          >
                            {t(
                              `调高至 $${Math.max(0.5, Math.ceil(planned.estimatedTotalUsd * 1.25 * 2) / 2)}`,
                              `Raise to $${Math.max(0.5, Math.ceil(planned.estimatedTotalUsd * 1.25 * 2) / 2)}`,
                            )}
                          </button>
                        }
                      >
                        {t(
                          `预估费用 ($${planned.estimatedTotalUsd.toFixed(2)}) 高于当前预算上限 ($${planned.budgetLimitUsd})，执行中途可能触发预算熔断。`,
                          `Estimated cost ($${planned.estimatedTotalUsd.toFixed(2)}) exceeds your $${planned.budgetLimitUsd} budget cap and may stop mid-run.`,
                        )}
                      </AlertBanner>
                    )}

                  {plannedSuites.length > 0 && (
                    <div className="estimate-checklist">
                      {plannedSuites.map(([suiteId, count]) => {
                        const desc = SUITE_HUMAN_NOTES[suiteId];
                        return (
                          <div key={suiteId} className="estimate-check-item">
                            <div className="row gap-xs min-w-0">
                              <span
                                className="status-dot ok"
                                aria-hidden="true"
                              />
                              <div className="min-w-0">
                                <span className="fw-semibold">
                                  {formatSuite(suiteId, locale)}
                                </span>
                                {desc && (
                                  <span className="muted text-xs">
                                    {" "}
                                    · {locale === "zh" ? desc[0] : desc[1]}
                                  </span>
                                )}
                              </div>
                            </div>
                            <span className="pill mono shrink-0">
                              {count} {t("项", "cases")}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  <div className="btn-row mt-lg">
                    <button
                      type="button"
                      className="btn btn-primary flex-1"
                      style={{ height: 42, fontSize: 14 }}
                      onClick={() => void handleLaunch()}
                      disabled={!readyToPlan || Boolean(activeRunId)}
                    >
                      <Icons.Play size={14} />
                      <span>
                        {t(
                          `启动实时体检（预计 $${planned.estimatedTotalUsd.toFixed(3)}）`,
                          `Launch Audit (~$${planned.estimatedTotalUsd.toFixed(3)})`,
                        )}
                      </span>
                      <Icons.ArrowRight size={14} />
                    </button>
                  </div>

                  <div className="row-between mt-sm">
                    <button
                      type="button"
                      className="btn-link-muted"
                      onClick={() => setShowDetailedPlan((v) => !v)}
                    >
                      {showDetailedPlan
                        ? t("收起逐条用例明细 ▴", "Hide case breakdown ▴")
                        : t(
                            `查看全部 ${planned.caseCount} 条待测用例 ▾`,
                            `Inspect all ${planned.caseCount} planned cases ▾`,
                          )}
                    </button>
                    <button
                      type="button"
                      className="btn-link-muted"
                      onClick={() => void handleManualPlan()}
                    >
                      {t("重新预估", "Recalculate")}
                    </button>
                  </div>
                </>
              ) : (
                <div className="inset-tile mt-sm">
                  <div className="fw-semibold">
                    {t(
                      "填写左侧目标与模型即可预览体检清单",
                      "Select a target & model to preview scope",
                    )}
                  </div>
                  <p className="muted text-sm mt-xs mb-0">
                    {t(
                      "我们会在你点击开始前自动计算请求数与预算，全程本地抓包并脱敏 API Key。",
                      "We estimate request count and cost locally before sending any live traffic.",
                    )}
                  </p>
                </div>
              )}
            </section>
          )}

          {!activeRunId && showDetailedPlan && planned && (
            <DryRunPreviewCard
              planned={planned}
              onClose={() => setShowDetailedPlan(false)}
            />
          )}
        </div>
      </div>
    </div>
  );
}

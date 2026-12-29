import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  formatProtocolLabel,
  formatStatus,
  formatSuite,
  useI18n,
} from "../i18n/index.tsx";
import {
  AlertBanner,
  EmptyState,
  Icons,
  StatusPill,
  toneForStatus,
} from "../ui/index.ts";
import {
  formatCompactTokens,
  formatElapsedDuration,
  formatLiveRunEvent,
  formatWireInlineMeta,
  localizeStepSummary,
  type LiveCaseState,
  type LiveFeedEntry,
  type LiveRunState,
} from "./liveRunState.ts";

export interface LiveExecutionPanelProps {
  state: LiveRunState;
  activeRunId: string | null;
  streamError?: string | null;
  compact?: boolean;
  cancelling?: boolean;
  onCancel?: () => void;
  onOpenReport?: (runId: string) => void;
  onClear?: () => void;
  onDismissError?: () => void;
  onLaunch?: () => void;
}

type PanelTab = "cases" | "feed";
type CaseFilter = "all" | "running" | "issues" | "passed" | "queued";
type FeedFilter = "milestones" | "all";

function statusDotTone(
  status: LiveCaseState["status"],
): "ok" | "warn" | "err" | "neutral" | "running" {
  if (status === "running") return "running";
  if (status === "passed") return "ok";
  if (status === "warning" || status === "flaky") return "warn";
  if (status === "failed" || status === "error") return "err";
  return "neutral";
}

function formatClockTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toTimeString().slice(0, 8);
}

export function LiveExecutionPanel({
  state,
  activeRunId,
  streamError,
  compact = false,
  cancelling = false,
  onCancel,
  onOpenReport,
  onClear,
  onDismissError,
  onLaunch,
}: LiveExecutionPanelProps) {
  const { locale, t } = useI18n();
  const isRunning =
    Boolean(activeRunId) ||
    state.status === "connecting" ||
    state.status === "running";
  const hasContent =
    isRunning ||
    state.cases.length > 0 ||
    state.feed.length > 0 ||
    Boolean(state.runId);

  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [panelTab, setPanelTab] = useState<PanelTab>(
    compact ? "feed" : "cases",
  );
  const [caseFilter, setCaseFilter] = useState<CaseFilter>("all");
  const [feedFilter, setFeedFilter] = useState<FeedFilter>("milestones");
  const [expandedCaseId, setExpandedCaseId] = useState<string | null>(null);
  const feedBoxRef = useRef<HTMLDivElement | null>(null);
  const pinnedBottomRef = useRef(true);

  useEffect(() => {
    if (!isRunning) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [isRunning]);

  const elapsedMs = useMemo(() => {
    if (!state.startedAtMs) return 0;
    const end = state.finishedAtMs ?? nowMs;
    return Math.max(0, end - state.startedAtMs);
  }, [state.startedAtMs, state.finishedAtMs, nowMs]);

  const runningCases = useMemo(
    () => state.cases.filter((c) => c.status === "running"),
    [state.cases],
  );

  const queuedCount = useMemo(
    () => state.cases.filter((c) => c.status === "queued").length,
    [state.cases],
  );

  const issueCount = state.failedCount + state.warnedCount;

  const filteredCases = useMemo(() => {
    return state.cases.filter((c) => {
      if (caseFilter === "running") return c.status === "running";
      if (caseFilter === "queued") return c.status === "queued";
      if (caseFilter === "passed") return c.status === "passed";
      if (caseFilter === "issues") {
        return (
          c.status === "failed" ||
          c.status === "error" ||
          c.status === "warning" ||
          c.status === "flaky"
        );
      }
      return true;
    });
  }, [state.cases, caseFilter]);

  const filteredFeed = useMemo<readonly LiveFeedEntry[]>(() => {
    if (feedFilter === "all") return state.feed;
    return state.feed.filter((entry) => entry.kind !== "wire");
  }, [state.feed, feedFilter]);

  useEffect(() => {
    const el = feedBoxRef.current;
    if (!el || !pinnedBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [filteredFeed.length, panelTab]);

  const handleFeedScroll = () => {
    const el = feedBoxRef.current;
    if (!el) return;
    pinnedBottomRef.current =
      el.scrollHeight - el.scrollTop - el.clientHeight < 36;
  };

  const pct =
    state.totalCases > 0
      ? Math.min(
          100,
          Math.round((state.completedCount / state.totalCases) * 100),
        )
      : state.status === "completed"
        ? 100
        : 0;

  const budgetPct =
    state.budgetLimitUsd && state.budgetLimitUsd > 0
      ? Math.min(
          100,
          Math.round((state.estimatedCostUsd / state.budgetLimitUsd) * 100),
        )
      : 0;
  const budgetToneClass =
    budgetPct >= 92 ? "err" : budgetPct >= 75 ? "warn" : "";

  const headerStatusLabel = isRunning
    ? `${t("执行中", "Running")} · ${formatElapsedDuration(elapsedMs)}`
    : state.status === "completed"
      ? `${t("已完成", "Completed")} · ${formatElapsedDuration(elapsedMs)}`
      : state.status === "cancelled"
        ? t("已取消", "Cancelled")
        : state.status === "failed"
          ? t("异常结束", "Failed")
          : t("空闲", "Idle");

  const headerStatusTone = isRunning
    ? "warn"
    : state.status === "completed"
      ? state.failedCount > 0
        ? "warn"
        : "ok"
      : state.status === "failed"
        ? "err"
        : "neutral";

  if (!hasContent) {
    return (
      <section className="card">
        <div className="card-head">
          <div>
            <h2 className="card-title">
              {t("实时执行监控", "Live Execution Monitor")}
            </h2>
            <p className="card-desc">
              {t(
                "启动后实时展示每条用例进度、指纹分层状态、每次请求延迟与预算消耗。",
                "Tracks every case, fingerprint layer, upstream wire latency, and spend in real time.",
              )}
            </p>
          </div>
          <StatusPill label={t("空闲", "Idle")} tone="neutral" />
        </div>

        {streamError && (
          <AlertBanner
            variant="err"
            className="mb-md"
            onDismiss={onDismissError}
          >
            {streamError}
          </AlertBanner>
        )}

        <EmptyState
          icon={<Icons.Activity size={18} />}
          title={t("等待启动审计任务", "Waiting for an audit run")}
          description={t(
            "可先点击「预览计划」核对用例与预算，或直接启动实时审计在此透明追踪每一步。",
            "Preview the planned cases and budget first, or launch now to monitor every probe live.",
          )}
          action={
            onLaunch ? (
              <button
                type="button"
                className="btn btn-primary"
                onClick={onLaunch}
                disabled={isRunning}
              >
                <span>{t("启动实时审计", "Launch Live Audit")}</span>
                <Icons.ArrowRight size={14} />
              </button>
            ) : undefined
          }
        />
      </section>
    );
  }

  return (
    <section className="card live-exec-card">
      <div className="card-head">
        <div className="stack-xs">
          <div className="row row-wrap gap-sm">
            <h2 className="card-title">
              {compact
                ? t("实时取证进度", "Live Forensic Progress")
                : t("实时执行监控", "Live Execution Monitor")}
            </h2>
            {state.runId && <span className="pill mono">{state.runId}</span>}
            {state.testSetName && (
              <span className="pill mono">{state.testSetName}</span>
            )}
          </div>
          <p className="card-desc">
            {state.targetName
              ? t(
                  `目标 ${state.targetName} · 实时追踪每项探针、分层步骤与上游抓包。`,
                  `Target ${state.targetName} · streaming cases, layer steps, and upstream wires.`,
                )
              : t(
                  "正在建立实时 SSE 通道，同步用例执行进度与上游抓包…",
                  "Connecting to live SSE stream for case progress and wire telemetry…",
                )}
          </p>
        </div>

        <div className="row row-wrap gap-xs">
          <span className={`live-badge tone-${headerStatusTone}`}>
            {isRunning && (
              <span className="live-pulse-dot" aria-hidden="true" />
            )}
            <span className="mono">{headerStatusLabel}</span>
          </span>
          {isRunning && onCancel && (
            <button
              type="button"
              className="btn btn-danger btn-sm"
              disabled={cancelling}
              onClick={onCancel}
            >
              {cancelling
                ? t("取消中…", "Cancelling…")
                : t("取消运行", "Cancel")}
            </button>
          )}
          {!isRunning && state.runId && onOpenReport && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => onOpenReport(state.runId!)}
            >
              <span>{t("查看完整报告", "Open Report")}</span>
              <Icons.ArrowRight size={12} />
            </button>
          )}
          {!isRunning && onClear && (
            <button
              type="button"
              className="icon-btn"
              title={t("清空记录", "Clear")}
              aria-label={t("清空记录", "Clear")}
              onClick={onClear}
            >
              <Icons.Refresh size={14} />
            </button>
          )}
        </div>
      </div>

      {streamError && (
        <AlertBanner variant="err" className="mb-md" onDismiss={onDismissError}>
          {streamError}
        </AlertBanner>
      )}

      {/* Dual progress meters: Case completion + Budget/Wire gauge */}
      <div className="live-meters-grid">
        <div className="live-meter-box">
          <div className="row-between gap-sm">
            <span className="live-meter-label">
              {t("用例总进度", "Case Progress")}
            </span>
            <span className="mono text-xs-strong">
              {state.completedCount} / {state.totalCases || "—"}
              {state.totalCases > 0 ? ` (${pct}%)` : ""}
            </span>
          </div>
          <div className="progress-track progress-track-sm">
            <div
              className={`progress-fill ${state.failedCount > 0 && !isRunning ? "live-fill-warn" : ""}`}
              style={{ width: `${pct}%` }}
            />
          </div>
          <div className="live-meter-sub">
            <span className="live-stat ok">
              {t(`通过 ${state.passedCount}`, `${state.passedCount} pass`)}
            </span>
            {state.warnedCount > 0 && (
              <span className="live-stat warn">
                {t(`警告 ${state.warnedCount}`, `${state.warnedCount} warn`)}
              </span>
            )}
            {state.failedCount > 0 && (
              <span className="live-stat err">
                {t(`失败 ${state.failedCount}`, `${state.failedCount} fail`)}
              </span>
            )}
            {runningCases.length > 0 && (
              <span className="live-stat running">
                {t(
                  `运行中 ${runningCases.length}`,
                  `${runningCases.length} active`,
                )}
              </span>
            )}
            {queuedCount > 0 && (
              <span className="live-stat muted">
                {t(`排队 ${queuedCount}`, `${queuedCount} queued`)}
              </span>
            )}
          </div>
        </div>

        <div className="live-meter-box">
          <div className="row-between gap-sm">
            <span className="live-meter-label">
              {t("预算与上游请求", "Spend & Upstream Wires")}
            </span>
            <span className="mono text-xs-strong">
              ${state.estimatedCostUsd.toFixed(4)}
              {state.budgetLimitUsd !== null
                ? ` / $${state.budgetLimitUsd.toFixed(2)}`
                : ""}
            </span>
          </div>
          <div className="progress-track progress-track-sm">
            <div
              className={`progress-fill ${budgetToneClass ? `live-fill-${budgetToneClass}` : "muted"}`}
              style={{ width: `${budgetPct}%` }}
            />
          </div>
          <div className="live-meter-sub">
            <span className="mono">
              {formatCompactTokens(state.totalTokens)} {t("token", "tokens")}
            </span>
            <span className="mono">
              {t(`${state.wireCount} 次请求`, `${state.wireCount} wires`)}
            </span>
            {state.errorWireCount > 0 && (
              <span className="live-stat err mono">
                {t(
                  `${state.errorWireCount} 次异常`,
                  `${state.errorWireCount} err`,
                )}
              </span>
            )}
          </div>
        </div>
      </div>

      {/* Active Spotlight: What is running RIGHT NOW */}
      {runningCases.length > 0 && (
        <div className="live-spotlight-group">
          <div className="live-section-label">
            <span className="live-pulse-dot" aria-hidden="true" />
            <span>
              {t(
                `正在执行（${runningCases.length} 项并发）`,
                `Executing Now (${runningCases.length} active)`,
              )}
            </span>
          </div>
          <div className="stack-sm">
            {runningCases.map((c) => {
              const caseElapsed = c.startedAtMs
                ? Math.max(0, nowMs - c.startedAtMs)
                : 0;
              const stepPct =
                c.totalSteps && c.totalSteps > 0
                  ? Math.min(
                      100,
                      Math.round((c.completedSteps / c.totalSteps) * 100),
                    )
                  : null;
              return (
                <div key={c.caseId} className="live-active-card">
                  <div className="row-between row-wrap gap-sm">
                    <div className="row row-wrap gap-xs">
                      <span className="pill">
                        {formatProtocolLabel(c.protocol, locale)}
                      </span>
                      <span className="pill">
                        {formatSuite(c.suiteId, locale)}
                      </span>
                      <strong className="live-active-title">
                        {c.title || c.caseId}
                      </strong>
                    </div>
                    <span className="mono text-xs muted">
                      {t("已耗时", "Elapsed")}{" "}
                      {formatElapsedDuration(caseElapsed)}
                    </span>
                  </div>

                  {c.totalSteps && c.totalSteps > 1 && (
                    <div className="live-step-row">
                      <span className="mono text-xs">
                        {t(
                          `阶段 ${Math.min(c.completedSteps, c.totalSteps)}/${c.totalSteps}`,
                          `Step ${Math.min(c.completedSteps, c.totalSteps)}/${c.totalSteps}`,
                        )}
                      </span>
                      <div
                        className="progress-track progress-track-sm"
                        style={{ flex: 1, maxWidth: 160 }}
                      >
                        <div
                          className="progress-fill"
                          style={{ width: `${stepPct ?? 0}%` }}
                        />
                      </div>
                      {c.latestStep && (
                        <span className="live-step-summary truncate">
                          {localizeStepSummary(c.latestStep.summary, locale)}
                        </span>
                      )}
                    </div>
                  )}

                  {c.latestStep && (!c.totalSteps || c.totalSteps <= 1) && (
                    <div className="live-step-row">
                      <span className="live-step-summary truncate">
                        {localizeStepSummary(c.latestStep.summary, locale)}
                      </span>
                    </div>
                  )}

                  <div className="live-wire-pulse mono">
                    {c.lastWire ? (
                      <>
                        <span className="muted">
                          {t(
                            `最近请求 #${c.wireCount}`,
                            `Wire #${c.wireCount}`,
                          )}
                        </span>
                        <span>{formatWireInlineMeta(c.lastWire, locale)}</span>
                      </>
                    ) : (
                      <span className="muted">
                        {t(
                          "已发出首条上游请求，等待模型响应…",
                          "Request dispatched, awaiting upstream response…",
                        )}
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Interactive Tabs: Case Checklist vs Structured Event Stream */}
      <div className="live-tabs-bar">
        <div className="segmented segmented-sm" role="tablist">
          {!compact && (
            <button
              type="button"
              role="tab"
              aria-selected={panelTab === "cases"}
              className={`segmented-btn ${panelTab === "cases" ? "active" : ""}`}
              onClick={() => setPanelTab("cases")}
            >
              {t(
                `用例进度 (${state.completedCount}/${state.totalCases || state.cases.length})`,
                `Cases (${state.completedCount}/${state.totalCases || state.cases.length})`,
              )}
            </button>
          )}
          <button
            type="button"
            role="tab"
            aria-selected={panelTab === "feed" || compact}
            className={`segmented-btn ${panelTab === "feed" || compact ? "active" : ""}`}
            onClick={() => setPanelTab("feed")}
          >
            {t(
              `实时事件流 (${state.feed.length})`,
              `Live Stream (${state.feed.length})`,
            )}
          </button>
        </div>

        {panelTab === "cases" && !compact ? (
          <div className="chip-group m-0">
            {(
              [
                [
                  "all",
                  t(`全部 ${state.cases.length}`, `All ${state.cases.length}`),
                ],
                [
                  "running",
                  t(
                    `进行中 ${runningCases.length}`,
                    `Active ${runningCases.length}`,
                  ),
                ],
                ["issues", t(`异常 ${issueCount}`, `Issues ${issueCount}`)],
                [
                  "passed",
                  t(`通过 ${state.passedCount}`, `Pass ${state.passedCount}`),
                ],
                ["queued", t(`排队 ${queuedCount}`, `Queued ${queuedCount}`)],
              ] as [CaseFilter, string][]
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                className={`chip ${caseFilter === id ? "selected" : ""}`}
                onClick={() => setCaseFilter(id)}
              >
                {label}
              </button>
            ))}
          </div>
        ) : (
          <div className="segmented segmented-sm">
            <button
              type="button"
              className={`segmented-btn ${feedFilter === "milestones" ? "active" : ""}`}
              onClick={() => setFeedFilter("milestones")}
            >
              {t("重要节点", "Milestones")}
            </button>
            <button
              type="button"
              className={`segmented-btn ${feedFilter === "all" ? "active" : ""}`}
              onClick={() => setFeedFilter("all")}
            >
              {t(
                `全部请求 (${state.wireCount})`,
                `All Wires (${state.wireCount})`,
              )}
            </button>
          </div>
        )}
      </div>

      {/* Tab Body */}
      {panelTab === "cases" && !compact ? (
        <div className="live-case-list">
          {filteredCases.length === 0 ? (
            <div className="muted text-center p-md text-xs">
              {state.cases.length === 0
                ? t("等待服务端推送用例清单…", "Waiting for planned case list…")
                : t("当前筛选下暂无用例。", "No cases match this filter.")}
            </div>
          ) : (
            filteredCases.map((c) => {
              const expanded = expandedCaseId === c.caseId;
              const dot = statusDotTone(c.status);
              const canExpand =
                c.steps.length > 0 ||
                Boolean(c.keyFinding) ||
                Boolean(c.lastWire);
              return (
                <div
                  key={c.caseId}
                  className={`live-case-row status-${c.status}${expanded ? " expanded" : ""}`}
                >
                  <button
                    type="button"
                    className="live-case-row-btn"
                    onClick={() =>
                      canExpand && setExpandedCaseId(expanded ? null : c.caseId)
                    }
                    aria-expanded={canExpand ? expanded : undefined}
                  >
                    <span
                      className={`live-dot tone-${dot}`}
                      aria-hidden="true"
                    />
                    <div className="live-case-main">
                      <div className="live-case-head">
                        <span className="live-case-title">
                          {c.title || c.caseId}
                        </span>
                        <span className="pill">
                          {formatProtocolLabel(c.protocol, locale)}
                        </span>
                        <span className="pill">
                          {formatSuite(c.suiteId, locale)}
                        </span>
                      </div>
                      {c.keyFinding && (
                        <div
                          className={`live-case-finding tone-${dot === "err" ? "err" : dot === "warn" ? "warn" : "neutral"}`}
                        >
                          {c.keyFinding}
                        </div>
                      )}
                      {!c.keyFinding &&
                        c.status === "running" &&
                        c.latestStep && (
                          <div className="live-case-finding tone-neutral">
                            {localizeStepSummary(c.latestStep.summary, locale)}
                          </div>
                        )}
                    </div>
                    <div className="live-case-metrics mono">
                      {c.totalSteps &&
                        c.totalSteps > 1 &&
                        c.completedSteps > 0 && (
                          <span className="pill mono">
                            {Math.min(c.completedSteps, c.totalSteps)}/
                            {c.totalSteps}
                          </span>
                        )}
                      {c.wireCount > 0 && (
                        <span className="muted text-xs">
                          {c.wireCount}
                          {t("req", " req")}
                        </span>
                      )}
                      <span className="text-xs">
                        {c.durationMs !== undefined
                          ? formatElapsedDuration(c.durationMs)
                          : c.status === "running" && c.startedAtMs
                            ? formatElapsedDuration(
                                Math.max(0, nowMs - c.startedAtMs),
                              )
                            : c.status === "queued"
                              ? t("排队中", "Queued")
                              : "—"}
                      </span>
                      <StatusPill
                        label={
                          c.status === "queued"
                            ? t("排队", "Queued")
                            : c.status === "running"
                              ? t("运行中", "Running")
                              : formatStatus(c.status, locale)
                        }
                        tone={
                          c.status === "queued"
                            ? "neutral"
                            : c.status === "running"
                              ? "warn"
                              : toneForStatus(c.status)
                        }
                      />
                    </div>
                  </button>

                  {expanded && (
                    <div className="live-case-drawer">
                      <div className="row-between row-wrap gap-xs text-xs muted mono">
                        <span>{c.caseId}</span>
                        <span>
                          {c.model} · {c.driver}
                          {c.ttftMs !== undefined
                            ? ` · TTFT ${Math.round(c.ttftMs)}ms`
                            : ""}
                          {c.tps !== undefined ? ` · ${c.tps} TPS` : ""}
                        </span>
                      </div>
                      {c.steps.length > 0 && (
                        <ol className="live-step-timeline">
                          {c.steps.map((s, idx) => (
                            <li key={`${s.stepIndex}-${idx}`}>
                              <span className="mono muted">
                                {s.stepIndex + 1}/{s.totalSteps}
                              </span>
                              <span>
                                {localizeStepSummary(s.summary, locale)}
                              </span>
                              {s.durationMs > 0 && (
                                <span className="mono muted">
                                  {formatElapsedDuration(s.durationMs)}
                                </span>
                              )}
                            </li>
                          ))}
                        </ol>
                      )}
                      {c.lastWire && (
                        <div className="live-drawer-wire mono">
                          <span className="muted">
                            {t("最近上游抓包：", "Latest wire: ")}
                          </span>
                          {formatWireInlineMeta(c.lastWire, locale)}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      ) : (
        <div
          ref={feedBoxRef}
          onScroll={handleFeedScroll}
          className={`live-feed-box${compact ? " compact" : ""}`}
        >
          {filteredFeed.length === 0 ? (
            <div className="muted text-xs">
              {t("等待实时事件到达…", "Waiting for live events…")}
            </div>
          ) : (
            filteredFeed.map((entry) => (
              <div
                key={entry.seq}
                className={`live-feed-line kind-${entry.kind} tone-${entry.tone}`}
              >
                <span className="live-feed-time">
                  {formatClockTime(entry.timestamp)}
                </span>
                <span className="live-feed-text">
                  {formatLiveRunEvent(entry.event, locale)}
                </span>
              </div>
            ))
          )}
        </div>
      )}
    </section>
  );
}

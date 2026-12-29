import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  ALL_PROTOCOLS,
  type ProtocolId,
  type TargetSummary,
} from "@llmcheck/spec";
import type { CalibrationJobRecord } from "../../api/detector.ts";
import { api } from "../../api/index.ts";
import {
  formatDateTime,
  formatProtocolLabel,
  useI18n,
} from "../../shared/i18n/index.tsx";
import { formatElapsedDuration } from "../../shared/live/liveRunState.ts";
import {
  Icons,
  ModelDiscoveryPicker,
  PillSwitch,
  resolveSelectedTargetName,
  StatusPill,
  TargetEndpointFields,
} from "../../shared/ui/index.ts";
import { toErrorMessage } from "../../shared/utils/errors.ts";
import { formatCalibrationStageLabel } from "./calibrationHistory.ts";

interface CalibrateBaselineCardProps {
  targets: TargetSummary[];
  onCalibrated: (message: string) => void;
  onError: (message: string | null) => void;
}

function upsertJob(
  list: readonly CalibrationJobRecord[],
  job: CalibrationJobRecord,
): CalibrationJobRecord[] {
  return [job, ...list.filter((item) => item.id !== job.id)].sort((a, b) =>
    b.createdAt.localeCompare(a.createdAt),
  );
}

export function CalibrateBaselineCard({
  targets,
  onCalibrated,
  onError,
}: CalibrateBaselineCardProps) {
  const { locale, t } = useI18n();
  const [calTarget, setCalTarget] = useState(targets[0]?.name ?? "");
  const [calBaseUrl, setCalBaseUrl] = useState("");
  const [calApiKey, setCalApiKey] = useState("");
  const [calProtocol, setCalProtocol] = useState<ProtocolId>("openai-chat");
  const [calModel, setCalModel] = useState("");
  const [calFamily, setCalFamily] = useState("claude");
  const [calSamples, setCalSamples] = useState(8);
  const [calLogprobs, setCalLogprobs] = useState(true);
  const [calBehavioral, setCalBehavioral] = useState(true);
  const [calQuant, setCalQuant] = useState(true);
  const [starting, setStarting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [activeJob, setActiveJob] = useState<CalibrationJobRecord | null>(null);
  const [jobs, setJobs] = useState<CalibrationJobRecord[]>([]);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [expandedJobId, setExpandedJobId] = useState<string | null>(null);

  const unsubRef = useRef<(() => void) | null>(null);
  const onCalibratedRef = useRef(onCalibrated);
  const onErrorRef = useRef(onError);
  const tRef = useRef(t);
  onCalibratedRef.current = onCalibrated;
  onErrorRef.current = onError;
  tRef.current = t;

  const isRunning = activeJob?.status === "running";

  const attachToJob = useCallback((job: CalibrationJobRecord) => {
    unsubRef.current?.();
    unsubRef.current = null;
    setActiveJob(job);
    setJobs((prev) => upsertJob(prev, job));

    if (job.status !== "running") return;

    unsubRef.current = api.subscribeCalibrationJob(
      job.id,
      (ev) => {
        if (!ev || !ev.job) {
          unsubRef.current?.();
          unsubRef.current = null;
          setCancelling(false);
          return;
        }
        if (ev.type === "snapshot" || ev.type === "progress") {
          setActiveJob(ev.job);
          setJobs((prev) => upsertJob(prev, ev.job));
          return;
        }
        unsubRef.current?.();
        unsubRef.current = null;
        setCancelling(false);
        setActiveJob(ev.job);
        setJobs((prev) => upsertJob(prev, ev.job));
        if (ev.type === "completed") {
          onCalibratedRef.current(
            tRef.current(
              `已完成 ${ev.job.modelId} 的官方 v2 指纹基线校准（成功 ${ev.job.okProbes}/${ev.job.completedProbes} 探针，已置顶写入下方注册表）。`,
              `Calibrated official v2 profile for ${ev.job.modelId} (${ev.job.okProbes}/${ev.job.completedProbes} probes succeeded).`,
            ),
          );
        } else if (ev.type === "error") {
          onErrorRef.current(ev.message);
        }
      },
      () => {
        unsubRef.current = null;
      },
      (err) => {
        unsubRef.current = null;
        onErrorRef.current(toErrorMessage(err));
      },
    );
  }, []);

  // On mount / page refresh: hydrate server-side calibration history and automatically
  // re-attach to any actively running calibration job without losing progress.
  useEffect(() => {
    const ac = new AbortController();
    void api
      .listCalibrationJobs(ac.signal)
      .then((res) => {
        if (ac.signal.aborted) return;
        setJobs(res.jobs);
        const running = res.jobs.find((j) => j.status === "running");
        if (running) {
          attachToJob(running);
        }
      })
      .catch(() => {
        // ignore initial load abort/errors
      });
    return () => {
      ac.abort();
      unsubRef.current?.();
      unsubRef.current = null;
    };
  }, [attachToJob]);

  useEffect(() => {
    if (!isRunning) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [isRunning]);

  const effectiveTargetName = resolveSelectedTargetName(calTarget, targets);
  const hasEndpoint =
    Boolean(effectiveTargetName) ||
    (Boolean(calBaseUrl.trim()) && Boolean(calApiKey.trim()));

  const handleCancel = async () => {
    if (!activeJob || activeJob.status !== "running") return;
    setCancelling(true);
    try {
      const res = await api.cancelCalibrationJob(activeJob.id);
      setActiveJob(res.job);
      setJobs((prev) => upsertJob(prev, res.job));
    } catch (err) {
      setCancelling(false);
      onError(toErrorMessage(err));
    }
  };

  const handleCalibrate = async () => {
    onError(null);
    const trimmedModel = calModel.trim();
    const trimmedFamily = calFamily.trim() || "custom";
    if (!hasEndpoint || !trimmedModel) {
      onError(
        t(
          "请选择已保存的官方目标或填写 Base URL 与 API Key，并填写模型 ID。",
          "Select a saved target or enter Base URL & API Key, plus a model ID to calibrate.",
        ),
      );
      return;
    }

    setStarting(true);
    setCancelling(false);
    try {
      const { job } = await api.startCalibrationJob({
        targetName: effectiveTargetName || undefined,
        baseUrl: !effectiveTargetName ? calBaseUrl.trim() : undefined,
        apiKey: !effectiveTargetName ? calApiKey.trim() : undefined,
        protocol: calProtocol,
        modelId: trimmedModel,
        family: trimmedFamily,
        samplesPerCell: calSamples,
        includeLogprobs: calLogprobs,
        includeBehavioral: calBehavioral,
        includeQuantization: calQuant,
      });
      setCalModel("");
      attachToJob(job);
    } catch (err) {
      onError(toErrorMessage(err));
    } finally {
      setStarting(false);
    }
  };

  const handleDeleteHistory = async (id: string) => {
    try {
      await api.deleteCalibrationJob(id);
      setJobs((prev) => prev.filter((j) => j.id !== id));
      if (expandedJobId === id) setExpandedJobId(null);
      if (activeJob?.id === id && activeJob.status !== "running") {
        setActiveJob(null);
      }
    } catch (err) {
      onError(toErrorMessage(err));
    }
  };

  const handleClearHistory = async () => {
    try {
      await api.clearCalibrationJobs();
      setJobs((prev) => prev.filter((j) => j.status === "running"));
      setExpandedJobId(null);
      if (activeJob && activeJob.status !== "running") {
        setActiveJob(null);
      }
    } catch (err) {
      onError(toErrorMessage(err));
    }
  };

  const activeElapsedMs = (() => {
    if (!activeJob) return 0;
    if (activeJob.status === "running") {
      const startMs = Date.parse(activeJob.startedAt);
      return Number.isFinite(startMs)
        ? Math.max(activeJob.durationMs, nowMs - startMs)
        : activeJob.durationMs;
    }
    return activeJob.durationMs;
  })();

  const activePct =
    activeJob && activeJob.totalProbes > 0
      ? Math.min(
          100,
          Math.round((activeJob.completedProbes / activeJob.totalProbes) * 100),
        )
      : activeJob?.status === "completed"
        ? 100
        : 0;

  const historyJobs = jobs.filter((j) => j.status !== "running");

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2 className="card-title">
            {t("官方 v2 指纹基线校准", "Calibrate Official v2 Baseline")}
          </h2>
          <p className="card-desc">
            {t(
              "后台独立执行官方 API 校准（刷新页面不中断、自动续接进度），并持久化留存每次校准记录。",
              "Runs as a detached server job (survives page refreshes with automatic re-attach) and persists calibration history.",
            )}
          </p>
        </div>
        {isRunning && (
          <span className="live-badge tone-warn">
            <span className="live-pulse-dot" aria-hidden="true" />
            <span className="mono">
              {t("后台校准中", "Calibrating")} ·{" "}
              {formatElapsedDuration(activeElapsedMs)}
            </span>
          </span>
        )}
      </div>

      <TargetEndpointFields
        targets={targets}
        targetName={calTarget}
        onTargetNameChange={setCalTarget}
        baseUrl={calBaseUrl}
        onBaseUrlChange={setCalBaseUrl}
        apiKey={calApiKey}
        onApiKeyChange={setCalApiKey}
        targetLabel={t("官方目标", "Official Target")}
        baseUrlLabel={t("官方 Base URL", "Official Base URL")}
        apiKeyLabel="API Key"
        rightSlot={
          <label className="field">
            {t("协议", "Protocol")}
            <select
              value={calProtocol}
              onChange={(e) => setCalProtocol(e.target.value as ProtocolId)}
            >
              {ALL_PROTOCOLS.map((p) => (
                <option key={p} value={p}>
                  {formatProtocolLabel(p, locale)}
                </option>
              ))}
            </select>
          </label>
        }
      />

      <ModelDiscoveryPicker
        targetName={effectiveTargetName}
        baseUrl={!effectiveTargetName ? calBaseUrl : ""}
        apiKey={!effectiveTargetName ? calApiKey : ""}
        protocol={calProtocol}
        mode="single"
        compact
        selectedModels={calModel.trim() ? [calModel.trim()] : []}
        onSelectSingle={setCalModel}
      />

      <div className="field-row-3 mt-md">
        <label className="field">
          {t("模型 ID", "Model ID")}
          <input
            type="text"
            className="mono"
            placeholder="claude-opus-4-6"
            value={calModel}
            onChange={(e) => setCalModel(e.target.value)}
          />
        </label>
        <label className="field">
          {t("模型家族", "Family")}
          <input
            type="text"
            className="mono"
            placeholder="claude"
            value={calFamily}
            onChange={(e) => setCalFamily(e.target.value)}
          />
        </label>
        <label className="field">
          {t("每探针采样数", "Samples / Cell")}
          <input
            type="number"
            min={3}
            max={50}
            value={calSamples}
            onChange={(e) => setCalSamples(Number(e.target.value))}
          />
        </label>
      </div>

      <div className="row row-wrap gap-lg mt-xs">
        <PillSwitch
          checked={calLogprobs}
          onChange={setCalLogprobs}
          label={t("Logprob 先验", "Logprob Priors")}
        />
        <PillSwitch
          checked={calBehavioral}
          onChange={setCalBehavioral}
          label={t("行为特征向量", "Behavioral Vector")}
        />
        <PillSwitch
          checked={calQuant}
          onChange={setCalQuant}
          label={t("量化一致性基线", "Quantization Baseline")}
        />
      </div>

      <div className="btn-row">
        <button
          type="button"
          className="btn btn-primary"
          disabled={starting || isRunning || !hasEndpoint || !calModel.trim()}
          onClick={() => void handleCalibrate()}
        >
          <span>
            {starting
              ? t("启动中…", "Starting…")
              : isRunning
                ? t("后台校准中…", "Calibrating…")
                : t("开始官方校准", "Calibrate Official Profile")}
          </span>
          {!starting && !isRunning && <Icons.ArrowRight size={14} />}
        </button>
        {isRunning && (
          <button
            type="button"
            className="btn btn-danger"
            disabled={cancelling}
            onClick={() => void handleCancel()}
          >
            {cancelling ? t("取消中…", "Cancelling…") : t("取消校准", "Cancel")}
          </button>
        )}
        {!starting && !isRunning && (!hasEndpoint || !calModel.trim()) && (
          <span className="form-hint-inline warn">
            {!hasEndpoint
              ? t(
                  "请选择官方目标，或补全 Base URL 与 API Key",
                  "Select an official target or enter Base URL & API Key",
                )
              : t("请填写待校准的模型 ID", "Enter a model ID to calibrate")}
          </span>
        )}
      </div>

      {/* Live 6-stage calibration progress panel (survives page reload!) */}
      {activeJob && (
        <div className="cal-progress-panel mt-md">
          <div className="row-between row-wrap gap-sm">
            <div className="row row-wrap gap-xs">
              <strong className="mono text-sm">{activeJob.modelId}</strong>
              <span className="pill mono">{activeJob.id}</span>
              <span className="pill">
                {formatProtocolLabel(activeJob.protocol, locale)}
              </span>
              <span className="muted text-xs mono">
                {activeJob.endpointLabel}
              </span>
            </div>
            <div className="row gap-xs">
              <StatusPill
                label={
                  activeJob.status === "running"
                    ? `${t("后台执行中", "Running")} · ${formatElapsedDuration(activeElapsedMs)}`
                    : activeJob.status === "completed"
                      ? `${t("校准完成", "Completed")} · ${formatElapsedDuration(activeElapsedMs)}`
                      : activeJob.status === "cancelled"
                        ? t("已取消", "Cancelled")
                        : t("校准失败", "Failed")
                }
                tone={
                  activeJob.status === "completed"
                    ? "ok"
                    : activeJob.status === "running"
                      ? "warn"
                      : activeJob.status === "failed"
                        ? "err"
                        : "neutral"
                }
                mono
              />
              {!isRunning && (
                <button
                  type="button"
                  className="icon-btn"
                  title={t("收起本次进度", "Dismiss progress")}
                  aria-label={t("收起本次进度", "Dismiss progress")}
                  onClick={() => setActiveJob(null)}
                >
                  <Icons.X size={13} />
                </button>
              )}
            </div>
          </div>

          <div className="row-between gap-sm text-xs">
            <span className="muted">
              {t("探针进度", "Probe Progress")}{" "}
              <strong className="mono">
                {activeJob.completedProbes} / {activeJob.totalProbes || "—"} (
                {activePct}%)
              </strong>
            </span>
            <span className="mono muted">
              {t(`成功 ${activeJob.okProbes}`, `${activeJob.okProbes} ok`)}
              {activeJob.failedProbes > 0
                ? t(
                    ` · 失败 ${activeJob.failedProbes}`,
                    ` · ${activeJob.failedProbes} fail`,
                  )
                : ""}
              {activeJob.lastStatusCode !== undefined
                ? ` · HTTP ${activeJob.lastStatusCode}`
                : ""}
              {activeJob.lastDurationMs !== undefined
                ? ` (${formatElapsedDuration(activeJob.lastDurationMs)})`
                : ""}
            </span>
          </div>

          <div className="progress-track progress-track-sm">
            <div
              className={`progress-fill ${
                activeJob.status === "failed"
                  ? "live-fill-err"
                  : activeJob.status === "cancelled"
                    ? "muted"
                    : ""
              }`}
              style={{ width: `${activePct}%` }}
            />
          </div>

          <ol className="cal-stage-list">
            {activeJob.stages.map((st, idx) => {
              const dotTone =
                st.status === "running"
                  ? "running"
                  : st.status === "completed"
                    ? "ok"
                    : "neutral";
              return (
                <li
                  key={st.stage}
                  className={`cal-stage-item status-${st.status}`}
                >
                  <span
                    className={`live-dot tone-${dotTone}`}
                    aria-hidden="true"
                  />
                  <span className="cal-stage-name">
                    {idx + 1}. {formatCalibrationStageLabel(st.stage, locale)}
                  </span>
                  <span className="cal-stage-msg truncate">
                    {st.message ||
                      (st.status === "pending" ? t("等待中", "Pending") : "—")}
                  </span>
                </li>
              );
            })}
          </ol>

          {activeJob.signals.length > 0 && (
            <div className="row row-wrap gap-xs text-xs">
              <span className="muted">{t("已采集信号：", "Captured:")}</span>
              {activeJob.signals.map((sig) => (
                <span key={sig} className="pill mono">
                  {sig}
                </span>
              ))}
            </div>
          )}

          {activeJob.errorMessage && (
            <div className="text-xs" style={{ color: "var(--err-ink)" }}>
              {activeJob.errorMessage}
            </div>
          )}
        </div>
      )}

      {/* Server-Persisted Calibration History */}
      <div className="cal-history-section mt-md">
        <div className="row-between gap-sm mb-xs">
          <div className="row gap-xs">
            <strong className="text-sm">
              {t(
                `校准历史记录 (${historyJobs.length})`,
                `Calibration History (${historyJobs.length})`,
              )}
            </strong>
            <span className="muted text-xs">
              {t(
                "服务端持久化保存，刷新或重开页面不丢失",
                "Persisted on server across refreshes",
              )}
            </span>
          </div>
          {historyJobs.length > 0 && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => void handleClearHistory()}
            >
              {t("清空记录", "Clear")}
            </button>
          )}
        </div>

        {historyJobs.length === 0 ? (
          <div className="cal-history-empty muted text-xs">
            {t(
              "尚无已完成的历史记录。启动校准后任务在服务端独立运行，刷新页面自动续接，完成后自动归档于此。",
              "No completed calibrations yet. Jobs run detached on the server, auto-reattach across refreshes, and archive here.",
            )}
          </div>
        ) : (
          <div className="cal-history-list">
            {historyJobs.map((item) => {
              const expanded = expandedJobId === item.id;
              return (
                <div key={item.id} className="cal-history-item">
                  <div className="cal-history-row">
                    <button
                      type="button"
                      className="cal-history-toggle"
                      onClick={() =>
                        setExpandedJobId(expanded ? null : item.id)
                      }
                      aria-expanded={expanded}
                    >
                      <div className="row row-wrap gap-xs">
                        <strong className="mono text-sm">{item.modelId}</strong>
                        <StatusPill
                          label={
                            item.status === "completed"
                              ? t("校准完成", "Done")
                              : item.status === "cancelled"
                                ? t("已取消", "Cancelled")
                                : t("失败", "Failed")
                          }
                          tone={
                            item.status === "completed"
                              ? "ok"
                              : item.status === "failed"
                                ? "err"
                                : "neutral"
                          }
                        />
                        {item.signals.length > 0 && (
                          <span className="pill mono">
                            {item.signals.join(" · ")}
                          </span>
                        )}
                      </div>
                      <div className="muted text-xs mt-xs">
                        {formatDateTime(item.createdAt, locale)} ·{" "}
                        <span className="mono">{item.endpointLabel}</span> ·{" "}
                        {formatProtocolLabel(item.protocol, locale)} ·{" "}
                        <span className="mono">
                          {item.okProbes}/
                          {item.completedProbes || item.totalProbes}{" "}
                          {t("探针", "probes")} ·{" "}
                          {formatElapsedDuration(item.durationMs)}
                        </span>
                      </div>
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      title={t("删除此记录", "Remove record")}
                      aria-label={t("删除此记录", "Remove record")}
                      onClick={() => void handleDeleteHistory(item.id)}
                    >
                      <Icons.X size={13} />
                    </button>
                  </div>

                  {expanded && (
                    <div className="cal-history-drawer">
                      {item.errorMessage && (
                        <div
                          className="text-xs mb-xs"
                          style={{ color: "var(--err-ink)" }}
                        >
                          {item.errorMessage}
                        </div>
                      )}
                      <ol className="cal-stage-list">
                        {item.stages.map((st, idx) => (
                          <li
                            key={st.stage}
                            className={`cal-stage-item status-${st.status}`}
                          >
                            <span
                              className={`live-dot tone-${
                                st.status === "completed" ? "ok" : "neutral"
                              }`}
                              aria-hidden="true"
                            />
                            <span className="cal-stage-name">
                              {idx + 1}.{" "}
                              {formatCalibrationStageLabel(st.stage, locale)}
                            </span>
                            <span className="cal-stage-msg">
                              {st.message || "—"}
                            </span>
                          </li>
                        ))}
                      </ol>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}

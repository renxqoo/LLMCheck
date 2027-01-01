import React, { useEffect, useRef, useState } from "react";
import {
  ALL_PROTOCOLS,
  type CalibrateInput,
  type ProtocolId,
  type TargetSummary,
} from "@llmcheck/spec";
import type { CalibrationJobRecord } from "../../api/detector.ts";
import { ApiError, api } from "../../api/index.ts";
import {
  formatDateTime,
  formatProtocolLabel,
  useI18n,
} from "../../shared/i18n/index.tsx";
import { formatElapsedDuration } from "../../shared/live/liveRunState.ts";
import {
  AlertBanner,
  defaultModelFamily,
  Icons,
  ModelDiscoveryPicker,
  PillSwitch,
  StatusPill,
  TargetEndpointFields,
} from "../../shared/ui/index.ts";
import { parseCsvModels } from "../../shared/utils/collections.ts";
import { runModelBatch } from "../../shared/utils/modelBatch.ts";
import { useConcurrency } from "../../shared/ui/ConcurrencyField.tsx";
import {
  buildRunConnection,
  isRunConflict,
} from "../../shared/utils/runConnection.ts";
import { toErrorMessage } from "../../shared/utils/errors.ts";
import { formatCalibrationStageLabel } from "./calibrationHistory.ts";

interface CalibrateBaselineCardProps {
  targets: TargetSummary[];
  onCalibrated: (message: string) => void;
  onRefreshTargets?: () => void;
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

// The server holds a slot until a background job finishes, not just until
// POST returns 202. Keep each worker busy for that same lifetime.
export async function runCalibrationBatch(
  models: readonly string[],
  options: Omit<CalibrateInput, "modelId">,
  { signal, concurrency }: { signal: AbortSignal; concurrency: number },
  onStarted: (job: CalibrationJobRecord) => Promise<void>,
  onRejected: (model: string, error: unknown) => void,
) {
  await runModelBatch(
    models,
    async (modelId) => {
      const { job } = await api.startCalibrationJob(
        {
          ...options,
          modelId,
          family: options.family.trim() || defaultModelFamily(modelId),
        },
        signal,
      );
      if (!signal.aborted) await onStarted(job);
    },
    (model, result) => {
      if (result.status === "rejected") onRejected(model, result.reason);
    },
    { signal, concurrency },
  );
}

export function CalibrateBaselineCard({
  targets,
  onRefreshTargets,
  onCalibrated,
  onError,
}: CalibrateBaselineCardProps) {
  const { locale, t } = useI18n();
  const [calTarget, setCalTarget] = useState(targets[0]?.name ?? "");
  const [calBaseUrl, setCalBaseUrl] = useState("");
  const [calApiKey, setCalApiKey] = useState("");
  const [calProtocol, setCalProtocol] = useState<ProtocolId>("openai-chat");
  const [calModel, setCalModel] = useState("");
  const [calFamily, setCalFamily] = useState("");
  const [calSamples, setCalSamples] = useState(8);
  const [calLogprobs, setCalLogprobs] = useState(true);
  const [calBehavioral, setCalBehavioral] = useState(true);
  const [calQuant, setCalQuant] = useState(true);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(0);
  const [startErrors, setStartErrors] = useState<string[]>([]);
  const [jobs, setJobs] = useState<CalibrationJobRecord[]>([]);
  const [expandedJobId, setExpandedJobId] = useState<string | null>(null);
  const batch = useRef<{
    controller: AbortController;
    concurrency: number;
  } | null>(null);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const releases = useRef(new Map<string, () => void>());
  const running = jobs.filter((job) => job.status === "running");
  const historyJobs = jobs.filter((job) => job.status !== "running");
  const models = parseCsvModels(calModel);
  const busy = pending > 0 || running.length > 0;
  const { concurrency, field } = useConcurrency({
    scope: "operations",
    disabled: busy,
  });

  useEffect(() => {
    const activeWorkers = releases.current;
    const ac = new AbortController();
    void api
      .listCalibrationJobs(ac.signal)
      .then(({ jobs }) => {
        if (!ac.signal.aborted) setJobs(jobs);
      })
      .catch((error) => {
        if (!ac.signal.aborted) setStartErrors([toErrorMessage(error)]);
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoading(false);
      });
    return () => {
      ac.abort();
      batch.current?.controller.abort();
      for (const release of activeWorkers.values()) release();
      activeWorkers.clear();
    };
  }, []);

  const selectedTarget =
    targets.find((target) => target.name === calTarget) ?? null;
  const hasEndpoint = calTarget
    ? Boolean(selectedTarget)
    : Boolean(calBaseUrl.trim() && calApiKey.trim());

  const removeJob = (id: string) => {
    setJobs((prev) => prev.filter((job) => job.id !== id));
    setExpandedJobId((prev) => (prev === id ? null : prev));
  };

  const handleFinished = (id: string, job: CalibrationJobRecord | null) => {
    releases.current.get(id)?.();
    releases.current.delete(id);
    if (!job) {
      removeJob(id);
      onError(t("校准任务已不存在。", "The calibration job no longer exists."));
      return;
    }
    setJobs((prev) => upsertJob(prev, job));
    if (job.status === "completed") {
      onCalibrated(
        t(
          `已完成 ${job.modelId} 的基线校准，${job.okProbes}/${job.completedProbes} 个探针成功。`,
          `Calibrated ${job.modelId} (${job.okProbes}/${job.completedProbes} probes succeeded).`,
        ),
      );
    } else if (job.status === "failed") {
      onError(
        `${job.modelId} · ${job.errorMessage ?? t("校准失败", "Calibration failed")}`,
      );
    }
  };

  const finishRef = useRef(handleFinished);
  finishRef.current = handleFinished;
  // Keep one live connection even when a batch exceeds the browser's
  // per-origin connection pool. Rejoin only when the set of job IDs changes.
  const runningIds = running
    .map((job) => job.id)
    .sort()
    .join(",");
  useEffect(() => {
    setStreamError(null);
    if (!runningIds) return;
    return api.subscribeCalibrationJob(
      runningIds,
      ({ type, job }) => {
        if (job.status === "running") {
          setJobs((prev) =>
            prev.map((item) => (item.id === job.id ? job : item)),
          );
        } else if (type !== "snapshot") {
          finishRef.current(job.id, job);
        }
      },
      undefined,
      (err, id) => {
        if (
          err instanceof ApiError &&
          err.status === 404 &&
          (id || !runningIds.includes(","))
        )
          finishRef.current(id ?? runningIds, null);
        else setStreamError(toErrorMessage(err));
      },
    );
  }, [runningIds, attempt]);

  const handleCalibrate = async () => {
    if (!hasEndpoint || !models.length || busy || loading) return;
    onError(null);
    setStartErrors([]);
    setPending(models.length);
    const ac = new AbortController();
    batch.current = { controller: ac, concurrency };
    let stale = false;
    await runCalibrationBatch(
      models,
      {
        ...buildRunConnection(
          { targetName: calTarget, baseUrl: calBaseUrl, apiKey: calApiKey },
          selectedTarget,
        ),
        protocol: calProtocol,
        family: calFamily,
        samplesPerCell: calSamples,
        includeLogprobs: calLogprobs,
        includeBehavioral: calBehavioral,
        includeQuantization: calQuant,
      },
      { signal: ac.signal, concurrency },
      async (job) => {
        setPending((count) => count - 1);
        setCalModel((prev) =>
          parseCsvModels(prev)
            .filter((model) => model !== job.modelId)
            .join(", "),
        );
        if (job.status === "running") {
          setJobs((prev) => upsertJob(prev, job));
          await new Promise<void>((resolve) =>
            releases.current.set(job.id, resolve),
          );
        } else {
          handleFinished(job.id, job);
        }
      },
      (model, err) => {
        if (!stale && isRunConflict(err)) {
          stale = true;
          onRefreshTargets?.();
        }
        setPending((count) => count - 1);
        setStartErrors((prev) => [
          ...prev,
          `${model} · ${toErrorMessage(err)}`,
        ]);
      },
    );
  };

  const handleDeleteHistory = async (id: string) => {
    try {
      await api.deleteCalibrationJob(id);
      removeJob(id);
    } catch (err) {
      onError(toErrorMessage(err));
    }
  };

  const handleClearHistory = async () => {
    try {
      await api.clearCalibrationJobs();
      setJobs((prev) => prev.filter((j) => j.status === "running"));
      setExpandedJobId(null);
    } catch (err) {
      onError(toErrorMessage(err));
    }
  };

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2 className="card-title">
            {t("官方 v2 指纹基线校准", "Calibrate Official v2 Baseline")}
          </h2>
          <p className="card-desc">
            {t(
              "每个模型单独校准。已启动的任务可在刷新后恢复，仍有模型待提交时请保持此页面打开。",
              "Started calibration jobs survive page refreshes. Keep this page open until all models are submitted.",
            )}
          </p>
        </div>
      </div>

      <fieldset className="fieldset-clean" disabled={busy}>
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
          targetName={calTarget}
          baseUrl={!calTarget ? calBaseUrl : ""}
          apiKey={!calTarget ? calApiKey : ""}
          protocol={calProtocol}
          disabled={busy}
          selectedModels={models}
          onChange={(items) => setCalModel(items.join(", "))}
        />

        <div className="field-row-3 mt-md">
          <label className="field">
            {t("模型 ID（逗号分隔）", "Model IDs (comma-separated)")}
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
              placeholder={t("自动识别", "Auto-detect")}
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
        {field}
      </fieldset>
      <div className="btn-row">
        <button
          type="button"
          className="btn btn-primary"
          disabled={loading || busy || !hasEndpoint || !models.length}
          onClick={() => void handleCalibrate()}
        >
          <span>
            {loading
              ? t("加载中…", "Loading…")
              : busy
                ? t(
                    `校准中 · ${running.length} 运行，${pending} 待提交`,
                    `Calibrating · ${running.length} running, ${pending} pending`,
                  )
                : t("开始官方校准", "Calibrate Official Profile") +
                  (models.length > 1 ? ` (${models.length})` : "")}
          </span>
          {!busy && <Icons.ArrowRight size={14} />}
        </button>
        {pending > 0 && running.length === batch.current?.concurrency && (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => {
              batch.current?.controller.abort();
              setPending(0);
            }}
          >
            {t("停止排队", "Stop queued jobs")}
          </button>
        )}
        {!busy && (!hasEndpoint || !models.length) && (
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
      {startErrors.length > 0 && (
        <AlertBanner
          className="mt-sm"
          variant="err"
          onDismiss={() => setStartErrors([])}
        >
          {startErrors.map((message) => (
            <div key={message}>{message}</div>
          ))}
        </AlertBanner>
      )}
      {streamError !== null && (
        <AlertBanner
          variant="warn"
          action={
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setAttempt((n) => n + 1)}
            >
              {t("重新连接", "Reconnect")}
            </button>
          }
        >
          {t(
            "校准进度连接已断开，任务可能仍在后台执行。",
            "Progress updates stopped. Calibration may still be running.",
          )}{" "}
          {streamError}
        </AlertBanner>
      )}
      {running.map((job) => (
        <CalibrationProgress
          key={job.id}
          job={job}
          isLive={streamError === null}
          onMissing={() => handleFinished(job.id, null)}
          onError={onError}
        />
      ))}

      {/* Server-Persisted Calibration History */}
      <div className="cal-history-section mt-md">
        <div className="row-between row-wrap gap-sm mb-xs">
          <div className="row row-wrap gap-xs">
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
                <div
                  key={item.id}
                  className="cal-history-item"
                  style={{ overflowWrap: "anywhere" }}
                >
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
                          <span
                            className="pill mono"
                            style={{ whiteSpace: "normal" }}
                          >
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
                      <CalibrationStages job={item} />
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

function CalibrationProgress({
  job,
  isLive,
  onMissing,
  onError,
}: {
  job: CalibrationJobRecord;
  isLive: boolean;
  onMissing: () => void;
  onError: (message: string | null) => void;
}) {
  const { locale, t } = useI18n();
  const [cancelling, setCancelling] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!isLive) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [isLive]);

  const handleCancel = async () => {
    setCancelling(true);
    try {
      // The cancellation acknowledgement can precede the actual slot release.
      // Only the terminal event may start the next queued model.
      await api.cancelCalibrationJob(job.id);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) onMissing();
      else onError(toErrorMessage(err));
      setCancelling(false);
    }
  };
  const elapsed = Math.max(job.durationMs, nowMs - Date.parse(job.startedAt));
  const pct =
    job.totalProbes > 0
      ? Math.min(100, Math.round((job.completedProbes / job.totalProbes) * 100))
      : 0;

  return (
    <div
      className="cal-progress-panel mt-md"
      style={{ overflowWrap: "anywhere" }}
    >
      <div className="row-between row-wrap gap-sm">
        <div className="row row-wrap gap-xs">
          <strong className="mono text-sm">{job.modelId}</strong>
          <StatusPill
            label={
              isLive
                ? `${t("后台执行中", "Running")} · ${formatElapsedDuration(elapsed)}`
                : t("进度已断开", "Disconnected")
            }
            tone="warn"
            mono
          />
        </div>
        <button
          type="button"
          className="btn btn-danger btn-sm"
          disabled={cancelling}
          onClick={() => void handleCancel()}
        >
          {cancelling ? t("取消中…", "Cancelling…") : t("取消校准", "Cancel")}
        </button>
      </div>
      <span className="muted text-xs mono">
        {job.endpointLabel} · {formatProtocolLabel(job.protocol, locale)} ·{" "}
        {job.id}
      </span>
      <div className="row-between row-wrap gap-sm text-xs">
        <span className="muted">
          {t("探针进度", "Probe Progress")}{" "}
          <strong className="mono">
            {job.completedProbes} / {job.totalProbes || "—"} ({pct}%)
          </strong>
        </span>
        <span className="mono muted">
          {t(`成功 ${job.okProbes}`, `${job.okProbes} ok`)}
          {job.failedProbes > 0
            ? t(` · 失败 ${job.failedProbes}`, ` · ${job.failedProbes} fail`)
            : ""}
          {job.lastStatusCode !== undefined
            ? ` · HTTP ${job.lastStatusCode}`
            : ""}
          {job.lastDurationMs !== undefined
            ? ` (${formatElapsedDuration(job.lastDurationMs)})`
            : ""}
        </span>
      </div>

      <div className="progress-track progress-track-sm">
        <div className="progress-fill" style={{ width: `${pct}%` }} />
      </div>

      <CalibrationStages job={job} />
    </div>
  );
}

function CalibrationStages({ job }: { job: CalibrationJobRecord }) {
  const { locale, t } = useI18n();
  return (
    <ol className="cal-stage-list">
      {job.stages.map((st, idx) => {
        const dotTone =
          st.status === "running"
            ? "running"
            : st.status === "completed"
              ? "ok"
              : "neutral";
        return (
          <li key={st.stage} className={`cal-stage-item status-${st.status}`}>
            <span className={`live-dot tone-${dotTone}`} aria-hidden="true" />
            <span className="cal-stage-name">
              {idx + 1}. {formatCalibrationStageLabel(st.stage, locale)}
            </span>
            <span
              className={
                job.status === "running"
                  ? "cal-stage-msg truncate"
                  : "cal-stage-msg"
              }
            >
              {st.message ||
                (st.status === "pending" ? t("等待中", "Pending") : "—")}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

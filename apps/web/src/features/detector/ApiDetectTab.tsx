import { useConcurrency } from "../../shared/ui/ConcurrencyField.tsx";
import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  ALL_PROTOCOLS,
  ContextProfileSchema,
  type ContextProfile,
  type DetectorBankStatus,
  type ProtocolId,
  type RunSummary,
  type SequenceChallengeProtocol,
  type TargetSummary,
} from "@llmcheck/spec";
import { api } from "../../api/index.ts";
import { useRunStream } from "../../hooks/index.ts";
import {
  formatContextProfileLabel,
  getContextDepths,
} from "../../shared/constants/context-depths.ts";
import {
  formatProtocolLabel,
  formatSequenceProtocol,
  formatStatus,
  formatVerdict,
  useI18n,
} from "../../shared/i18n/index.tsx";
import { LiveExecutionPanel } from "../../shared/live/LiveExecutionPanel.tsx";
import {
  Icons,
  ModelDiscoveryPicker,
  StatusPill,
  toneForStatus,
  TargetEndpointFields,
  type AlertVariant,
} from "../../shared/ui/index.ts";
import { parseCsvModels } from "../../shared/utils/collections.ts";
import { formatByteSize } from "../../shared/utils/download.ts";
import { toErrorMessage } from "../../shared/utils/errors.ts";
import {
  buildRunConnection,
  handleRunLaunchError,
} from "../../shared/utils/runConnection.ts";
import { formatForensicEvent } from "./detectorHelpers.ts";
import {
  exportDetectorReport,
  type DetectorHistoryItem,
  type DetectorReportInput,
} from "./detectorHistory.ts";
import { SequenceResultPanel } from "./SequenceResultPanel.tsx";
import { runQuickBatch, isPending, type QuickResult } from "./quickBatch.ts";

interface ApiDetectTabProps {
  targets: TargetSummary[];
  onRefreshTargets: () => void;
  bankStatus: DetectorBankStatus | null;
  runs?: RunSummary[];
  active?: boolean;
  onRunStarted?: () => void;
  onRunsChanged?: () => void;
  onOpenRun: (runId: string) => void;
  onError: (message: string | null) => void;
  onStatus: (message: string | null, variant?: AlertVariant) => void;
  onJumpToEnroll?: (modelId: string) => void;
  onPreviewReport?: (item: DetectorReportInput) => void;
  onShareCard?: (item: DetectorReportInput) => void;
  onExportPdf?: (item: DetectorReportInput) => void;
  onRecordAnalysis?: (
    entry: Omit<DetectorHistoryItem, "id" | "createdAt">,
  ) => void;
}

export function ApiDetectTab({
  targets,
  onRefreshTargets,
  bankStatus,
  runs = [],
  active = true,
  onRunStarted,
  onRunsChanged,
  onOpenRun,
  onError,
  onStatus,
  onJumpToEnroll,
  onPreviewReport,
  onShareCard,
  onExportPdf,
  onRecordAnalysis,
}: ApiDetectTabProps) {
  const { locale, t } = useI18n();
  const [checkTier, setCheckTier] = useState<"quick" | "deep">("quick");
  const [targetName, setTargetName] = useState(targets[0]?.name ?? "");
  const activeTarget =
    targets.find((target) => target.name === targetName) ?? null;
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [protocol, setProtocol] = useState<ProtocolId>("openai-chat");
  const [modelText, setModelText] = useState(targets[0]?.defaultModel ?? "");
  const models = parseCsvModels(modelText);
  const [seqProtocol, setSeqProtocol] =
    useState<SequenceChallengeProtocol>("adaptive128-v2");
  const [detectSpeed, setDetectSpeed] = useState<"standard" | "precision">(
    "standard",
  );
  const [includeAbility, setIncludeAbility] = useState(true);
  const [depth, setDepth] = useState<"standard" | "forensic">("forensic");
  const [contextProfile, setContextProfile] =
    useState<ContextProfile>("standard");
  const [quickDetecting, setQuickDetecting] = useState(false);
  const [quickResults, setQuickResults] = useState<QuickResult[]>([]);
  const [selectedModel, setSelectedModel] = useState<string>();
  const current =
    quickResults.find((row) => row.model === selectedModel) ?? quickResults[0];
  const report = current?.report;
  const [launchingForensic, setLaunchingForensic] = useState(false);
  const [finishedRunId, setFinishedRunId] = useState<string | null>(null);
  const [cancellingForensic, setCancellingForensic] = useState(false);

  const quickAbortRef = useRef<AbortController | null>(null);

  const {
    activeRunId,
    logs: apiLogs,
    liveState,
    streamError: forensicStreamError,
    startStream,
    clearLogs,
    clearError: clearForensicStreamError,
  } = useRunStream();

  const busy = quickDetecting || launchingForensic || Boolean(activeRunId);
  const {
    concurrency,
    field,
    valid: concurrencyValid,
  } = useConcurrency({
    scope: checkTier === "quick" ? "operations" : "cases",
    disabled: busy,
  });
  const missingEndpoint = targetName
    ? !activeTarget
    : !baseUrl.trim() || !apiKey.trim();
  const ready = concurrencyValid && !missingEndpoint && models.length > 0;
  const canRetry = ready && !busy && current && models.includes(current.model);
  const reattachedRunIdRef = useRef<string | null>(null);
  const onStatusRef = useRef(onStatus);
  const onErrorRef = useRef(onError);
  const onRunsChangedRef = useRef(onRunsChanged);
  const tRef = useRef(t);
  onStatusRef.current = onStatus;
  onErrorRef.current = onError;
  onRunsChangedRef.current = onRunsChanged;
  tRef.current = t;

  const followForensics = useCallback(
    (runId: string) => {
      reattachedRunIdRef.current = runId;
      setCheckTier("deep");
      setFinishedRunId(null);
      setCancellingForensic(false);
      startStream(runId, {
        locale,
        maxLogs: 160,
        formatEvent: (ev) => formatForensicEvent(ev, locale),
        onCompleted: (completedRunId, { summary }) => {
          setFinishedRunId(completedRunId);
          setCancellingForensic(false);
          onRunsChangedRef.current?.();
          if (summary.status === "cancelled") {
            onStatusRef.current(
              tRef.current(
                `取证任务已取消（已估算费用 $${summary.estimatedCostUsd.toFixed(4)}）。`,
                `Forensics cancelled (est. $${summary.estimatedCostUsd.toFixed(4)}).`,
              ),
              "info",
            );
            return;
          }
          const score = summary.scorecard.modelAuthenticity.score;
          onStatusRef.current(
            tRef.current(
              `7 引擎取证完成，综合真伪评分 ${score}/100。`,
              `7-engine forensics completed. Overall authenticity ${score}/100.`,
            ),
            score >= 80 ? "ok" : "warn",
          );
        },
        onError: (err) => {
          setCancellingForensic(false);
          onRunsChangedRef.current?.();
          onErrorRef.current(toErrorMessage(err));
        },
      });
    },
    [locale, startStream],
  );

  useEffect(() => {
    if (!active || busy) return;
    const runningFp = runs.find(
      (r) =>
        r.status === "running" &&
        r.suites.length === 1 &&
        r.suites[0] === "fingerprint",
    );
    if (runningFp && reattachedRunIdRef.current !== runningFp.id)
      followForensics(runningFp.id);
  }, [runs, active, busy, followForensics]);

  useEffect(() => {
    return () => {
      quickAbortRef.current?.abort();
      quickAbortRef.current = null;
    };
  }, []);

  const runQuickSequenceDetect = async (
    retryModel?: string,
    precision = false,
  ) => {
    if (!ready || busy) return;
    onError(null);
    onStatus(null);
    const batch = retryModel ? [retryModel] : models;
    const connection = buildRunConnection(
      { targetName, baseUrl, apiKey },
      activeTarget,
    );
    const ac = new AbortController();
    quickAbortRef.current = ac;
    setQuickDetecting(true);
    setSelectedModel(batch[0]);
    if (!retryModel) {
      setQuickResults(batch.map((model) => ({ model, status: "pending" })));
    }
    const { failed, flagged, conflict } = await runQuickBatch(
      batch,
      {
        ...connection,
        protocol,
        sequenceProtocol: precision ? "multilingual-random-v1" : seqProtocol,
        mode: precision ? "precision" : detectSpeed,
        includeAbilityQuickCheck: includeAbility,
      },
      concurrency,
      ac.signal,
      (row) => {
        setQuickResults((prev) =>
          prev.map((r) => (r.model === row.model ? row : r)),
        );
        if (row.report) onRecordAnalysis?.(row.report);
      },
    );
    if (quickAbortRef.current !== ac) return;
    quickAbortRef.current = null;
    setQuickDetecting(false);
    if (conflict) {
      onRefreshTargets();
      onError(
        t(
          "渠道已变更，请核对渠道地址和模型后再重试。",
          "The channel changed. Check its address and the model IDs before retrying.",
        ),
      );
    }
    if (ac.signal.aborted) {
      setQuickResults((prev) =>
        prev.map((row) =>
          isPending(row) ? { model: row.model, status: "cancelled" } : row,
        ),
      );
      onStatus(
        t(
          "已取消未完成的检测，已完成的结果仍可查看。",
          "Cancelled unfinished checks. Completed results are still available.",
        ),
        "info",
      );
    } else if (batch.length > 1) {
      onStatus(
        t(
          `快速验真结束，共 ${batch.length} 个模型，${failed} 个请求失败，${flagged} 个结论需关注。`,
          `Checked ${batch.length} models. ${failed} failed, ${flagged} verdicts need review.`,
        ),
        failed === batch.length ? "err" : failed || flagged ? "warn" : "ok",
      );
    }
  };

  const handleStartForensicRun = async () => {
    if (!ready || busy) return;
    onError(null);
    onStatus(null);
    setLaunchingForensic(true);
    clearLogs();
    try {
      const { runId } = await api.startRun({
        ...buildRunConnection({ targetName, baseUrl, apiKey }, activeTarget),
        models,
        protocols: [protocol],
        crossProtocolMatrix: false,
        drivers: ["raw"],
        preset: depth === "forensic" ? "forensic" : "standard",
        suites: ["fingerprint"],
        concurrency,
        fingerprint: {
          depth,
          samplesPerCell: depth === "forensic" ? 8 : 6,
          enableSequenceFingerprint: true,
          sequenceProtocol: seqProtocol,
          includeAbilityQuickCheck: includeAbility,
          contextProfile,
          contextDepths: getContextDepths(contextProfile),
          batchConsistencyRuns: 4,
        },
      });
      onRunStarted?.();
      followForensics(runId);
    } catch (err) {
      onError(handleRunLaunchError(err, locale, onRefreshTargets));
    } finally {
      setLaunchingForensic(false);
    }
  };

  const handleCancelForensicRun = async () => {
    if (!activeRunId) return;
    setCancellingForensic(true);
    try {
      await api.cancelRun(activeRunId);
    } catch (err) {
      setCancellingForensic(false);
      onError(toErrorMessage(err));
    }
  };

  const handleExportCurrent = (format: "md" | "json" | "html") => {
    if (!report) return;
    const { filename, bytes } = exportDetectorReport(report, format, locale);
    onStatus(
      t(
        `已开始下载报告：${filename}（${formatByteSize(bytes)}）`,
        `Downloading report: ${filename} (${formatByteSize(bytes)})`,
      ),
      "ok",
    );
  };

  const advancedSummary = t(
    `${seqProtocol === "adaptive128-v2" ? "极速 128" : "多语种高精度"} · ${detectSpeed === "standard" ? "2+1 轮" : "精准 3 轮"} · 能力快检${includeAbility ? "开" : "关"} · ${formatStatus(depth, locale)}`,
    `${seqProtocol === "adaptive128-v2" ? "Fast 128" : "Multilingual"} · ${detectSpeed} · ability ${includeAbility ? "on" : "off"} · ${depth}`,
  );

  return (
    <div className="bento-2-stretch">
      <section className="card">
        <div className="card-head">
          <div>
            <h2 className="card-title">
              {t("检测目标配置", "Target & Model Setup")}
            </h2>
            <p className="card-desc">
              {t(
                "选择一个或多个模型，使用同一渠道和协议分别验真。",
                "Check one or more models on the same channel and protocol.",
              )}
            </p>
          </div>
          <StatusPill
            label={busy ? t("检测中…", "Detecting…") : t("就绪", "Ready")}
            tone={busy ? "warn" : "ok"}
          />
        </div>

        <fieldset className="fieldset-clean" disabled={busy}>
          <TargetEndpointFields
            targets={targets}
            targetName={targetName}
            onTargetNameChange={(name) => {
              setTargetName(name);
              setModelText(
                targets.find((target) => target.name === name)?.defaultModel ??
                  "",
              );
              setQuickResults([]);
            }}
            baseUrl={baseUrl}
            onBaseUrlChange={(value) => {
              setBaseUrl(value);
              setQuickResults([]);
            }}
            apiKey={apiKey}
            onApiKeyChange={(value) => {
              setApiKey(value);
              setQuickResults([]);
            }}
            baseUrlLabel="Base URL"
            apiKeyLabel="API Key"
            rightSlot={
              <label className="field">
                {t("待测模型 ID（逗号分隔）", "Model IDs (comma-separated)")}
                <input
                  type="text"
                  className="mono"
                  autoComplete="off"
                  spellCheck={false}
                  value={modelText}
                  onChange={(e) => setModelText(e.target.value)}
                  placeholder="gemini-3.6-flash, gemini-4-argon"
                />
              </label>
            }
          />

          <div className="field-row">
            <label className="field">
              {t("接口协议", "Protocol")}
              <select
                value={protocol}
                onChange={(e) => {
                  setProtocol(e.target.value as ProtocolId);
                  setQuickResults([]);
                }}
              >
                {ALL_PROTOCOLS.map((p) => (
                  <option key={p} value={p}>
                    {formatProtocolLabel(p, locale)}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              {t("检测精度档位", "Detection Precision")}
              <select
                value={`${seqProtocol}::${detectSpeed}`}
                onChange={(e) => {
                  const [nextSeq, nextSpeed] = e.target.value.split("::") as [
                    SequenceChallengeProtocol,
                    "standard" | "precision",
                  ];
                  setSeqProtocol(nextSeq);
                  setDetectSpeed(nextSpeed);
                }}
              >
                <option value="adaptive128-v2::standard">
                  {t(
                    "快速检测（2–3 轮 · 省 Token）",
                    "Fast (2–3 reqs · low cost)",
                  )}
                </option>
                <option value="adaptive128-v2::precision">
                  {t(
                    "标准精排（强制 3 轮 · Top-4 精排）",
                    "Balanced (3 rounds + rerank)",
                  )}
                </option>
                <option value="multilingual-random-v1::precision">
                  {t(
                    "高精度多语种（3 轮 · 推荐排查）",
                    "High Precision (multilingual 3 rounds)",
                  )}
                </option>
                <option value="multilingual-random-v1::standard">
                  {t(
                    "多语种自适应（2+1 轮）",
                    "Multilingual Adaptive (2+1 rounds)",
                  )}
                </option>
              </select>
            </label>
          </div>

          <ModelDiscoveryPicker
            targetName={targetName}
            baseUrl={baseUrl}
            apiKey={apiKey}
            protocol={protocol}
            selectedModels={models}
            onChange={(next) => setModelText(next.join(", "))}
          />

          <div className="section-label">
            <span>{t("选择验真方式", "Detection Mode")}</span>
          </div>
          <div className="depth-choice-grid">
            <button
              type="button"
              className={`depth-choice-card ${checkTier === "quick" ? "selected" : ""}`}
              aria-pressed={checkTier === "quick"}
              onClick={() => setCheckTier("quick")}
            >
              <div className="row-between gap-xs">
                <strong className="text-md">
                  {t("快速验真", "Quick Authenticity")}
                </strong>
                <span className="pill text-xs">{t("推荐", "Recommended")}</span>
              </div>
              <span className="muted text-xs">
                {t(
                  "2–3 轮序列指纹比对，极省 Token，快速识别套壳、换模与弱模型顶替。",
                  "2–3 sequence probes against 90+ models. Low cost, fast swap detection.",
                )}
              </span>
            </button>
            <button
              type="button"
              className={`depth-choice-card ${checkTier === "deep" ? "selected" : ""}`}
              aria-pressed={checkTier === "deep"}
              onClick={() => setCheckTier("deep")}
            >
              <div className="row-between gap-xs">
                <strong className="text-md">
                  {t("7 引擎深度取证", "7-Engine Deep Forensics")}
                </strong>
                <span className="pill text-xs">
                  {t("防高级伪装", "Deep Audit")}
                </span>
              </div>
              <span className="muted text-xs">
                {t(
                  "叠加加密思考签名篡改反证、Logprob 分布与量化检测，生成完整存档报告。",
                  "Adds thinking signature tamper test, logprobs & quantization check, archived to Reports.",
                )}
              </span>
            </button>
          </div>

          <details className="fold-panel mt-md">
            <summary>
              <span>{t("高级参数选项", "Advanced Parameters")}</span>
              <span className="fold-summary-hint">{advancedSummary}</span>
            </summary>
            <div className="fold-panel-body">
              <div className="field-row">
                <label className="field">
                  {t("序列探针协议", "Sequence Protocol")}
                  <select
                    value={seqProtocol}
                    onChange={(e) =>
                      setSeqProtocol(
                        e.target.value as SequenceChallengeProtocol,
                      )
                    }
                  >
                    <option value="adaptive128-v2">
                      {formatSequenceProtocol("adaptive128-v2", locale)}
                    </option>
                    <option value="multilingual-random-v1">
                      {formatSequenceProtocol("multilingual-random-v1", locale)}
                    </option>
                  </select>
                </label>
                <label className="field">
                  {t("并发能力快检", "Quick Ability Check")}
                  <select
                    value={includeAbility ? "yes" : "no"}
                    onChange={(e) =>
                      setIncludeAbility(e.target.value === "yes")
                    }
                  >
                    <option value="yes">
                      {t("开启（逻辑排程 + SVG 精度）", "Enabled (CSP + SVG)")}
                    </option>
                    <option value="no">
                      {t("关闭（更快）", "Disabled (faster)")}
                    </option>
                  </select>
                </label>
              </div>
              <div className="field-row mb-0">
                <label className="field">
                  {t("深度取证档位", "Forensic Depth")}
                  <select
                    value={depth}
                    onChange={(e) =>
                      setDepth(e.target.value as "standard" | "forensic")
                    }
                  >
                    <option value="standard">
                      {t("标准深度 (standard)", "standard")}
                    </option>
                    <option value="forensic">
                      {t("深度取证 (forensic)", "forensic")}
                    </option>
                  </select>
                </label>
                <label className="field">
                  {t("长上下文档位（深度取证）", "Context Depth (Forensics)")}
                  <select
                    value={contextProfile}
                    onChange={(e) =>
                      setContextProfile(e.target.value as ContextProfile)
                    }
                  >
                    {ContextProfileSchema.options.map((profile) => (
                      <option key={profile} value={profile}>
                        {formatContextProfileLabel(profile, locale)}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            </div>
          </details>
        </fieldset>
        {field}
        {models.length > 1 && (
          <p className="form-hint-inline mt-xs">
            {checkTier === "quick"
              ? t(
                  `${models.length} 个模型分别计费，最多同时验真 ${Math.min(models.length, concurrency)} 个。`,
                  `Each of the ${models.length} models incurs its own usage. Checking up to ${Math.min(models.length, concurrency)} at once.`,
                )
              : t(
                  `${models.length} 个模型合并为一次取证任务，共享预算，最多同时运行 ${Math.min(models.length, concurrency)} 个用例。`,
                  `One forensic run for ${models.length} models, sharing the budget with up to ${Math.min(models.length, concurrency)} concurrent cases.`,
                )}
          </p>
        )}

        <div className="btn-row">
          <button
            type="button"
            className="btn btn-primary flex-1"
            style={{ height: 42, fontSize: 13.5 }}
            disabled={busy || !ready}
            onClick={() =>
              void (checkTier === "quick"
                ? runQuickSequenceDetect()
                : handleStartForensicRun())
            }
          >
            <span>
              {quickDetecting
                ? t("序列验真中…", "Detecting…")
                : activeRunId || launchingForensic
                  ? t("深度取证运行中…", "Deep forensics running…")
                  : checkTier === "quick"
                    ? t("开始快速验真", "Start Quick Authenticity Check")
                    : t(
                        "启动 7 引擎深度取证",
                        "Launch 7-Engine Deep Forensics",
                      )}
            </span>
            {!busy && models.length > 1 && <span>({models.length})</span>}
            {!busy && <Icons.ArrowRight size={14} />}
          </button>
          {quickDetecting && (
            <button
              type="button"
              className="btn btn-danger"
              onClick={() => quickAbortRef.current?.abort()}
            >
              {t("取消检测", "Cancel")}
            </button>
          )}
          {activeRunId && (
            <button
              type="button"
              className="btn btn-danger"
              disabled={cancellingForensic}
              onClick={() => void handleCancelForensicRun()}
            >
              {cancellingForensic
                ? t("取消中…", "Cancelling…")
                : t("取消", "Cancel")}
            </button>
          )}
          {checkTier === "deep" && finishedRunId && (
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => onOpenRun(finishedRunId)}
            >
              <span>{t("查看深度取证报告", "Open Forensic Report")}</span>
              <Icons.ArrowRight size={14} />
            </button>
          )}
        </div>
        {concurrencyValid && !ready && (
          <p className="form-hint-inline warn mt-xs mb-0">
            {missingEndpoint
              ? t(
                  "请选择已保存中转站，或填写 Base URL 与 API Key 后开始验真。",
                  "Select a saved relay or enter Base URL & API Key to start.",
                )
              : t(
                  "请填写或挑选待测/宣称的模型 ID。",
                  "Enter or pick a claimed model ID.",
                )}
          </p>
        )}
      </section>

      <section className="card">
        <div className="card-head">
          <div>
            <h2 className="card-title">
              {checkTier === "deep"
                ? t("深度取证进度", "Forensic progress")
                : t("真伪分析结论", "Authenticity Verdict")}
            </h2>
            <p className="card-desc">
              {bankStatus
                ? t(
                    `参考库：${formatStatus(bankStatus.source, locale)}（${bankStatus.modelCount} 个模型 · ${bankStatus.version}）`,
                    `Bank: ${formatStatus(bankStatus.source, locale)} (${bankStatus.modelCount} models · ${bankStatus.version})`,
                  )
                : t("加载参考库状态中…", "Loading reference bank…")}
            </p>
          </div>
        </div>
        {checkTier === "deep" ? (
          activeRunId ||
          liveState.feed.length ||
          apiLogs.length ||
          forensicStreamError ? (
            <div className="mt-md">
              <LiveExecutionPanel
                compact
                state={liveState}
                activeRunId={activeRunId}
                streamError={forensicStreamError}
                cancelling={cancellingForensic}
                onCancel={() => void handleCancelForensicRun()}
                onOpenReport={onOpenRun}
                onClear={clearLogs}
                onDismissError={clearForensicStreamError}
              />
            </div>
          ) : (
            <p className="muted">
              {t(
                "启动深度取证后，可在这里查看各模型的进度。",
                "Start forensics to see the progress of each model.",
              )}
            </p>
          )
        ) : (
          <>
            {quickResults.length > 1 && (
              <div className="quick-batch-results">
                <div className="row-between">
                  <strong className="text-sm">
                    {t("按模型查看结果", "Results by model")}
                  </strong>
                  <span className="muted mono" aria-live="polite">
                    {quickResults.filter((r) => !isPending(r)).length} /{" "}
                    {quickResults.length}
                  </span>
                </div>
                <div className="quick-batch-list">
                  {quickResults.map((row) => {
                    const verdict =
                      row.status === "completed"
                        ? row.report?.analysis.verdict
                        : undefined;
                    const top =
                      row.report?.analysis.primaryCandidates[0]?.modelId;
                    return (
                      <button
                        key={row.model}
                        type="button"
                        className="quick-batch-row"
                        aria-pressed={current === row}
                        onClick={() => setSelectedModel(row.model)}
                      >
                        <span className="stack-xs min-w-0">
                          <strong className="mono">{row.model}</strong>
                          {top && (
                            <span className="muted mono text-xs">
                              Top 1 · {top}
                            </span>
                          )}
                        </span>
                        <StatusPill
                          tone={toneForStatus(verdict ?? row.status)}
                          label={
                            verdict
                              ? formatVerdict(verdict, locale)
                              : formatStatus(row.status, locale)
                          }
                        />
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
            {current &&
              (current.status === "failed" ||
                current.status === "cancelled" ||
                current.status === "pending") && (
                <div className="stack-sm mb-md quick-batch-message">
                  <strong className="mono">{current.model}</strong>
                  <span>
                    {current.status === "failed" && report
                      ? current.error ||
                        t(
                          "上游没有返回有效回复。",
                          "The upstream returned no valid replies.",
                        )
                      : (current.error ?? formatStatus(current.status, locale))}
                  </span>
                  {canRetry && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => void runQuickSequenceDetect(current.model)}
                    >
                      {t("仅重试此模型", "Retry this model")}
                    </button>
                  )}
                </div>
              )}
            {(!current || report || current.status === "running") && (
              <SequenceResultPanel
                analysis={report?.analysis ?? null}
                loading={current?.status === "running"}
                loadingTarget={current?.model}
                mode="api"
                onPreview={
                  report && onPreviewReport
                    ? () => onPreviewReport(report)
                    : undefined
                }
                onShareCard={
                  report && onShareCard ? () => onShareCard(report) : undefined
                }
                onExportPdf={
                  report && onExportPdf ? () => onExportPdf(report) : undefined
                }
                onExport={report ? handleExportCurrent : undefined}
                onRetryPrecision={
                  canRetry
                    ? () => void runQuickSequenceDetect(current.model, true)
                    : undefined
                }
                onJumpToEnroll={onJumpToEnroll}
              />
            )}
          </>
        )}
      </section>
    </div>
  );
}

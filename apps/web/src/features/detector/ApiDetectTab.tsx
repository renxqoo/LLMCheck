import React, { useEffect, useRef, useState } from "react";
import {
  ALL_PROTOCOLS,
  ContextProfileSchema,
  type ContextProfile,
  type DetectorBankStatus,
  type ProtocolId,
  type RunSummary,
  type SequenceChallengeProtocol,
  type SequenceDetectorAnalysis,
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
  TargetEndpointFields,
  type AlertVariant,
} from "../../shared/ui/index.ts";
import { formatByteSize } from "../../shared/utils/download.ts";
import { toErrorMessage } from "../../shared/utils/errors.ts";
import { formatForensicEvent, verdictAlertVariant } from "./detectorHelpers.ts";
import {
  exportDetectorReport,
  type DetectorHistoryItem,
  type DetectorReportInput,
} from "./detectorHistory.ts";
import { SequenceResultPanel } from "./SequenceResultPanel.tsx";

interface ApiDetectTabProps {
  targets: TargetSummary[];
  bankStatus: DetectorBankStatus | null;
  runs?: RunSummary[];
  active?: boolean;
  onRunStarted?: () => void;
  onRunsChanged?: () => void;
  selectedHistory?: DetectorHistoryItem | null;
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
  bankStatus,
  runs = [],
  active = true,
  onRunStarted,
  onRunsChanged,
  selectedHistory,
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
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [protocol, setProtocol] = useState<ProtocolId>("openai-chat");
  const [apiModel, setApiModel] = useState("claude-opus-4-6");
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
  const [apiSeqAnalysis, setApiSeqAnalysis] =
    useState<SequenceDetectorAnalysis | null>(null);
  const [analysisMeta, setAnalysisMeta] = useState<{
    createdAt: string;
    endpointLabel: string;
    protocol: string;
    claimedModel: string;
  } | null>(null);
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

  const reattachedRunIdRef = useRef<string | null>(null);
  const onStatusRef = useRef(onStatus);
  const onErrorRef = useRef(onError);
  const onRunsChangedRef = useRef(onRunsChanged);
  const tRef = useRef(t);
  onStatusRef.current = onStatus;
  onErrorRef.current = onError;
  onRunsChangedRef.current = onRunsChanged;
  tRef.current = t;

  useEffect(() => {
    if (activeRunId) {
      reattachedRunIdRef.current = activeRunId;
      return;
    }
    if (!active) return;
    const runningFp = runs.find(
      (r) =>
        r.status === "running" &&
        r.suites.length === 1 &&
        r.suites[0] === "fingerprint",
    );
    if (!runningFp || reattachedRunIdRef.current === runningFp.id) return;
    reattachedRunIdRef.current = runningFp.id;
    startStream(runningFp.id, {
      locale,
      maxLogs: 160,
      formatEvent: (ev) => formatForensicEvent(ev, locale),
      onCompleted: (completedRunId, ev) => {
        setFinishedRunId(completedRunId);
        setCancellingForensic(false);
        onRunsChangedRef.current?.();
        onStatusRef.current(
          tRef.current(
            `7 引擎取证完成：真伪评分 ${ev.summary.scorecard.modelAuthenticity.score}/100。`,
            `7-engine forensics completed: Authenticity ${ev.summary.scorecard.modelAuthenticity.score}/100.`,
          ),
          ev.summary.scorecard.modelAuthenticity.score >= 80 ? "ok" : "warn",
        );
      },
      onError: (err) => {
        setCancellingForensic(false);
        onRunsChangedRef.current?.();
        onErrorRef.current(toErrorMessage(err));
      },
    });
  }, [runs, active, activeRunId, locale, startStream]);

  useEffect(() => {
    if (selectedHistory && selectedHistory.mode === "api") {
      setApiSeqAnalysis(selectedHistory.analysis);
      setAnalysisMeta({
        createdAt: selectedHistory.createdAt,
        endpointLabel: selectedHistory.endpointLabel,
        protocol: selectedHistory.protocol ?? "openai-chat",
        claimedModel: selectedHistory.claimedModel,
      });
    }
  }, [selectedHistory]);

  useEffect(() => {
    return () => {
      quickAbortRef.current?.abort();
    };
  }, []);

  const validateEndpoint = (): boolean => {
    if (!apiModel.trim()) {
      onError(t("请输入待测模型 ID。", "Enter a claimed model ID."));
      return false;
    }
    if (!targetName && (!baseUrl.trim() || !apiKey.trim())) {
      onError(
        t(
          "请选择已保存目标，或填写 Base URL 与 API Key。",
          "Select a saved target or enter Base URL and API Key.",
        ),
      );
      return false;
    }
    return true;
  };

  const runQuickSequenceDetect = async (overrides?: {
    seqProtocol?: SequenceChallengeProtocol;
    detectSpeed?: "standard" | "precision";
  }) => {
    onError(null);
    onStatus(null);
    if (!validateEndpoint()) return;

    const effectiveSeqProtocol = overrides?.seqProtocol ?? seqProtocol;
    const effectiveSpeed = overrides?.detectSpeed ?? detectSpeed;
    if (overrides?.seqProtocol) setSeqProtocol(overrides.seqProtocol);
    if (overrides?.detectSpeed) setDetectSpeed(overrides.detectSpeed);

    quickAbortRef.current?.abort();
    const ac = new AbortController();
    quickAbortRef.current = ac;
    setQuickDetecting(true);

    try {
      const claimed = apiModel.trim();
      const endpointLabel = targetName || baseUrl.trim();
      const res = await api.detectorCheck(
        {
          targetName: targetName || undefined,
          baseUrl: !targetName ? baseUrl.trim() : undefined,
          apiKey: !targetName ? apiKey.trim() : undefined,
          protocol,
          claimedModel: claimed,
          sequenceProtocol: effectiveSeqProtocol,
          mode: effectiveSpeed,
          includeAbilityQuickCheck: includeAbility,
        },
        ac.signal,
      );
      setApiSeqAnalysis(res.analysis);
      setAnalysisMeta({
        createdAt: new Date().toISOString(),
        endpointLabel,
        protocol,
        claimedModel: claimed,
      });
      onRecordAnalysis?.({
        mode: "api",
        endpointLabel,
        protocol,
        claimedModel: claimed,
        analysis: res.analysis,
      });
      if (
        res.analysis.decision === "unscorable" &&
        res.analysis.usedOutputs === 0
      ) {
        const firstReason =
          res.analysis.evidence[0] ??
          t(
            "上游接口未返回有效回复，请检查 Base URL、协议类型、模型 ID 与渠道状态。",
            "Upstream returned no valid replies; check Base URL, protocol, model ID, and channel health.",
          );
        onError(
          t(
            `Detector v3 探针请求全部失败：${firstReason}`,
            `Detector v3 probes failed: ${firstReason}`,
          ),
        );
      } else {
        onStatus(
          t(
            `检测完成：Top-1=${res.analysis.primaryCandidates[0]?.modelId ?? "n/a"}，结论=${formatVerdict(res.analysis.verdict, locale)}`,
            `Detection completed: Top-1=${res.analysis.primaryCandidates[0]?.modelId ?? "n/a"}, verdict=${formatVerdict(res.analysis.verdict, locale)}`,
          ),
          verdictAlertVariant(res.analysis.verdict),
        );
      }
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        onStatus(
          t("已取消本次快速检测。", "Quick detection cancelled."),
          "info",
        );
      } else {
        onError(toErrorMessage(err));
      }
    } finally {
      if (quickAbortRef.current === ac) {
        quickAbortRef.current = null;
      }
      setQuickDetecting(false);
    }
  };

  const handleCancelQuickDetect = () => {
    quickAbortRef.current?.abort();
  };

  const handleStartForensicRun = async () => {
    onError(null);
    onStatus(null);
    setFinishedRunId(null);
    setCancellingForensic(false);
    clearLogs();
    if (!validateEndpoint()) return;

    try {
      const { runId } = await api.startRun({
        targetName: targetName || undefined,
        baseUrl: !targetName ? baseUrl.trim() : undefined,
        apiKey: !targetName ? apiKey.trim() : undefined,
        models: [apiModel.trim()],
        protocols: [protocol],
        crossProtocolMatrix: false,
        drivers: ["raw"],
        preset: depth === "forensic" ? "forensic" : "standard",
        suites: ["fingerprint"],
        concurrency: 2,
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
      startStream(runId, {
        locale,
        initialLogs: [
          t(
            `▶ 已启动 7 引擎融合取证 (${runId})…`,
            `▶ Launched 7-engine forensic audit (${runId})…`,
          ),
        ],
        maxLogs: 160,
        formatEvent: (ev) => formatForensicEvent(ev, locale),
        onCompleted: (completedRunId, ev) => {
          setFinishedRunId(completedRunId);
          setCancellingForensic(false);
          onRunsChangedRef.current?.();
          if (ev.summary.status === "cancelled") {
            onStatus(
              t(
                `取证任务 ${completedRunId} 已取消（已估算费用 $${ev.summary.estimatedCostUsd.toFixed(4)}）。`,
                `Forensic run ${completedRunId} cancelled (est. $${ev.summary.estimatedCostUsd.toFixed(4)}).`,
              ),
              "info",
            );
          } else {
            onStatus(
              t(
                `7 引擎取证完成：真伪评分 ${ev.summary.scorecard.modelAuthenticity.score}/100。`,
                `7-engine forensics completed: Authenticity ${ev.summary.scorecard.modelAuthenticity.score}/100.`,
              ),
              ev.summary.scorecard.modelAuthenticity.score >= 80
                ? "ok"
                : "warn",
            );
          }
        },
        onError: (err) => {
          setCancellingForensic(false);
          onRunsChangedRef.current?.();
          onError(toErrorMessage(err));
        },
      });
    } catch (err) {
      onError(toErrorMessage(err));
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

  const buildCurrentReportInput = (): DetectorReportInput | null => {
    if (!apiSeqAnalysis) return null;
    return {
      createdAt: analysisMeta?.createdAt ?? new Date().toISOString(),
      mode: "api",
      endpointLabel:
        analysisMeta?.endpointLabel ?? (targetName || baseUrl.trim()),
      protocol: analysisMeta?.protocol ?? protocol,
      claimedModel:
        analysisMeta?.claimedModel ??
        apiSeqAnalysis.claimedModel ??
        apiModel.trim(),
      analysis: apiSeqAnalysis,
    };
  };

  const handleExportCurrent = (format: "md" | "json" | "html") => {
    const item = buildCurrentReportInput();
    if (!item) return;
    const { filename, bytes } = exportDetectorReport(item, format, locale);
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
                "填写待测中转站与宣称模型，默认 2–3 次请求即可完成指纹比对。",
                "Configure the relay endpoint and claimed model; quick detection finishes in 2–3 requests.",
              )}
            </p>
          </div>
          <StatusPill
            label={
              quickDetecting || activeRunId
                ? t("检测中…", "Detecting…")
                : t("就绪", "Ready")
            }
            tone={quickDetecting || activeRunId ? "warn" : "ok"}
          />
        </div>

        <TargetEndpointFields
          targets={targets}
          targetName={targetName}
          onTargetNameChange={setTargetName}
          baseUrl={baseUrl}
          onBaseUrlChange={setBaseUrl}
          apiKey={apiKey}
          onApiKeyChange={setApiKey}
          baseUrlLabel="Base URL"
          apiKeyLabel="API Key"
          rightSlot={
            <label className="field">
              {t("待测 / 宣称模型 ID", "Claimed Model ID")}
              <input
                type="text"
                className="mono"
                autoComplete="off"
                spellCheck={false}
                value={apiModel}
                onChange={(e) => setApiModel(e.target.value)}
                placeholder="claude-opus-4-6"
              />
            </label>
          }
        />

        <div className="field-row">
          <label className="field">
            {t("接口协议", "Protocol")}
            <select
              value={protocol}
              onChange={(e) => setProtocol(e.target.value as ProtocolId)}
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
          mode="single"
          compact
          selectedModels={apiModel.trim() ? [apiModel.trim()] : []}
          onSelectSingle={setApiModel}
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
              <span className="pill text-xs">
                {t("推荐 · ~10秒", "Fast · ~10s")}
              </span>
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
                    setSeqProtocol(e.target.value as SequenceChallengeProtocol)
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
                  onChange={(e) => setIncludeAbility(e.target.value === "yes")}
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

        <div className="btn-row">
          <button
            type="button"
            className="btn btn-primary flex-1"
            style={{ height: 42, fontSize: 13.5 }}
            disabled={
              quickDetecting ||
              Boolean(activeRunId) ||
              (!targetName.trim() && (!baseUrl.trim() || !apiKey.trim())) ||
              !apiModel.trim()
            }
            onClick={() =>
              void (checkTier === "quick"
                ? runQuickSequenceDetect()
                : handleStartForensicRun())
            }
          >
            <span>
              {quickDetecting
                ? t("序列验真中…", "Detecting…")
                : activeRunId
                  ? t("深度取证运行中…", "Deep forensics running…")
                  : checkTier === "quick"
                    ? t("开始快速验真", "Start Quick Authenticity Check")
                    : t(
                        "启动 7 引擎深度取证",
                        "Launch 7-Engine Deep Forensics",
                      )}
            </span>
            {!quickDetecting && !activeRunId && <Icons.ArrowRight size={14} />}
          </button>
          {quickDetecting && (
            <button
              type="button"
              className="btn btn-danger"
              onClick={handleCancelQuickDetect}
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
          {finishedRunId && (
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
        {((!targetName.trim() && (!baseUrl.trim() || !apiKey.trim())) ||
          !apiModel.trim()) && (
          <p className="form-hint-inline warn mt-xs mb-0">
            {!targetName.trim() && (!baseUrl.trim() || !apiKey.trim())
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

        {(activeRunId || liveState.feed.length > 0 || apiLogs.length > 0) && (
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
        )}
      </section>

      <section className="card">
        <div className="card-head">
          <div>
            <h2 className="card-title">
              {t("真伪分析结论", "Authenticity Verdict")}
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
        <SequenceResultPanel
          analysis={apiSeqAnalysis}
          loading={quickDetecting}
          loadingTarget={apiModel.trim()}
          mode="api"
          onPreview={
            apiSeqAnalysis && onPreviewReport
              ? () => {
                  const item = buildCurrentReportInput();
                  if (item) onPreviewReport(item);
                }
              : undefined
          }
          onShareCard={
            apiSeqAnalysis && onShareCard
              ? () => {
                  const item = buildCurrentReportInput();
                  if (item) onShareCard(item);
                }
              : undefined
          }
          onExportPdf={
            apiSeqAnalysis && onExportPdf
              ? () => {
                  const item = buildCurrentReportInput();
                  if (item) onExportPdf(item);
                }
              : undefined
          }
          onExport={apiSeqAnalysis ? handleExportCurrent : undefined}
          onRetryPrecision={() =>
            void runQuickSequenceDetect({
              seqProtocol: "multilingual-random-v1",
              detectSpeed: "precision",
            })
          }
          onJumpToEnroll={onJumpToEnroll}
        />
      </section>
    </div>
  );
}

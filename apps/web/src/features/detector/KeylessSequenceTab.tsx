import React, { useEffect, useMemo, useRef, useState } from "react";
import type {
  SequenceChallengeProtocol,
  SequenceChallengeSet,
  SequenceDetectorAnalysis,
} from "@llmcheck/spec";
import { api } from "../../api/index.ts";
import {
  formatLanguageCode,
  formatSequenceProtocol,
  formatVerdict,
  useI18n,
} from "../../shared/i18n/index.tsx";
import {
  AlertBanner,
  CopyButton,
  Icons,
  type AlertVariant,
} from "../../shared/ui/index.ts";
import { formatByteSize } from "../../shared/utils/download.ts";
import { toErrorMessage } from "../../shared/utils/errors.ts";
import {
  compactPastedSequenceOutput,
  parsePastedSequence,
  defaultSequenceLength,
  minimumSequenceLength,
} from "@llmcheck/fingerprint/sequence-input";
import { verdictAlertVariant } from "./detectorHelpers.ts";
import {
  exportDetectorReport,
  type DetectorHistoryItem,
  type DetectorReportInput,
} from "./detectorHistory.ts";
import { LocalCliTab } from "./LocalCliTab.tsx";
import { SequenceResultPanel } from "./SequenceResultPanel.tsx";

export interface KeylessHandoffPayload {
  protocol: SequenceChallengeProtocol;
  claimedModel: string;
  nonce: number;
}

interface KeylessSequenceTabProps {
  handoff?: KeylessHandoffPayload | null;
  selectedHistory?: DetectorHistoryItem | null;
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

export function KeylessSequenceTab({
  handoff,
  selectedHistory,
  onError,
  onStatus,
  onJumpToEnroll,
  onPreviewReport,
  onShareCard,
  onExportPdf,
  onRecordAnalysis,
}: KeylessSequenceTabProps) {
  const { locale, t } = useI18n();
  const [acquireMethod, setAcquireMethod] = useState<"chat" | "cli">("chat");
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [activeRound, setActiveRound] = useState<0 | 1 | 2>(0);
  const [seqProtocol, setSeqProtocol] =
    useState<SequenceChallengeProtocol>("adaptive128-v2");
  const [loaded, setChallenge] = useState<SequenceChallengeSet | null>(null);
  const challenge = loaded?.protocol === seqProtocol ? loaded : null;
  const [promptRevision, setPromptRevision] = useState(0);
  const [generating, setGenerating] = useState(false);
  const [claimedModel, setClaimedModel] = useState("");
  const [replies, setReplies] = useState<[string, string, string]>([
    "",
    "",
    "",
  ]);
  const [analyzing, setAnalyzing] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [manualAnalysis, setManualAnalysis] =
    useState<SequenceDetectorAnalysis | null>(null);
  const [analysisCreatedAt, setAnalysisCreatedAt] = useState<string | null>(
    null,
  );

  const resultCardRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (handoff) {
      setSeqProtocol(handoff.protocol);
      if (handoff.claimedModel) {
        setClaimedModel(handoff.claimedModel);
      }
      setAcquireMethod("chat");
      setStep(2);
      setLocalError(null);
    }
  }, [handoff]);

  useEffect(() => {
    if (selectedHistory && selectedHistory.mode === "manual") {
      setManualAnalysis(selectedHistory.analysis);
      setAnalysisCreatedAt(selectedHistory.createdAt);
      setClaimedModel(selectedHistory.claimedModel);
      setStep(3);
    }
  }, [selectedHistory]);

  const replyCounts = useMemo(
    () => replies.map((r) => parsePastedSequence(r).parsed.numbers.length),
    [replies],
  );
  const required = (idx: number) =>
    minimumSequenceLength(
      challenge?.questions[idx]?.expectedCount ??
        defaultSequenceLength(seqProtocol),
    );
  const filledCount = useMemo(
    () => replies.filter((r) => r.trim().length > 0).length,
    [replies],
  );

  const setReplyAt = (idx: 0 | 1 | 2, val: string) => {
    setReplies((prev) => {
      const next: [string, string, string] = [prev[0], prev[1], prev[2]];
      next[idx] = val;
      return next;
    });
  };

  const handleProtocolChange = (next: SequenceChallengeProtocol) => {
    setSeqProtocol(next);
    setManualAnalysis(null);
    setLocalError(null);
  };

  const handleGenerateChallenge = () => {
    onError(null);
    onStatus(null);
    setLocalError(null);
    setManualAnalysis(null);
    setActiveRound(0);
    setPromptRevision((value) => value + 1);
  };

  useEffect(() => {
    const ac = new AbortController();
    setGenerating(true);
    setChallenge(null);
    void api
      .detectorChallenge(seqProtocol, undefined, ac.signal)
      .then(({ challenge }) => {
        if (!ac.signal.aborted) setChallenge(challenge);
      })
      .catch((err) => {
        if (!ac.signal.aborted) setLocalError(toErrorMessage(err));
      })
      .finally(() => {
        if (!ac.signal.aborted) setGenerating(false);
      });
    return () => ac.abort();
  }, [seqProtocol, promptRevision]);

  const handleAnalyzeSequence = async () => {
    onError(null);
    onStatus(null);
    setLocalError(null);
    const outputs = replies
      .map((text, idx) => ({
        text: compactPastedSequenceOutput(text),
        expectedCount: challenge?.questions[idx]?.expectedCount,
      }))
      .filter((item) => item.text.length > 0);
    if (outputs.length === 0) {
      const msg = t(
        "请至少粘贴 1 轮（推荐 2 轮）模型回答或原始 JSON/SSE 响应。",
        "Paste at least 1 (recommended 2) model replies or raw JSON/SSE outputs.",
      );
      setLocalError(msg);
      onError(msg);
      return;
    }
    setAnalyzing(true);
    try {
      const claimed = claimedModel.trim();
      const res = await api.detectorAnalyze({
        protocol: challenge?.protocol ?? seqProtocol,
        claimedModel: claimed || undefined,
        challenge: challenge ?? undefined,
        outputs,
      });
      const now = new Date().toISOString();
      setManualAnalysis(res.analysis);
      setAnalysisCreatedAt(now);
      setStep(3);
      onRecordAnalysis?.({
        mode: "manual",
        endpointLabel: t("免 Key 离线盲测", "Keyless Offline"),
        claimedModel:
          claimed || res.analysis.primaryCandidates[0]?.modelId || "unknown",
        analysis: res.analysis,
      });
      onStatus(
        t(
          `离线序列分析完成：Top-1=${res.analysis.primaryCandidates[0]?.modelId ?? "n/a"}，结论=${formatVerdict(res.analysis.verdict, locale)}`,
          `Offline analysis completed: Top-1=${res.analysis.primaryCandidates[0]?.modelId ?? "n/a"}, verdict=${formatVerdict(res.analysis.verdict, locale)}`,
        ),
        verdictAlertVariant(res.analysis.verdict),
      );
      requestAnimationFrame(() => {
        resultCardRef.current?.scrollIntoView({
          behavior: "smooth",
          block: "nearest",
        });
      });
    } catch (err) {
      const msg = toErrorMessage(err);
      setLocalError(msg);
      onError(msg);
    } finally {
      setAnalyzing(false);
    }
  };

  const handleCopyError = () => {
    const msg = t("剪贴板复制失败，请手动选中复制。", "Clipboard copy failed.");
    setLocalError(msg);
    onError(msg);
  };

  const handleReplyPaste = (
    e: React.ClipboardEvent<HTMLTextAreaElement>,
    idx: 0 | 1 | 2,
  ) => {
    const pasted = e.clipboardData.getData("text");
    if (pasted.length < 40_000) return;
    const compacted = compactPastedSequenceOutput(pasted);
    if (compacted.length < pasted.length) {
      e.preventDefault();
      setReplyAt(idx, compacted);
      onStatus(
        t(
          `已自动压缩超大 SSE 输出（${Math.round(pasted.length / 1024)} KB → ${(compacted.length / 1024).toFixed(1)} KB），保留全部数字与 token 元数据。`,
          `Auto-compacted large SSE paste (${Math.round(pasted.length / 1024)} KB → ${(compacted.length / 1024).toFixed(1)} KB), preserving numbers and token telemetry.`,
        ),
        "info",
      );
    }
  };

  const buildCurrentReportInput = (): DetectorReportInput | null => {
    if (!manualAnalysis) return null;
    return {
      createdAt: analysisCreatedAt ?? new Date().toISOString(),
      mode: "manual",
      endpointLabel: t("免 Key 离线盲测", "Keyless Offline"),
      claimedModel:
        claimedModel.trim() || manualAnalysis.claimedModel || "offline",
      analysis: manualAnalysis,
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

  const currentQuestion = challenge?.questions[activeRound] ?? null;

  return (
    <div className="stack-md">
      {/* Method Toggle: Web Chat Copy vs Zero-Key Local Terminal Script */}
      <div className="row-between row-wrap gap-sm">
        <div
          className="segmented"
          role="tablist"
          aria-label={t("采集方式", "Acquisition mode")}
        >
          <button
            type="button"
            role="tab"
            aria-selected={acquireMethod === "chat"}
            className={`segmented-btn ${acquireMethod === "chat" ? "active" : ""}`}
            onClick={() => setAcquireMethod("chat")}
          >
            {t("网页聊天框盲测（3 步零门槛）", "Web Chat Blind Test (3 Steps)")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={acquireMethod === "cli"}
            className={`segmented-btn ${acquireMethod === "cli" ? "active" : ""}`}
            onClick={() => setAcquireMethod("cli")}
          >
            {t("本机终端零密钥脚本（高级）", "Local Zero-Key CLI Script")}
          </button>
        </div>

        <select
          aria-label={t("序列探针协议", "Sequence Protocol")}
          className="select-inline"
          value={seqProtocol}
          onChange={(e) =>
            handleProtocolChange(e.target.value as SequenceChallengeProtocol)
          }
        >
          <option value="adaptive128-v2">
            {formatSequenceProtocol("adaptive128-v2", locale)}
          </option>
          <option value="multilingual-random-v1">
            {formatSequenceProtocol("multilingual-random-v1", locale)}
          </option>
        </select>
      </div>

      {acquireMethod === "cli" ? (
        <LocalCliTab
          onError={onError}
          onHandoffToKeyless={(proto, model) => {
            setSeqProtocol(proto);
            if (model) setClaimedModel(model);
            setAcquireMethod("chat");
            setStep(2);
          }}
        />
      ) : (
        <div className="bento-2-eq">
          <section className="card">
            <div className="card-head card-head-compact">
              <div>
                <h2 className="card-title">
                  {t("免 Key 3 步盲测向导", "Keyless 3-Step Blind Test")}
                </h2>
                <p className="card-desc">
                  {t(
                    "全程不触碰你的 API Key：复制探针发给任意网页对话或客户端，贴回回复即可识破真身。",
                    "Never share your API key: send the prompt to any web chat or client and paste back the reply.",
                  )}
                </p>
              </div>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={generating}
                onClick={handleGenerateChallenge}
              >
                <Icons.Refresh size={12} />
                <span>
                  {generating
                    ? t("生成中…", "Generating…")
                    : t("换一组探针", "New Prompts")}
                </span>
              </button>
            </div>

            {/* 3-Step Interactive Stepper */}
            <div className="stepper-bar">
              <button
                type="button"
                className={`stepper-step ${step === 1 ? "active" : challenge ? "done" : ""}`}
                onClick={() => setStep(1)}
              >
                <span className="stepper-num">
                  {challenge && step > 1 ? <Icons.Check size={12} /> : "1"}
                </span>
                <div className="min-w-0">
                  <div className="fw-semibold text-sm">
                    {t("复制探针", "Copy Prompt")}
                  </div>
                  <div className="text-xs muted truncate">
                    {challenge
                      ? t("已就绪 2+1 轮", "2+1 ready")
                      : t("点击生成", "Generate")}
                  </div>
                </div>
              </button>

              <button
                type="button"
                className={`stepper-step ${step === 2 ? "active" : filledCount >= 2 ? "done" : ""}`}
                onClick={() => setStep(2)}
              >
                <span className="stepper-num">
                  {filledCount >= 2 && step !== 2 ? (
                    <Icons.Check size={12} />
                  ) : (
                    "2"
                  )}
                </span>
                <div className="min-w-0">
                  <div className="fw-semibold text-sm">
                    {t("粘贴回复", "Paste Replies")}
                  </div>
                  <div className="text-xs muted truncate">
                    {t(`已贴 ${filledCount}/3 轮`, `${filledCount}/3 pasted`)}
                  </div>
                </div>
              </button>

              <button
                type="button"
                className={`stepper-step ${step === 3 ? "active" : manualAnalysis ? "done" : ""}`}
                onClick={() => setStep(3)}
              >
                <span className="stepper-num">
                  {manualAnalysis ? <Icons.Check size={12} /> : "3"}
                </span>
                <div className="min-w-0">
                  <div className="fw-semibold text-sm">
                    {t("鉴真结论", "Verdict")}
                  </div>
                  <div className="text-xs muted truncate">
                    {manualAnalysis
                      ? (manualAnalysis.primaryCandidates[0]?.modelId ?? "OK")
                      : t("右侧查看", "See right")}
                  </div>
                </div>
              </button>
            </div>

            {/* Round Tabs (keeps screen clean instead of dumping 6 huge boxes!) */}
            <div className="row-between row-wrap gap-sm mb-sm">
              <div className="chip-group m-0">
                {([0, 1, 2] as const).map((idx) => {
                  const hasReply = replies[idx].trim().length > 0;
                  const count = replyCounts[idx] ?? 0;
                  return (
                    <button
                      key={idx}
                      type="button"
                      className={`chip ${activeRound === idx ? "selected" : ""}`}
                      onClick={() => setActiveRound(idx)}
                    >
                      <span>
                        {t(`第 ${idx + 1} 轮`, `Round ${idx + 1}`)}
                        {idx === 2 ? t(" (可选)", " (opt)") : ""}
                      </span>
                      {hasReply && (
                        <span className="chip-count">
                          {count >= required(idx) ? "✓ " : ""}
                          {count}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
              {challenge && (
                <span className="text-xs muted mono">
                  #{challenge.challengeHash.slice(0, 8)}
                </span>
              )}
            </div>

            {currentQuestion && (
              <div className="panel-border mb-md">
                <div className="row-between row-wrap gap-xs mb-xs">
                  <span className="text-xs muted mono">
                    {t(
                      `第 ${activeRound + 1} 轮探针`,
                      `Probe #${activeRound + 1}`,
                    )}{" "}
                    · {formatLanguageCode(currentQuestion.language, locale)} ·{" "}
                    {t(
                      `要求输出 ${currentQuestion.expectedCount} 个整数`,
                      `${currentQuestion.expectedCount} integers`,
                    )}
                  </span>
                  <CopyButton
                    text={currentQuestion.prompt}
                    label={t("复制本轮探针", "Copy Prompt")}
                    copiedLabel={t("已复制 ✓", "Copied ✓")}
                    className="btn btn-primary btn-sm"
                    onError={handleCopyError}
                  />
                </div>
                <textarea
                  readOnly
                  rows={4}
                  className="mono"
                  value={currentQuestion.prompt}
                />
              </div>
            )}

            <label className="field mb-md">
              <div className="row-between row-wrap gap-xs">
                <span>
                  {t(
                    `粘贴第 ${activeRound + 1} 轮模型回复（支持纯文本 / JSON / SSE）`,
                    `Paste Round ${activeRound + 1} Reply (Plain / JSON / SSE)`,
                  )}
                </span>
                {replies[activeRound].trim().length > 0 && (
                  <span
                    className={
                      (replyCounts[activeRound] ?? 0) >= required(activeRound)
                        ? "badge-alert-ok"
                        : "badge-alert-warn"
                    }
                  >
                    {t(
                      `已识别 ${replyCounts[activeRound]} 个整数，至少需要 ${required(activeRound)} 个`,
                      `${replyCounts[activeRound]} integers, minimum ${required(activeRound)}`,
                    )}
                  </span>
                )}
              </div>
              <textarea
                rows={4}
                spellCheck={false}
                className="mono"
                value={replies[activeRound]}
                onPaste={(e) => {
                  handleReplyPaste(e, activeRound);
                  setStep(2);
                }}
                onChange={(e) => {
                  setReplyAt(activeRound, e.target.value);
                  if (e.target.value.trim()) setStep(2);
                }}
                placeholder={t(
                  "直接粘贴模型的完整回答即可，超大 SSE 会自动压缩提取…",
                  "Paste the model's full response here (large SSE auto-compacts)…",
                )}
              />
            </label>

            <div className="field-row-single mb-md">
              <label className="field">
                {t(
                  "宣称模型 ID（可选，填写后自动核验是否被换模）",
                  "Claimed Model ID (optional — checks for swap)",
                )}
                <input
                  type="text"
                  className="mono"
                  autoComplete="off"
                  spellCheck={false}
                  value={claimedModel}
                  onChange={(e) => setClaimedModel(e.target.value)}
                  placeholder="claude-opus-4-6"
                />
              </label>
            </div>

            {localError && (
              <div className="inline-feedback">
                <AlertBanner
                  variant="err"
                  onDismiss={() => setLocalError(null)}
                >
                  {localError}
                </AlertBanner>
              </div>
            )}

            <div className="row-between row-wrap gap-sm mt-md">
              <div className="row gap-xs">
                {activeRound < 2 && (
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => setActiveRound((activeRound + 1) as 1 | 2)}
                  >
                    <span>
                      {t(
                        `下一轮（第 ${activeRound + 2} 轮）`,
                        `Next Round (#${activeRound + 2})`,
                      )}
                    </span>
                    <Icons.ChevronRight size={14} />
                  </button>
                )}
              </div>
              <button
                type="button"
                className="btn btn-primary"
                disabled={analyzing || filledCount === 0}
                onClick={() => void handleAnalyzeSequence()}
              >
                <span>
                  {analyzing
                    ? t("本地比对中…", "Analyzing…")
                    : t(
                        `开始离线鉴真（已贴 ${filledCount} 轮）`,
                        `Analyze Offline (${filledCount} pasted)`,
                      )}
                </span>
                {!analyzing && <Icons.ArrowRight size={14} />}
              </button>
            </div>
          </section>

          <section ref={resultCardRef} className="card">
            <div className="card-head">
              <div>
                <h2 className="card-title">
                  {t("离线鉴真结论", "Offline Authenticity Verdict")}
                </h2>
                <p className="card-desc">
                  {t(
                    "基于主副双引擎在本地交叉比对，不上传任何密钥。",
                    "Local dual-engine matching with zero API key exposure.",
                  )}
                </p>
              </div>
            </div>
            <SequenceResultPanel
              analysis={manualAnalysis}
              loading={analyzing}
              loadingTarget={claimedModel.trim() || undefined}
              mode="manual"
              onPreview={
                manualAnalysis && onPreviewReport
                  ? () => {
                      const item = buildCurrentReportInput();
                      if (item) onPreviewReport(item);
                    }
                  : undefined
              }
              onShareCard={
                manualAnalysis && onShareCard
                  ? () => {
                      const item = buildCurrentReportInput();
                      if (item) onShareCard(item);
                    }
                  : undefined
              }
              onExportPdf={
                manualAnalysis && onExportPdf
                  ? () => {
                      const item = buildCurrentReportInput();
                      if (item) onExportPdf(item);
                    }
                  : undefined
              }
              onExport={manualAnalysis ? handleExportCurrent : undefined}
              onJumpToEnroll={onJumpToEnroll}
            />
          </section>
        </div>
      )}
    </div>
  );
}

import React, { useEffect, useRef, useState } from "react";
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
  verdictAlertVariant,
} from "./detectorHelpers.ts";
import {
  exportDetectorReport,
  type DetectorHistoryItem,
  type DetectorReportInput,
} from "./detectorHistory.ts";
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
  onExportPdf,
  onRecordAnalysis,
}: KeylessSequenceTabProps) {
  const { locale, t } = useI18n();
  const [seqProtocol, setSeqProtocol] =
    useState<SequenceChallengeProtocol>("adaptive128-v2");
  const [challenge, setChallenge] = useState<SequenceChallengeSet | null>(null);
  const [claimedModel, setClaimedModel] = useState("");
  const [reply1, setReply1] = useState("");
  const [reply2, setReply2] = useState("");
  const [reply3, setReply3] = useState("");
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
      setLocalError(null);
    }
  }, [handoff]);

  useEffect(() => {
    if (selectedHistory && selectedHistory.mode === "manual") {
      setManualAnalysis(selectedHistory.analysis);
      setAnalysisCreatedAt(selectedHistory.createdAt);
      setClaimedModel(selectedHistory.claimedModel);
    }
  }, [selectedHistory]);

  const handleProtocolChange = (next: SequenceChallengeProtocol) => {
    setSeqProtocol(next);
    if (challenge && challenge.protocol !== next) {
      setChallenge(null);
      setManualAnalysis(null);
    }
    setLocalError(null);
  };

  const handleGenerateChallenge = async () => {
    onError(null);
    onStatus(null);
    setLocalError(null);
    try {
      const res = await api.detectorChallenge(seqProtocol);
      setChallenge(res.challenge);
      setManualAnalysis(null);
    } catch (err) {
      const msg = toErrorMessage(err);
      setLocalError(msg);
      onError(msg);
    }
  };

  const handleAnalyzeSequence = async () => {
    onError(null);
    onStatus(null);
    setLocalError(null);
    const outputs = [reply1, reply2, reply3]
      .map((text, idx) => ({
        text: compactPastedSequenceOutput(text),
        expectedCount: challenge?.questions[idx]?.expectedCount,
      }))
      .filter((item) => item.text.length > 0);
    if (outputs.length === 0) {
      const msg = t(
        "请至少粘贴 1 条（推荐 2 条）模型回答或原始 JSON/SSE 响应。",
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
    setter: (next: string) => void,
  ) => {
    const pasted = e.clipboardData.getData("text");
    if (pasted.length < 40_000) return;
    const compacted = compactPastedSequenceOutput(pasted);
    if (compacted.length < pasted.length) {
      e.preventDefault();
      setter(compacted);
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

  return (
    <div className="bento-2-eq">
      <section className="card">
        <div className="card-head">
          <div>
            <h2 className="card-title">
              {t("免 Key 离线盲测", "Keyless 2+1 Blind-Test")}
            </h2>
            <p className="card-desc">
              {t(
                "生成探针提示词并发送给网页版或本地终端，将回复（纯文本 / JSON / SSE）粘贴到下方即可离线比对。",
                "Generate prompts for web chats or local curl, then paste replies (plain text, JSON, or SSE) for offline matching.",
              )}
            </p>
          </div>
          <select
            aria-label={t("序列探针协议", "Sequence Protocol")}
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

        <div className="btn-row mt-0 mb-md">
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void handleGenerateChallenge()}
          >
            <span>{t("生成 2+1 探针提示词", "Generate 2+1 Challenges")}</span>
            <Icons.ArrowRight size={14} />
          </button>
          {challenge && (
            <span className="pill mono">
              {t("探针摘要", "Hash")} {challenge.challengeHash.slice(0, 12)}
            </span>
          )}
        </div>

        {challenge && (
          <div className="stack-sm mb-md">
            {challenge.questions.map((q, idx) => (
              <div key={q.id} className="panel-border">
                <div className="row-between mb-sm">
                  <span className="mono muted">
                    {t(`探针 ${idx + 1}`, `Probe ${idx + 1}`)} ·{" "}
                    {formatLanguageCode(q.language, locale)} · {q.expectedCount}{" "}
                    {t("个整数", "ints")}{" "}
                    {idx === 2 ? t("（补测用）", "(follow-up)") : ""}
                  </span>
                  <CopyButton
                    text={q.prompt}
                    label={t("复制提示词", "Copy Prompt")}
                    copiedLabel={t("已复制", "Copied")}
                    className="btn btn-secondary btn-sm"
                    onError={handleCopyError}
                  />
                </div>
                <textarea readOnly rows={4} className="mono" value={q.prompt} />
              </div>
            ))}
          </div>
        )}

        <div className="field-row-single">
          <label className="field">
            {t(
              "宣称模型 ID（可选，用于核验是否换模）",
              "Claimed Model (optional)",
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

        <div className="stack-sm">
          <label className="field">
            {t(
              "探针 1 回答（支持纯文本 / JSON / SSE，超大 SSE 自动压缩）",
              "Reply 1 (Plain / JSON / SSE — large SSE auto-compacted)",
            )}
            <textarea
              rows={3}
              spellCheck={false}
              className="mono"
              value={reply1}
              onPaste={(e) => handleReplyPaste(e, setReply1)}
              onChange={(e) => setReply1(e.target.value)}
              placeholder="[42, 219, 73, 317, ...]"
            />
          </label>
          <label className="field">
            {t("探针 2 回答（推荐填满 2 轮）", "Reply 2 (Recommended)")}
            <textarea
              rows={3}
              spellCheck={false}
              className="mono"
              value={reply2}
              onPaste={(e) => handleReplyPaste(e, setReply2)}
              onChange={(e) => setReply2(e.target.value)}
              placeholder="[137, 284, 67, 193, ...]"
            />
          </label>
          <label className="field">
            {t(
              "探针 3 回答（可选，3 轮解锁精排与闭集概率）",
              "Reply 3 (Optional — unlocks shortlist rerank & closed-set P)",
            )}
            <textarea
              rows={3}
              spellCheck={false}
              className="mono"
              value={reply3}
              onPaste={(e) => handleReplyPaste(e, setReply3)}
              onChange={(e) => setReply3(e.target.value)}
            />
          </label>
        </div>

        {localError && (
          <div className="inline-feedback">
            <AlertBanner variant="err" onDismiss={() => setLocalError(null)}>
              {localError}
            </AlertBanner>
          </div>
        )}

        <div className="btn-row">
          <button
            type="button"
            className="btn btn-primary"
            disabled={
              analyzing || (!reply1.trim() && !reply2.trim() && !reply3.trim())
            }
            onClick={() => void handleAnalyzeSequence()}
          >
            <span>
              {analyzing
                ? t("本地分析中…", "Analyzing…")
                : t("开始离线分析", "Analyze Replies")}
            </span>
            {!analyzing && <Icons.ArrowRight size={14} />}
          </button>
          {!analyzing && !reply1.trim() && !reply2.trim() && !reply3.trim() && (
            <span className="form-hint-inline warn">
              {t(
                "请先生成探针并粘贴至少 1 条（推荐 2 条）模型回复",
                "Generate prompts and paste at least 1 (recommended 2) replies",
              )}
            </span>
          )}
        </div>
      </section>

      <section ref={resultCardRef} className="card">
        <div className="card-head">
          <div>
            <h2 className="card-title">
              {t("离线分析结论", "Offline Authenticity Verdict")}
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
  );
}

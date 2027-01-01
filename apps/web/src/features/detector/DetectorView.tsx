import React, { useCallback, useEffect, useState } from "react";
import type {
  DetectorBankStatus,
  ModelFingerprintProfile,
  RunSummary,
  TargetSummary,
} from "@llmcheck/spec";
import { api } from "../../api/index.ts";
import {
  formatDateTime,
  formatProtocolLabel,
  formatVerdict,
  useI18n,
  type Locale,
} from "../../shared/i18n/index.tsx";
import {
  ActionDropdown,
  AlertBanner,
  Icons,
  ReportPreviewModal,
  ShareCardModal,
  StatusPill,
  toneForStatus,
  type AlertVariant,
  type ShareCardData,
} from "../../shared/ui/index.ts";
import { formatByteSize } from "../../shared/utils/download.ts";
import { toErrorMessage } from "../../shared/utils/errors.ts";
import { printHtmlAsPdf } from "../../shared/utils/pdf.ts";
import { ApiDetectTab } from "./ApiDetectTab.tsx";
import { BankAndBundlesTab } from "./BankAndBundlesTab.tsx";
import {
  appendDetectorHistory,
  buildDetectorHtmlReport,
  buildDetectorReportSlug,
  exportDetectorReport,
  loadDetectorHistory,
  saveDetectorHistory,
  type DetectorHistoryItem,
  type DetectorReportInput,
} from "./detectorHistory.ts";
import {
  KeylessSequenceTab,
  type KeylessHandoffPayload,
} from "./KeylessSequenceTab.tsx";

type DetectorTab = "api" | "sequence" | "bundles";

interface StatusBannerState {
  text: string;
  variant: AlertVariant;
}

export interface DetectorViewProps {
  targets: TargetSummary[];
  onRefreshTargets: () => void;
  profiles: ModelFingerprintProfile[];
  runs?: RunSummary[];
  active?: boolean;
  requestedMode?: { mode: DetectorTab; seq: number } | null;
  onRunStarted?: () => void;
  onRunsChanged?: () => void;
  onProfilesChanged: () => void;
  onOpenRun: (runId: string) => void;
  onNavigateTargets?: () => void;
}

export function DetectorView({
  targets,
  onRefreshTargets,
  profiles,
  runs = [],
  active = true,
  requestedMode,
  onRunStarted,
  onRunsChanged,
  onProfilesChanged,
  onOpenRun,
  onNavigateTargets,
}: DetectorViewProps) {
  const { locale, t } = useI18n();
  const [mode, setMode] = useState<DetectorTab>("api");
  const [visitedModes, setVisitedModes] = useState<Set<DetectorTab>>(
    () => new Set<DetectorTab>(["api"]),
  );
  const [bankStatus, setBankStatus] = useState<DetectorBankStatus | null>(null);
  const [syncingBank, setSyncingBank] = useState(false);
  const [statusBanner, setStatusBanner] = useState<StatusBannerState | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const [prefillEnrollModel, setPrefillEnrollModel] = useState<string>("");
  const [keylessHandoff] = useState<KeylessHandoffPayload | null>(null);
  const [history, setHistory] = useState<DetectorHistoryItem[]>(() =>
    loadDetectorHistory(),
  );
  const [showAllHistory, setShowAllHistory] = useState(false);
  const [selectedHistory, setSelectedHistory] =
    useState<DetectorHistoryItem | null>(null);
  const [previewItem, setPreviewItem] = useState<DetectorReportInput | null>(
    null,
  );
  const [shareCard, setShareCard] = useState<ShareCardData | null>(null);
  const [previewLocale, setPreviewLocale] = useState<Locale>(locale);

  useEffect(() => {
    setPreviewLocale(locale);
  }, [locale]);

  useEffect(() => {
    if (!requestedMode) return;
    setMode(requestedMode.mode);
    setVisitedModes((prev) =>
      prev.has(requestedMode.mode)
        ? prev
        : new Set([...prev, requestedMode.mode]),
    );
  }, [requestedMode]);

  const handleStatus = useCallback(
    (message: string | null, variant: AlertVariant = "ok") => {
      if (!message) {
        setStatusBanner(null);
        return;
      }
      setStatusBanner({ text: message, variant });
    },
    [],
  );

  useEffect(() => {
    const ac = new AbortController();
    void api
      .detectorStatus(ac.signal)
      .then((res) => {
        if (!ac.signal.aborted) {
          setBankStatus(res.status);
        }
      })
      .catch(() => undefined);
    return () => ac.abort();
  }, []);

  const selectMode = useCallback((next: DetectorTab) => {
    setMode(next);
    setError(null);
    setStatusBanner(null);
    setVisitedModes((prev) =>
      prev.has(next) ? prev : new Set([...prev, next]),
    );
  }, []);

  const handleJumpToEnroll = useCallback((modelId: string) => {
    setPrefillEnrollModel(modelId);
    setMode("bundles");
    setError(null);
    setStatusBanner(null);
    setVisitedModes((prev) =>
      prev.has("bundles") ? prev : new Set([...prev, "bundles"]),
    );
  }, []);

  const handleRecordAnalysis = useCallback(
    (entry: Omit<DetectorHistoryItem, "id" | "createdAt">) => {
      setHistory((prev) => appendDetectorHistory(prev, entry));
    },
    [],
  );

  const handleInspectHistory = (item: DetectorHistoryItem) => {
    // A saved report can be opened while the current batch is still running.
    if (item.mode === "api") {
      handleOpenPreview(item);
      return;
    }
    setSelectedHistory(item);
    selectMode("sequence");
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const handleDownloadHistoryItem = (
    item: DetectorReportInput,
    format: "md" | "json" | "html",
    targetLocale: Locale = locale,
  ) => {
    const { filename, bytes } = exportDetectorReport(
      item,
      format,
      targetLocale,
    );
    handleStatus(
      t(
        `已开始下载历史报告：${filename}（${formatByteSize(bytes)}）`,
        `Downloading report: ${filename} (${formatByteSize(bytes)})`,
      ),
      "ok",
    );
  };

  const handleOpenPreview = useCallback(
    (item: DetectorReportInput) => {
      setPreviewLocale(locale);
      setPreviewItem(item);
    },
    [locale],
  );

  const handleOpenShareCard = useCallback(
    (item: DetectorReportInput) => {
      const a = item.analysis;
      const top1 = a.primaryCandidates[0];
      const top2 = a.primaryCandidates[1];
      const pct = top1
        ? `${((top1.probability ?? top1.similarity) * 100).toFixed(1)}%`
        : `${(a.confidence * 100).toFixed(0)}%`;
      const tone = toneForStatus(a.verdict);
      const highlights: ShareCardData["highlights"] = [
        {
          text: t(
            `最接近参考模型：${top1?.modelId ?? "—"}（匹配度 ${pct}）${top2 ? `，第 2 名 ${top2.modelId}` : ""}`,
            `Top match: ${top1?.modelId ?? "—"} (${pct})${top2 ? ` · #2 ${top2.modelId}` : ""}`,
          ),
          tone: tone === "err" ? "err" : tone === "ok" ? "ok" : "warn",
        },
        ...(a.sequenceShape
          ? [
              {
                text: a.sequenceShape.modelLike
                  ? t(
                      "序列防伪门禁通过：确认为真实大语言模型采样分布",
                      "Anti-spoof shape gate passed: authentic LLM distribution",
                    )
                  : t(
                      "序列防伪门禁未通过：疑似脚本伪造或非 LLM 输出",
                      "Anti-spoof shape gate rejected: suspected non-LLM output",
                    ),
                tone: (a.sequenceShape.modelLike ? "ok" : "err") as
                  "ok" | "err",
              },
            ]
          : []),
      ];

      const numericPct = top1
        ? (top1.probability ?? top1.similarity) * 100
        : a.confidence * 100;
      setShareCard({
        kind: "authenticity",
        badge: t("模型真伪验货卡", "Model Authenticity Card"),
        title: `${item.claimedModel || a.claimedModel || "Unknown"}`,
        subtitle: `${item.endpointLabel}${item.protocol ? ` · ${item.protocol}` : ""}`,
        anonymousTitle: `${item.claimedModel || a.claimedModel || "Unknown"}`,
        anonymousSubtitle: `${t("匿名检测来源", "Anonymous Source")}${item.protocol ? ` · ${item.protocol}` : ""}`,
        verdictLabel:
          a.decision === "out_of_bank"
            ? t("参考库外模型", "Out of Bank")
            : formatVerdict(a.verdict, locale),
        verdictTone: tone,
        scoreText: pct,
        scoreSub: top1
          ? t(`匹配 ${top1.modelId}`, `Matches ${top1.modelId}`)
          : t("匹配置信度", "Confidence"),
        numericScore: Math.round(numericPct),
        dimensions: a.primaryCandidates.slice(0, 4).map((c) => ({
          label: c.modelId,
          score: Math.round((c.probability ?? c.similarity) * 100),
          tested: true,
        })),
        metrics: [
          {
            label: t("宣称模型", "Claimed"),
            value: item.claimedModel || a.claimedModel || "—",
          },
          {
            label: t("指纹 Top-1", "Fingerprint #1"),
            value: top1?.modelId ?? "—",
            tone,
          },
          {
            label: t("有效轮次", "Valid Rounds"),
            value: `${a.usedOutputs}/${a.diagnostics.length}`,
          },
          {
            label: t("Top-1/2 分差", "Top Margin"),
            value: a.topMargin !== undefined ? String(a.topMargin) : "—",
          },
        ],
        highlights,
        timestamp: formatDateTime(item.createdAt, locale),
        filename: `${buildDetectorReportSlug(item)}-card.png`,
      });
    },
    [locale, t],
  );

  const handleExportPdfItem = useCallback(
    (item: DetectorReportInput, targetLocale: Locale = locale) => {
      const html = buildDetectorHtmlReport(item, targetLocale);
      const pdfTitle = buildDetectorReportSlug(item);
      printHtmlAsPdf(html, pdfTitle);
      handleStatus(
        t(
          "已打开系统打印预览窗口，请选择「存储为 PDF」。",
          'Print preview opened — select "Save as PDF".',
        ),
        "info",
      );
    },
    [locale, t, handleStatus],
  );

  const handleRemoveHistoryItem = (id: string) => {
    setHistory((prev) => {
      const next = prev.filter((item) => item.id !== id);
      saveDetectorHistory(next);
      return next;
    });
  };

  const handleClearHistory = () => {
    saveDetectorHistory([]);
    setHistory([]);
    setShowAllHistory(false);
    setSelectedHistory(null);
  };

  const handleSyncRealBank = async (customUrl?: string) => {
    setError(null);
    setStatusBanner(null);
    setSyncingBank(true);
    try {
      const trimmed = customUrl?.trim();
      const res = await api.detectorSync(
        trimmed ? { manifestUrl: trimmed } : {},
      );
      setBankStatus(res.bankStatus);
      handleStatus(
        t(
          `已成功同步真实指纹库：${res.bankStatus.modelCount} 个模型（${res.bankStatus.version}），SHA-256 校验通过。`,
          `Synced real fingerprint bank: ${res.bankStatus.modelCount} models (${res.bankStatus.version}), SHA-256 verified.`,
        ),
        "ok",
      );
    } catch (err) {
      setError(toErrorMessage(err));
    } finally {
      setSyncingBank(false);
    }
  };

  return (
    <div className="bento-stack">
      <div className="page-header">
        <div>
          <h1 className="page-title">{t("模型验真", "Model Authenticity")}</h1>
          <p className="page-subtitle">
            {t(
              "快速识别中转站是否存在模型替换、降级或套壳；支持 API 一键直测与不交密钥的免 Key 盲测。",
              "Catch model swaps, wrappers, or silent downgrades via one-click API detection or zero-key blind testing.",
            )}
          </p>
        </div>
        <div
          className="segmented"
          role="tablist"
          aria-label={t("模型验真模式", "Authenticity mode")}
        >
          <button
            type="button"
            role="tab"
            aria-selected={mode === "api"}
            className={`segmented-btn ${mode === "api" ? "active" : ""}`}
            onClick={() => selectMode("api")}
          >
            {t("API 一键验真", "API Check")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "sequence"}
            className={`segmented-btn ${mode === "sequence" ? "active" : ""}`}
            onClick={() => selectMode("sequence")}
          >
            {t("免 Key 盲测", "Keyless Blind Test")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "bundles"}
            className={`segmented-btn ${mode === "bundles" ? "active" : ""}`}
            onClick={() => selectMode("bundles")}
          >
            {t(
              `指纹库 (${bankStatus?.modelCount ?? 0})`,
              `Bank (${bankStatus?.modelCount ?? 0})`,
            )}
          </button>
        </div>
      </div>

      {error && (
        <AlertBanner variant="err" onDismiss={() => setError(null)}>
          {error}
        </AlertBanner>
      )}

      {statusBanner && (
        <AlertBanner
          variant={statusBanner.variant}
          onDismiss={() => setStatusBanner(null)}
        >
          {statusBanner.text}
        </AlertBanner>
      )}

      {visitedModes.has("api") && (
        <div className="tab-panel" hidden={mode !== "api"}>
          <ApiDetectTab
            targets={targets}
            onRefreshTargets={onRefreshTargets}
            bankStatus={bankStatus}
            runs={runs}
            active={active && mode === "api"}
            onRunStarted={onRunStarted}
            onRunsChanged={onRunsChanged}
            onOpenRun={onOpenRun}
            onError={setError}
            onStatus={handleStatus}
            onJumpToEnroll={handleJumpToEnroll}
            onPreviewReport={handleOpenPreview}
            onShareCard={handleOpenShareCard}
            onExportPdf={(item) => handleExportPdfItem(item)}
            onRecordAnalysis={handleRecordAnalysis}
          />
        </div>
      )}

      {visitedModes.has("sequence") && (
        <div className="tab-panel" hidden={mode !== "sequence"}>
          <KeylessSequenceTab
            handoff={keylessHandoff}
            selectedHistory={selectedHistory}
            onError={setError}
            onStatus={handleStatus}
            onJumpToEnroll={handleJumpToEnroll}
            onPreviewReport={handleOpenPreview}
            onShareCard={handleOpenShareCard}
            onExportPdf={(item) => handleExportPdfItem(item)}
            onRecordAnalysis={handleRecordAnalysis}
          />
        </div>
      )}

      {visitedModes.has("bundles") && (
        <div className="tab-panel" hidden={mode !== "bundles"}>
          <BankAndBundlesTab
            onRefreshTargets={onRefreshTargets}
            targets={targets}
            profiles={profiles}
            bankStatus={bankStatus}
            syncingBank={syncingBank}
            prefillEnrollModel={prefillEnrollModel}
            onSyncBank={handleSyncRealBank}
            onBankStatusChange={setBankStatus}
            onProfilesChanged={onProfilesChanged}
            onError={setError}
            onStatus={handleStatus}
            onNavigateTargets={onNavigateTargets}
          />
        </div>
      )}

      {history.length > 0 && mode !== "bundles" && (
        <section className="card">
          <div className="card-head card-head-compact">
            <div>
              <h2 className="card-title">
                {t(
                  `最近验真记录（${history.length}）`,
                  `Recent Authenticity Checks (${history.length})`,
                )}
              </h2>
              <p className="card-desc">
                {t(
                  "已自动脱敏密钥；随时回看结论、生成鉴真长图或导出完整报告。",
                  "Credentials stripped automatically; reopen verdicts, share cards, or export reports.",
                )}
              </p>
            </div>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={handleClearHistory}
            >
              {t("清空记录", "Clear")}
            </button>
          </div>
          <div className="detector-history-list">
            {(showAllHistory ? history : history.slice(0, 8)).map((item) => {
              const top1 = item.analysis.primaryCandidates[0]?.modelId ?? "—";
              const topPct = item.analysis.primaryCandidates[0]
                ? `${((item.analysis.primaryCandidates[0].probability ?? item.analysis.primaryCandidates[0].similarity) * 100).toFixed(0)}%`
                : null;
              return (
                <div key={item.id} className="detector-history-row">
                  <div className="stack-xs min-w-0">
                    <div className="row row-wrap gap-sm">
                      <strong className="mono">{item.claimedModel}</strong>
                      <span className="muted">→</span>
                      <span className="mono">
                        {top1}
                        {topPct ? ` (${topPct})` : ""}
                      </span>
                      <StatusPill
                        label={formatVerdict(item.analysis.verdict, locale)}
                        tone={toneForStatus(item.analysis.verdict)}
                      />
                    </div>
                    <div className="muted text-xs">
                      {formatDateTime(item.createdAt, locale)} ·{" "}
                      {item.endpointLabel}
                      {item.protocol
                        ? ` · ${formatProtocolLabel(item.protocol, locale)}`
                        : ""}{" "}
                      · {item.analysis.usedOutputs}/
                      {item.analysis.diagnostics.length}
                    </div>
                  </div>
                  <div className="row gap-xs shrink-0">
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => handleInspectHistory(item)}
                    >
                      {item.mode === "api"
                        ? t("查看", "View")
                        : t("载入", "Open")}
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => handleOpenShareCard(item)}
                    >
                      <Icons.Share size={12} />
                      <span>{t("长图", "Card")}</span>
                    </button>
                    <ActionDropdown
                      label={t("导出", "Export")}
                      icon={<Icons.Download size={12} />}
                      items={[
                        {
                          id: "preview",
                          label: t("预览正式报告", "Preview Report"),
                          icon: <Icons.FileText size={13} />,
                          onClick: () => handleOpenPreview(item),
                        },
                        {
                          id: "pdf",
                          label: t("导出 PDF", "Print / PDF"),
                          hint: ".pdf",
                          icon: <Icons.Printer size={13} />,
                          dividerBefore: true,
                          onClick: () => handleExportPdfItem(item),
                        },
                        {
                          id: "html",
                          label: t("网页报告", "HTML Report"),
                          hint: ".html",
                          icon: <Icons.Download size={13} />,
                          onClick: () =>
                            handleDownloadHistoryItem(item, "html"),
                        },
                        {
                          id: "md",
                          label: "Markdown",
                          hint: ".md",
                          icon: <Icons.Download size={13} />,
                          onClick: () => handleDownloadHistoryItem(item, "md"),
                        },
                        {
                          id: "json",
                          label: t("原始数据", "Raw JSON"),
                          hint: ".json",
                          icon: <Icons.Download size={13} />,
                          onClick: () =>
                            handleDownloadHistoryItem(item, "json"),
                        },
                        {
                          id: "delete",
                          label: t("删除此条记录", "Delete Entry"),
                          icon: <Icons.X size={13} />,
                          danger: true,
                          dividerBefore: true,
                          onClick: () => handleRemoveHistoryItem(item.id),
                        },
                      ]}
                    />
                  </div>
                </div>
              );
            })}
          </div>
          {history.length > 8 && (
            <button
              type="button"
              className="btn btn-secondary btn-sm mt-md"
              aria-expanded={showAllHistory}
              onClick={() => setShowAllHistory(!showAllHistory)}
            >
              {showAllHistory
                ? t("收起记录", "Show less")
                : t(
                    `查看全部 ${history.length} 条记录`,
                    `Show all ${history.length} checks`,
                  )}
            </button>
          )}
        </section>
      )}

      {previewItem && (
        <ReportPreviewModal
          open={Boolean(previewItem)}
          title={t(
            `模型真伪检测报告 — ${previewItem.claimedModel || previewItem.analysis.claimedModel || "未命名"}`,
            `Authenticity Report — ${previewItem.claimedModel || previewItem.analysis.claimedModel || "Model"}`,
          )}
          subtitle={`${formatDateTime(previewItem.createdAt, locale)} · ${previewItem.endpointLabel || t("免 Key 离线盲测", "Keyless Offline")}`}
          pdfFilename={buildDetectorReportSlug(previewItem)}
          html={buildDetectorHtmlReport(previewItem, previewLocale, {
            embedded: true,
          })}
          reportLocale={previewLocale}
          onReportLocaleChange={setPreviewLocale}
          onDownloadHtml={() =>
            handleDownloadHistoryItem(previewItem, "html", previewLocale)
          }
          onDownloadMd={() =>
            handleDownloadHistoryItem(previewItem, "md", previewLocale)
          }
          onDownloadJson={() =>
            handleDownloadHistoryItem(previewItem, "json", previewLocale)
          }
          onClose={() => setPreviewItem(null)}
        />
      )}

      <ShareCardModal data={shareCard} onClose={() => setShareCard(null)} />
    </div>
  );
}

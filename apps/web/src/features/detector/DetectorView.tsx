import React, { useCallback, useEffect, useState } from "react";
import type {
  DetectorBankStatus,
  ModelFingerprintProfile,
  RunSummary,
  SequenceChallengeProtocol,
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
  AlertBanner,
  Icons,
  ReportPreviewModal,
  StatusPill,
  toneForStatus,
  type AlertVariant,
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
import { LocalCliTab } from "./LocalCliTab.tsx";

type DetectorTab = "api" | "sequence" | "local-cli" | "bundles";

interface StatusBannerState {
  text: string;
  variant: AlertVariant;
}

export interface DetectorViewProps {
  targets: TargetSummary[];
  profiles: ModelFingerprintProfile[];
  runs?: RunSummary[];
  active?: boolean;
  onRunStarted?: () => void;
  onRunsChanged?: () => void;
  onProfilesChanged: () => void;
  onOpenRun: (runId: string) => void;
  onNavigateTargets?: () => void;
}

export function DetectorView({
  targets,
  profiles,
  runs = [],
  active = true,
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
  const [keylessHandoff, setKeylessHandoff] =
    useState<KeylessHandoffPayload | null>(null);
  const [history, setHistory] = useState<DetectorHistoryItem[]>(() =>
    loadDetectorHistory(),
  );
  const [selectedHistory, setSelectedHistory] =
    useState<DetectorHistoryItem | null>(null);
  const [previewItem, setPreviewItem] = useState<DetectorReportInput | null>(
    null,
  );
  const [previewLocale, setPreviewLocale] = useState<Locale>(locale);

  useEffect(() => {
    setPreviewLocale(locale);
  }, [locale]);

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

  const handleHandoffToKeyless = useCallback(
    (protocol: SequenceChallengeProtocol, claimedModel: string) => {
      setKeylessHandoff({ protocol, claimedModel, nonce: Date.now() });
      selectMode("sequence");
    },
    [selectMode],
  );

  const handleRecordAnalysis = useCallback(
    (entry: Omit<DetectorHistoryItem, "id" | "createdAt">) => {
      setHistory((prev) => appendDetectorHistory(prev, entry));
    },
    [],
  );

  const handleInspectHistory = (item: DetectorHistoryItem) => {
    setSelectedHistory(item);
    selectMode(item.mode === "manual" ? "sequence" : "api");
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

  const handleExportPdfItem = useCallback(
    (item: DetectorReportInput, targetLocale: Locale = locale) => {
      const html = buildDetectorHtmlReport(item, targetLocale);
      const pdfTitle = buildDetectorReportSlug(item);
      printHtmlAsPdf(html, pdfTitle);
      handleStatus(
        t(
          "已打开 PDF 打印预览，请在弹出窗口中选择「另存为 PDF」保存正式排版报告。",
          "Opened PDF print preview — choose 'Save as PDF' to save the formatted A4 report.",
        ),
        "info",
      );
    },
    [handleStatus, locale, t],
  );

  const handleRemoveHistoryItem = (id: string) => {
    setHistory((prev) => {
      const next = prev.filter((item) => item.id !== id);
      saveDetectorHistory(next);
      return next;
    });
  };

  const handleClearHistory = () => {
    setHistory([]);
    saveDetectorHistory([]);
  };

  const handleSyncRealBank = useCallback(
    async (customUrl?: string) => {
      setError(null);
      setStatusBanner(null);
      setSyncingBank(true);
      try {
        const trimmedUrl = customUrl?.trim();
        const res = await api.detectorSync(
          trimmedUrl ? { manifestUrl: trimmedUrl } : {},
        );
        setBankStatus(res.bankStatus);
        handleStatus(
          t(
            `已同步最新真实指纹库：${res.modelCount} 个真实模型（版本 ${res.version}，SHA-256 校验通过 ${res.sha256.slice(0, 12)}…）`,
            `Synced real reference bank: ${res.modelCount} models (${res.version}, SHA-256 verified ${res.sha256.slice(0, 12)}…)`,
          ),
          "ok",
        );
      } catch (err) {
        setError(
          t(
            `同步真实指纹库失败：${toErrorMessage(err)}`,
            `Failed to sync real bank: ${toErrorMessage(err)}`,
          ),
        );
      } finally {
        setSyncingBank(false);
      }
    },
    [handleStatus, t],
  );

  return (
    <div className="bento-stack">
      <div className="page-header">
        <div>
          <h1 className="page-title">
            {t("模型真伪检测", "Model Authenticity Detector")}
          </h1>
          <p className="page-subtitle">
            {t(
              "快速识别中转站是否存在模型替换、降级或套壳，支持 API 直测、免 Key 盲测与一键导出报告。",
              "Verify whether a relay serves the claimed model via quick API probes, keyless blind-tests, or 7-engine forensics.",
            )}
          </p>
        </div>
        <div
          className="segmented"
          role="tablist"
          aria-label={t("检测模式", "Detector mode")}
        >
          <button
            type="button"
            role="tab"
            aria-selected={mode === "api"}
            className={`segmented-btn ${mode === "api" ? "active" : ""}`}
            onClick={() => selectMode("api")}
          >
            {t("API 检测", "API Detect")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "sequence"}
            className={`segmented-btn ${mode === "sequence" ? "active" : ""}`}
            onClick={() => selectMode("sequence")}
          >
            {t("免 Key 盲测", "Keyless 2+1")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "local-cli"}
            className={`segmented-btn ${mode === "local-cli" ? "active" : ""}`}
            onClick={() => selectMode("local-cli")}
          >
            {t("本机零密钥命令", "Zero-Key CLI")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "bundles"}
            className={`segmented-btn ${mode === "bundles" ? "active" : ""}`}
            onClick={() => selectMode("bundles")}
          >
            {t(
              `指纹库 (${bankStatus?.modelCount ?? profiles.length})`,
              `Banks (${bankStatus?.modelCount ?? profiles.length})`,
            )}
          </button>
        </div>
      </div>

      {bankStatus?.source === "builtin-starter" && (
        <AlertBanner
          variant="warn"
          className="alert-banner-center"
          action={
            <button
              type="button"
              className="btn btn-primary shrink-0"
              disabled={syncingBank}
              onClick={() => void handleSyncRealBank()}
            >
              {syncingBank
                ? t("同步并校验 SHA-256 中…", "Syncing & verifying…")
                : t("同步真实 90+ 模型指纹库", "Sync Real 90+ Model Bank")}
            </button>
          }
        >
          {t(
            "当前仅加载了内置 9 模型演示库，建议同步上游 90+ 模型真实指纹库以获得生产级准确率。",
            "Using the 9-model offline starter bank. Sync the 90+ real model reference bank for production accuracy.",
          )}
        </AlertBanner>
      )}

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
            bankStatus={bankStatus}
            runs={runs}
            active={active && mode === "api"}
            onRunStarted={onRunStarted}
            onRunsChanged={onRunsChanged}
            selectedHistory={selectedHistory}
            onOpenRun={onOpenRun}
            onError={setError}
            onStatus={handleStatus}
            onJumpToEnroll={handleJumpToEnroll}
            onPreviewReport={handleOpenPreview}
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
            onExportPdf={(item) => handleExportPdfItem(item)}
            onRecordAnalysis={handleRecordAnalysis}
          />
        </div>
      )}

      {visitedModes.has("local-cli") && (
        <div className="tab-panel" hidden={mode !== "local-cli"}>
          <LocalCliTab
            onError={setError}
            onHandoffToKeyless={handleHandoffToKeyless}
          />
        </div>
      )}

      {visitedModes.has("bundles") && (
        <div className="tab-panel" hidden={mode !== "bundles"}>
          <BankAndBundlesTab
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
                  `最近检测历史（${history.length}）`,
                  `Recent Detections (${history.length})`,
                )}
              </h2>
              <p className="card-desc">
                {t(
                  "仅保存在本地浏览器（不含密钥），支持随时回看结论或一键下载报告。",
                  "Stored locally without credentials; reopen any verdict or export a report anytime.",
                )}
              </p>
            </div>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={handleClearHistory}
            >
              {t("清空记录", "Clear History")}
            </button>
          </div>
          <div className="detector-history-list">
            {history.slice(0, 10).map((item) => {
              const top1 = item.analysis.primaryCandidates[0]?.modelId ?? "—";
              return (
                <div key={item.id} className="detector-history-row">
                  <div className="stack-xs">
                    <div className="row row-wrap gap-sm">
                      <strong className="mono">{item.claimedModel}</strong>
                      <span className="muted">→</span>
                      <span className="mono">{top1}</span>
                      <StatusPill
                        label={formatVerdict(item.analysis.verdict, locale)}
                        tone={toneForStatus(item.analysis.verdict)}
                      />
                    </div>
                    <div className="muted text-sm">
                      {formatDateTime(item.createdAt, locale)} ·{" "}
                      {item.endpointLabel}
                      {item.protocol
                        ? ` · ${formatProtocolLabel(item.protocol, locale)}`
                        : ""}{" "}
                      · {item.analysis.usedOutputs}/
                      {item.analysis.diagnostics.length}
                    </div>
                  </div>
                  <div className="export-bar">
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={() => handleOpenPreview(item)}
                    >
                      <Icons.FileText size={12} />
                      <span>{t("预览报告", "Preview")}</span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => handleExportPdfItem(item)}
                    >
                      <Icons.Printer size={12} />
                      <span>PDF</span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => handleInspectHistory(item)}
                    >
                      {t("载入", "Load")}
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => handleDownloadHistoryItem(item, "html")}
                    >
                      <Icons.Download size={12} />
                      <span>HTML</span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => handleDownloadHistoryItem(item, "md")}
                    >
                      <Icons.Download size={12} />
                      <span>MD</span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => handleDownloadHistoryItem(item, "json")}
                    >
                      <Icons.Download size={12} />
                      <span>JSON</span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      title={t("删除此条本地记录", "Remove local entry")}
                      aria-label={t("删除记录", "Remove entry")}
                      onClick={() => handleRemoveHistoryItem(item.id)}
                    >
                      <Icons.X size={13} />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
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
    </div>
  );
}

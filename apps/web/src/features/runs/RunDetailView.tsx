import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  BaselineRecord,
  CaseTrajectoryArtifact,
  ReportExportFormat,
  RunDetail,
  RunEvent,
  RunSummary,
  WireExchange,
} from "@llmcheck/spec";
import { api } from "../../api/index.ts";
import { useRunStream } from "../../hooks/index.ts";
import { LiveExecutionPanel } from "../../shared/live/LiveExecutionPanel.tsx";
import {
  formatDateTime,
  formatProtocolLabel,
  formatStatus,
  useI18n,
  type Locale,
} from "../../shared/i18n/index.tsx";
import {
  AlertBanner,
  EmptyState,
  Icons,
  LoadingState,
  ReportPreviewModal,
  StatusPill,
  toneForStatus,
} from "../../shared/ui/index.ts";
import {
  downloadTextFile,
  formatByteSize,
} from "../../shared/utils/download.ts";
import { toErrorMessage } from "../../shared/utils/errors.ts";
import { printHtmlAsPdf } from "../../shared/utils/pdf.ts";
import { BaselineDiffTab } from "./BaselineDiffTab.tsx";
import { CasesDiagnosticsTab } from "./CasesDiagnosticsTab.tsx";
import { CompareOutputsTab } from "./CompareOutputsTab.tsx";
import { EvaluationReportTab } from "./EvaluationReportTab.tsx";
import { FingerprintForensicsSection } from "./FingerprintForensicsSection.tsx";
import { LatencyWaterfallTab } from "./LatencyWaterfallTab.tsx";
import {
  buildRunHtmlReport,
  buildRunMarkdownReport,
} from "./runReportRenderer.ts";
import { RunSummaryStrip } from "./RunSummaryStrip.tsx";
import { ScorecardBar } from "./ScorecardBar.tsx";
import { TrajectoriesTimelineTab } from "./TrajectoriesTimelineTab.tsx";
import { WireInspectorTab } from "./WireInspectorTab.tsx";

type DetailSection =
  | "evaluation"
  | "cases"
  | "compare"
  | "waterfall"
  | "wires"
  | "trajectories"
  | "diff";
type RunStatusFilter = "all" | "completed" | "failed" | "cancelled";

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

function gradeTone(run: RunSummary): "ok" | "warn" | "err" | "neutral" {
  if (run.status === "cancelled" || run.status === "aborted_on_restart") {
    return "neutral";
  }
  if (run.evaluation) {
    if (run.evaluation.verdict === "pass") return "ok";
    if (run.evaluation.verdict === "warn") return "warn";
    return "err";
  }
  if (run.status === "failed" || run.scorecard.grade === "F") {
    return "err";
  }
  if (run.scorecard.grade === "A" || run.scorecard.grade === "B") {
    return "ok";
  }
  if (run.scorecard.grade === "N/A") {
    return "neutral";
  }
  return "warn";
}

export interface RunDetailViewProps {
  runs: RunSummary[];
  selectedRunId: string | null;
  onSelectRun: (id: string) => void;
  onRefreshRuns?: () => void;
  onNavigateWorkbench: () => void;
}

export function RunDetailView({
  runs,
  selectedRunId,
  onSelectRun,
  onRefreshRuns,
  onNavigateWorkbench,
}: RunDetailViewProps) {
  const { locale, t } = useI18n();
  const [detail, setDetail] = useState<RunDetail | null>(null);
  const [wires, setWires] = useState<WireExchange[]>([]);
  const [timeline, setTimeline] = useState<RunEvent[]>([]);
  const [artifacts, setArtifacts] = useState<CaseTrajectoryArtifact[]>([]);
  const [baselines, setBaselines] = useState<BaselineRecord[]>([]);
  const [selectedWire, setSelectedWire] = useState<WireExchange | null>(null);
  const [section, setSection] = useState<DetailSection>("cases");
  const [loadingRun, setLoadingRun] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [exportNotice, setExportNotice] = useState<string | null>(null);
  const [exportingKey, setExportingKey] = useState<string | null>(null);
  const [partialErrors, setPartialErrors] = useState<string[]>([]);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewLocale, setPreviewLocale] = useState<Locale>(locale);
  const [reloadSeq, setReloadSeq] = useState(0);
  const [cancellingRun, setCancellingRun] = useState(false);

  const {
    activeRunId: streamingRunId,
    liveState,
    streamError: liveStreamError,
    startStream,
    stopStream,
    clearLogs: clearLiveState,
    clearError: clearLiveStreamError,
  } = useRunStream();

  useEffect(() => {
    setPreviewLocale(locale);
  }, [locale]);

  useEffect(() => {
    if (section === "evaluation" && detail && !detail.evaluation) {
      setSection("cases");
    }
  }, [section, detail]);

  const [runQuery, setRunQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<RunStatusFilter>("all");

  const effectiveRunId = selectedRunId ?? runs[0]?.id ?? null;

  const runStatusCounts = useMemo(() => {
    const counts: Record<RunStatusFilter, number> = {
      all: runs.length,
      completed: 0,
      failed: 0,
      cancelled: 0,
    };
    for (const run of runs) {
      if (run.status === "completed") counts.completed += 1;
      if (
        run.status === "failed" ||
        run.scorecard.grade === "F" ||
        run.caseFailed > 0 ||
        run.evaluation?.verdict === "fail"
      ) {
        counts.failed += 1;
      }
      if (run.status === "cancelled" || run.status === "aborted_on_restart") {
        counts.cancelled += 1;
      }
    }
    return counts;
  }, [runs]);

  const filteredRuns = useMemo(() => {
    const q = runQuery.trim().toLowerCase();
    return runs.filter((run) => {
      if (statusFilter === "completed" && run.status !== "completed") {
        return false;
      }
      if (
        statusFilter === "failed" &&
        run.status !== "failed" &&
        run.scorecard.grade !== "F" &&
        run.caseFailed === 0 &&
        run.evaluation?.verdict !== "fail"
      ) {
        return false;
      }
      if (
        statusFilter === "cancelled" &&
        run.status !== "cancelled" &&
        run.status !== "aborted_on_restart"
      ) {
        return false;
      }
      if (!q) return true;
      return (
        run.id.toLowerCase().includes(q) ||
        run.targetName.toLowerCase().includes(q) ||
        run.models.some((m) => m.toLowerCase().includes(q))
      );
    });
  }, [runs, runQuery, statusFilter]);

  const refreshBaselines = useCallback(async (signal?: AbortSignal) => {
    try {
      const res = await api.listBaselines(signal);
      if (!signal?.aborted) {
        setBaselines(res.baselines);
      }
    } catch (err) {
      if (!signal?.aborted && !isAbortError(err)) {
        setPartialErrors((prev) => [
          ...prev.filter((item) => !item.startsWith("baselines:")),
          `baselines: ${toErrorMessage(err)}`,
        ]);
      }
    }
  }, []);

  useEffect(() => {
    const ac = new AbortController();
    void refreshBaselines(ac.signal);
    return () => ac.abort();
  }, [refreshBaselines]);

  useEffect(() => {
    if (!effectiveRunId) {
      setLoadingRun(false);
      setDetail(null);
      setWires([]);
      setTimeline([]);
      setArtifacts([]);
      setSelectedWire(null);
      setError(null);
      setPartialErrors([]);
      return;
    }

    const ac = new AbortController();
    setLoadingRun(true);
    setDetail(null);
    setWires([]);
    setTimeline([]);
    setArtifacts([]);
    setSelectedWire(null);
    setError(null);
    setPartialErrors([]);

    void Promise.allSettled([
      api.getRun(effectiveRunId, ac.signal),
      api.getWires(effectiveRunId, undefined, ac.signal),
      api.getTimeline(effectiveRunId, ac.signal),
      api.listArtifacts(effectiveRunId, ac.signal),
    ]).then(([runRes, wiresRes, timelineRes, artifactsRes]) => {
      if (ac.signal.aborted) return;

      if (runRes.status === "fulfilled") {
        const loaded = runRes.value.run;
        setDetail(loaded);
        if (loaded.evaluation) {
          if (loaded.evaluation.ruleResults.length > 0) {
            setSection("evaluation");
          } else if (loaded.cases.some((c) => c.suiteId === "scenario")) {
            setSection("compare");
          } else {
            setSection("evaluation");
          }
        } else {
          setSection((prev) => (prev === "evaluation" ? "cases" : prev));
        }
      } else if (!isAbortError(runRes.reason)) {
        setError(toErrorMessage(runRes.reason));
      }

      const secondaryErrors: string[] = [];

      if (wiresRes.status === "fulfilled") {
        setWires(wiresRes.value.wires);
        setSelectedWire(wiresRes.value.wires[0] ?? null);
      } else if (!isAbortError(wiresRes.reason)) {
        secondaryErrors.push(`wires: ${toErrorMessage(wiresRes.reason)}`);
      }

      if (timelineRes.status === "fulfilled") {
        setTimeline(timelineRes.value.events);
      } else if (!isAbortError(timelineRes.reason)) {
        secondaryErrors.push(`timeline: ${toErrorMessage(timelineRes.reason)}`);
      }

      if (artifactsRes.status === "fulfilled") {
        setArtifacts(artifactsRes.value.artifacts);
      } else if (!isAbortError(artifactsRes.reason)) {
        secondaryErrors.push(
          `artifacts: ${toErrorMessage(artifactsRes.reason)}`,
        );
      }

      if (secondaryErrors.length > 0) {
        setPartialErrors(secondaryErrors);
      }

      setLoadingRun(false);
    });

    return () => ac.abort();
  }, [effectiveRunId, reloadSeq]);

  const runningDetailId = detail?.status === "running" ? detail.id : null;
  const onRefreshRunsRef = useRef(onRefreshRuns);
  onRefreshRunsRef.current = onRefreshRuns;

  useEffect(() => {
    if (runningDetailId) {
      setCancellingRun(false);
      startStream(runningDetailId, {
        locale,
        onCompleted: () => {
          setCancellingRun(false);
          setReloadSeq((n) => n + 1);
          onRefreshRunsRef.current?.();
        },
      });
      return () => {
        stopStream();
      };
    }
    stopStream();
    clearLiveState();
    return undefined;
  }, [runningDetailId, locale, startStream, stopStream, clearLiveState]);

  const handleCancelActiveRun = useCallback(async () => {
    if (!detail || detail.status !== "running") return;
    setCancellingRun(true);
    try {
      await api.cancelRun(detail.id);
    } catch (err) {
      setCancellingRun(false);
      setError(toErrorMessage(err));
    }
  }, [detail]);

  const handleCopyError = useCallback(() => {
    setError(
      t(
        "当前浏览器环境不支持自动复制剪贴板。",
        "Clipboard API unavailable in this browser context.",
      ),
    );
  }, [t]);

  const handleExportRun = async (
    runId: string,
    format: ReportExportFormat,
    targetLocale: Locale = locale,
  ) => {
    const key = `${runId}:${format}`;
    setError(null);
    setExportNotice(null);
    setExportingKey(key);
    try {
      if (format === "html" || format === "md" || format === "json") {
        let targetDetail = detail && detail.id === runId ? detail : null;
        let targetWires = detail && detail.id === runId ? wires : [];
        let targetEvents = detail && detail.id === runId ? timeline : [];
        const targetArtifacts = detail && detail.id === runId ? artifacts : [];
        if (!targetDetail) {
          const [runRes, wiresRes, timelineRes] = await Promise.allSettled([
            api.getRun(runId),
            format === "html" ? api.getWires(runId) : Promise.resolve(null),
            format === "html" ? api.getTimeline(runId) : Promise.resolve(null),
          ]);
          if (runRes.status === "fulfilled") {
            targetDetail = runRes.value.run;
          }
          if (wiresRes.status === "fulfilled" && wiresRes.value) {
            targetWires = wiresRes.value.wires;
          }
          if (timelineRes.status === "fulfilled" && timelineRes.value) {
            targetEvents = timelineRes.value.events;
          }
        }
        if (targetDetail) {
          const filename = `llmcheck-${targetDetail.id}.${format}`;
          const content =
            format === "html"
              ? buildRunHtmlReport(targetDetail, {
                  wires: targetWires,
                  events: targetEvents,
                  artifacts: targetArtifacts,
                  locale: targetLocale,
                })
              : format === "md"
                ? buildRunMarkdownReport(
                    targetDetail,
                    targetLocale,
                    targetWires,
                  )
                : JSON.stringify(
                    {
                      run: targetDetail,
                      wires: targetWires,
                      timeline: targetEvents,
                      artifacts: targetArtifacts,
                    },
                    null,
                    2,
                  );
          const mime =
            format === "html"
              ? "text/html;charset=utf-8"
              : format === "md"
                ? "text/markdown;charset=utf-8"
                : "application/json;charset=utf-8";
          const bytes = downloadTextFile(content, filename, mime);
          setExportNotice(
            t(
              `已开始下载历史报告：${filename}（${formatByteSize(bytes)}）`,
              `Downloading report: ${filename} (${formatByteSize(bytes)})`,
            ),
          );
          return;
        }
      }
      const { filename, bytes } = await api.downloadExport(
        runId,
        format,
        targetLocale,
      );
      setExportNotice(
        t(
          `已开始下载历史报告：${filename}（${formatByteSize(bytes)}）`,
          `Downloading report: ${filename} (${formatByteSize(bytes)})`,
        ),
      );
    } catch (err) {
      setError(
        t(
          `下载报告失败：${toErrorMessage(err)}`,
          `Report download failed: ${toErrorMessage(err)}`,
        ),
      );
    } finally {
      setExportingKey(null);
    }
  };

  const handleExportPdf = (targetLocale: Locale = locale) => {
    if (!detail) return;
    setError(null);
    const html = buildRunHtmlReport(detail, {
      wires,
      events: timeline,
      artifacts,
      locale: targetLocale,
    });
    const pdfTitle =
      targetLocale === "zh"
        ? `LLMCheck-审计报告-${detail.targetName}-${detail.id}`
        : `LLMCheck-Audit-Report-${detail.targetName}-${detail.id}`;
    printHtmlAsPdf(html, pdfTitle);
    setExportNotice(
      t(
        "已打开 PDF 打印预览，请在弹出窗口中选择「另存为 PDF」保存正式 A4 报告。",
        "Opened PDF print preview — choose 'Save as PDF' to save the formatted A4 report.",
      ),
    );
  };

  return (
    <div className="bento-stack">
      <div className="page-header">
        <div>
          <h1 className="page-title">
            {t("历史报告与取证", "History & Forensic Reports")}
          </h1>
          <p className="page-subtitle">
            {t(
              "按目标或模型检索历史运行记录，预览正式审计报告并支持导出 PDF / HTML / Markdown / JSON / JUnit。",
              "Browse past audit runs, preview formal audit reports, and export PDF, HTML, Markdown, JSON, or JUnit.",
            )}
          </p>
        </div>
      </div>

      {error && (
        <AlertBanner variant="err" onDismiss={() => setError(null)}>
          {error}
        </AlertBanner>
      )}

      {exportNotice && (
        <AlertBanner variant="ok" onDismiss={() => setExportNotice(null)}>
          {exportNotice}
        </AlertBanner>
      )}

      {partialErrors.length > 0 && (
        <AlertBanner variant="warn" onDismiss={() => setPartialErrors([])}>
          {t(
            `部分取证附属数据加载失败：${partialErrors.join("；")}`,
            `Some auxiliary evidence failed to load: ${partialErrors.join("; ")}`,
          )}
        </AlertBanner>
      )}

      {!effectiveRunId ? (
        <section className="card">
          <EmptyState
            icon={<Icons.FileSearch size={18} />}
            title={t("暂无审计运行记录", "No audit runs recorded yet")}
            description={t(
              "前往审计工作台或模型真伪检测发起探测后，这里将保存历史记录并支持报告导出。",
              "Launch an audit from Workbench or Model Detector to capture history and export reports.",
            )}
            action={
              <button
                type="button"
                className="btn btn-primary"
                onClick={onNavigateWorkbench}
              >
                <span>{t("前往审计工作台", "Open Workbench")}</span>
                <Icons.ArrowRight size={14} />
              </button>
            }
          />
        </section>
      ) : (
        <div className="runs-shell">
          {/* Left Master History Rail */}
          <aside
            className="runs-rail"
            aria-label={t("历史运行记录列表", "Historical audit runs")}
          >
            <div className="row-between gap-sm">
              <strong className="text-sm">
                {t(
                  `历史记录（${filteredRuns.length}/${runs.length}）`,
                  `History (${filteredRuns.length}/${runs.length})`,
                )}
              </strong>
            </div>
            <div className="input-search-wrap">
              <input
                type="search"
                value={runQuery}
                onChange={(e) => setRunQuery(e.target.value)}
                placeholder={t(
                  "搜索目标、模型或 ID…",
                  "Filter target, model, ID…",
                )}
                aria-label={t("筛选历史记录", "Filter historical runs")}
              />
              <span className="input-search-icon">
                <Icons.Search size={14} />
              </span>
            </div>
            <div className="chip-group m-0">
              {(
                [
                  ["all", t("全部", "All")],
                  ["completed", t("已完成", "Done")],
                  ["failed", t("异常", "Failed")],
                  ["cancelled", t("已取消", "Cancelled")],
                ] as [RunStatusFilter, string][]
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  className={`chip ${statusFilter === id ? "selected" : ""}${id !== "all" && runStatusCounts[id] === 0 ? " chip-zero" : ""}`}
                  onClick={() => setStatusFilter(id)}
                >
                  <span>{label}</span>
                  <span className="chip-count">{runStatusCounts[id]}</span>
                </button>
              ))}
            </div>

            <div className="runs-list">
              {filteredRuns.length === 0 ? (
                <div className="muted text-center p-md">
                  {t("无匹配的历史记录", "No matching runs")}
                </div>
              ) : (
                filteredRuns.map((run) => {
                  const isActive = run.id === effectiveRunId;
                  const dlKey = `${run.id}:html`;
                  const isExporting = exportingKey === dlKey;
                  return (
                    <div
                      key={run.id}
                      className={`run-list-item${isActive ? " active" : ""}`}
                    >
                      <button
                        type="button"
                        className="run-list-select"
                        aria-current={isActive ? "true" : undefined}
                        onClick={() => onSelectRun(run.id)}
                      >
                        <div className="row-between gap-sm">
                          <span
                            className="run-list-title"
                            title={run.targetName}
                          >
                            {run.targetName}
                          </span>
                          <StatusPill
                            label={
                              run.evaluation
                                ? `${run.evaluation.verdictLabel} · ${run.evaluation.customScore}`
                                : run.scorecard.grade !== "N/A"
                                  ? `${run.scorecard.grade} · ${run.scorecard.overall}`
                                  : formatStatus(run.status, locale)
                            }
                            tone={gradeTone(run)}
                            mono
                          />
                        </div>
                        <div className="run-list-meta">
                          <span
                            className="mono truncate"
                            title={run.models.join(", ") || run.id}
                          >
                            {run.models.join(", ") || run.id}
                          </span>
                        </div>
                        {run.testSetName && (
                          <div className="run-list-meta">
                            <span className="pill mono truncate">
                              {run.testSetName}
                            </span>
                          </div>
                        )}
                      </button>
                      <div className="run-list-actions">
                        <span className="muted text-xs">
                          {formatDateTime(run.createdAt, locale)}
                        </span>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={isExporting}
                          title={t(
                            "一键下载 HTML 报告",
                            "Download HTML report",
                          )}
                          onClick={() => void handleExportRun(run.id, "html")}
                        >
                          <Icons.Download size={12} />
                          <span>
                            {isExporting
                              ? t("下载中…", "Saving…")
                              : t("报告", "Report")}
                          </span>
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </aside>

          {/* Right Detail Panel */}
          <div className="bento-stack">
            {loadingRun ? (
              <section className="card">
                <LoadingState
                  message={t(
                    "正在加载运行详情与取证证据…",
                    "Loading run details & forensic evidence…",
                  )}
                />
              </section>
            ) : !detail ? (
              <section className="card">
                <EmptyState
                  icon={<Icons.FileSearch size={18} />}
                  title={t("未能加载该运行记录", "Unable to load selected run")}
                  description={t(
                    "请从左侧选择其他历史运行记录，或前往审计工作台发起新的探测。",
                    "Select another run on the left or launch a new audit from the Workbench.",
                  )}
                  action={
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={onNavigateWorkbench}
                    >
                      <span>{t("前往审计工作台", "Open Workbench")}</span>
                      <Icons.ArrowRight size={14} />
                    </button>
                  }
                />
              </section>
            ) : (
              <>
                {detail.status === "running" && (
                  <LiveExecutionPanel
                    state={liveState}
                    activeRunId={streamingRunId ?? detail.id}
                    streamError={liveStreamError}
                    cancelling={cancellingRun}
                    onCancel={() => void handleCancelActiveRun()}
                    onDismissError={clearLiveStreamError}
                  />
                )}

                {/* Run Summary Header + Working Export Bar */}
                <section className="card card-compact">
                  <div className="row-between row-wrap gap-md">
                    <div className="stack-xs">
                      <div className="row row-wrap gap-sm">
                        <strong className="text-base-strong">
                          {detail.targetName}
                        </strong>
                        <span className="pill mono">{detail.id}</span>
                        {detail.testSetName && (
                          <span className="pill mono">
                            {detail.testSetName}@v{detail.testSetVersion ?? 1}
                          </span>
                        )}
                        <StatusPill
                          label={formatStatus(detail.status, locale)}
                          tone={toneForStatus(detail.status)}
                        />
                        {detail.evaluation && (
                          <StatusPill
                            label={`${detail.evaluation.verdictLabel} · ${detail.evaluation.customScore}/100`}
                            tone={
                              detail.evaluation.verdict === "pass"
                                ? "ok"
                                : detail.evaluation.verdict === "warn"
                                  ? "warn"
                                  : "err"
                            }
                          />
                        )}
                      </div>
                      <div className="muted text-sm">
                        {formatDateTime(detail.createdAt, locale)} ·{" "}
                        <span className="mono">{detail.models.join(", ")}</span>{" "}
                        ·{" "}
                        {detail.protocols
                          .map((p) => formatProtocolLabel(p, locale))
                          .join(" / ")}
                      </div>
                    </div>
                    <div className="export-bar">
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={() => {
                          setPreviewLocale(locale);
                          setPreviewOpen(true);
                        }}
                      >
                        <Icons.FileText size={13} />
                        <span>{t("预览正式报告", "Preview Report")}</span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => handleExportPdf(locale)}
                      >
                        <Icons.Printer size={13} />
                        <span>{t("导出 PDF", "Export PDF")}</span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={exportingKey === `${detail.id}:html`}
                        onClick={() => void handleExportRun(detail.id, "html")}
                      >
                        <Icons.Download size={12} />
                        <span>
                          {exportingKey === `${detail.id}:html`
                            ? t("生成中…", "Exporting…")
                            : "HTML"}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={exportingKey === `${detail.id}:md`}
                        onClick={() => void handleExportRun(detail.id, "md")}
                      >
                        <Icons.Download size={12} />
                        <span>
                          {exportingKey === `${detail.id}:md`
                            ? t("下载中…", "Saving…")
                            : "Markdown"}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={exportingKey === `${detail.id}:json`}
                        onClick={() => void handleExportRun(detail.id, "json")}
                      >
                        <Icons.Download size={12} />
                        <span>
                          {exportingKey === `${detail.id}:json`
                            ? t("下载中…", "Saving…")
                            : "JSON"}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={exportingKey === `${detail.id}:junit`}
                        onClick={() => void handleExportRun(detail.id, "junit")}
                      >
                        <Icons.Download size={12} />
                        <span>
                          {exportingKey === `${detail.id}:junit`
                            ? t("下载中…", "Saving…")
                            : "JUnit"}
                        </span>
                      </button>
                    </div>
                  </div>
                </section>

                {detail.evaluation ? (
                  <div className="stack-sm">
                    <div className="scorecard-layout">
                      <section className="card scorecard-hero">
                        <div>
                          <div className="row-between gap-sm">
                            <span className="muted fw-medium">
                              {t("自定义测试集结论", "TestSet Verdict")}
                            </span>
                            <StatusPill
                              label={detail.evaluation.verdictLabel}
                              tone={
                                detail.evaluation.verdict === "pass"
                                  ? "ok"
                                  : detail.evaluation.verdict === "warn"
                                    ? "warn"
                                    : "err"
                              }
                            />
                          </div>
                          <div className="hero-metric mt-sm">
                            {detail.evaluation.customScore}
                            <span className="scorecard-hero-unit">/ 100</span>
                          </div>
                          <div className="muted text-xs mt-sm">
                            {detail.evaluation.summary}
                          </div>
                        </div>
                        <div>
                          <div className="progress-track">
                            <div
                              className="progress-fill"
                              style={{
                                width: `${Math.min(100, detail.evaluation.customScore)}%`,
                              }}
                            />
                          </div>
                          <div className="scorecard-scale">
                            <span>0</span>
                            <span className="mono">
                              {detail.evaluation.testSetName
                                ? `${detail.evaluation.testSetName}@v${detail.evaluation.testSetVersion ?? 1}`
                                : t("自定义标准得分", "Custom score")}
                            </span>
                            <span>100</span>
                          </div>
                        </div>
                      </section>

                      <div className="score-dim-grid">
                        <div className="score-dim-card">
                          <div className="row-between gap-sm">
                            <span className="score-dim-label">
                              {t("达标规则", "Summary Rules")}
                            </span>
                            <span
                              className={`status-dot ${
                                detail.evaluation.hardFailures > 0
                                  ? "err"
                                  : detail.evaluation.warnings > 0
                                    ? "warn"
                                    : "ok"
                              }`}
                            />
                          </div>
                          <div>
                            <div className="hero-metric-sm">
                              {
                                detail.evaluation.ruleResults.filter(
                                  (r) => r.status === "pass",
                                ).length
                              }
                              <span className="muted text-sm">
                                /{detail.evaluation.ruleResults.length}
                              </span>
                            </div>
                            <div className="muted mt-2xs">
                              {detail.evaluation.ruleResults.length > 0
                                ? t("条规则达标", "rules passed")
                                : t("未设汇总规则", "compare-only")}
                            </div>
                          </div>
                          <div className="progress-track progress-track-sm">
                            <div
                              className="progress-fill"
                              style={{
                                width:
                                  detail.evaluation.ruleResults.length > 0
                                    ? `${Math.round(
                                        (detail.evaluation.ruleResults.filter(
                                          (r) => r.status === "pass",
                                        ).length /
                                          detail.evaluation.ruleResults
                                            .length) *
                                          100,
                                      )}%`
                                    : "100%",
                              }}
                            />
                          </div>
                        </div>

                        <div className="score-dim-card">
                          <div className="row-between gap-sm">
                            <span className="score-dim-label">
                              {t("门禁与必过项", "Gates & Required")}
                            </span>
                            <span
                              className={`status-dot ${
                                detail.evaluation.hardFailures > 0 ||
                                detail.evaluation.requiredCasesFailed > 0
                                  ? "err"
                                  : "ok"
                              }`}
                            />
                          </div>
                          <div>
                            <div className="hero-metric-sm">
                              {detail.evaluation.hardFailures +
                                detail.evaluation.requiredCasesFailed}
                            </div>
                            <div className="muted mt-2xs">
                              {t(
                                `硬门禁失败 ${detail.evaluation.hardFailures} · 必过失败 ${detail.evaluation.requiredCasesFailed} · 警告 ${detail.evaluation.warnings}`,
                                `Hard ${detail.evaluation.hardFailures} · Req ${detail.evaluation.requiredCasesFailed} · Warn ${detail.evaluation.warnings}`,
                              )}
                            </div>
                          </div>
                        </div>

                        <div className="score-dim-card">
                          <div className="row-between gap-sm">
                            <span className="score-dim-label">
                              {t("用例执行通过", "Cases Passed")}
                            </span>
                            <span
                              className={`status-dot ${detail.caseFailed > 0 ? "err" : "ok"}`}
                            />
                          </div>
                          <div>
                            <div className="hero-metric-sm">
                              {detail.casePassed}
                              <span className="muted text-sm">
                                /{detail.caseTotal}
                              </span>
                            </div>
                            <div className="muted mt-2xs">
                              {t(
                                `失败 ${detail.caseFailed} · 警告 ${detail.caseWarned}`,
                                `Failed ${detail.caseFailed} · Warned ${detail.caseWarned}`,
                              )}
                            </div>
                          </div>
                          <div className="progress-track progress-track-sm">
                            <div
                              className="progress-fill"
                              style={{
                                width:
                                  detail.caseTotal > 0
                                    ? `${Math.round((detail.casePassed / detail.caseTotal) * 100)}%`
                                    : "0%",
                              }}
                            />
                          </div>
                        </div>
                      </div>
                    </div>

                    <details className="card card-compact">
                      <summary
                        className="muted text-xs"
                        style={{ cursor: "pointer", userSelect: "none" }}
                      >
                        {t(
                          `展开参考：内置通用 6 维评分卡（评级 ${detail.scorecard.grade} · ${detail.scorecard.overall}/100）`,
                          `Reference: Built-in 6-Dimension Rubric Scorecard (Grade ${detail.scorecard.grade} · ${detail.scorecard.overall}/100)`,
                        )}
                      </summary>
                      <div className="mt-sm">
                        <ScorecardBar scorecard={detail.scorecard} />
                      </div>
                    </details>
                  </div>
                ) : (
                  <ScorecardBar scorecard={detail.scorecard} />
                )}
                <RunSummaryStrip detail={detail} wires={wires} />
                <FingerprintForensicsSection
                  reports={detail.fingerprintReports}
                />

                <div className="row-between row-wrap gap-md">
                  <div
                    className="segmented"
                    role="tablist"
                    aria-label={t("取证详情标签页", "Evidence tab")}
                  >
                    {(
                      [
                        ...(detail.evaluation
                          ? ([
                              [
                                "evaluation",
                                t(
                                  `达标规则 (${detail.evaluation.ruleResults.length})`,
                                  `Verdict Rules (${detail.evaluation.ruleResults.length})`,
                                ),
                              ],
                            ] as [DetailSection, string][])
                          : []),
                        [
                          "cases",
                          t(
                            `用例诊断 (${detail.cases.length})`,
                            `Cases (${detail.cases.length})`,
                          ),
                        ],
                        ["compare", t("并排对比", "Compare")],
                        ["waterfall", t("耗时瀑布", "Waterfall")],
                        [
                          "wires",
                          t(
                            `报文抓包 (${wires.length})`,
                            `Wires (${wires.length})`,
                          ),
                        ],
                        [
                          "trajectories",
                          t(
                            `轨迹时间线 (${artifacts.length + timeline.length})`,
                            `Timeline (${artifacts.length + timeline.length})`,
                          ),
                        ],
                        ["diff", t("基线对比", "Diff")],
                      ] as [DetailSection, string][]
                    ).map(([id, label]) => (
                      <button
                        key={id}
                        type="button"
                        role="tab"
                        aria-selected={section === id}
                        className={`segmented-btn ${section === id ? "active" : ""}`}
                        onClick={() => setSection(id)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                {section === "evaluation" && detail.evaluation && (
                  <EvaluationReportTab evaluation={detail.evaluation} />
                )}

                {section === "cases" && (
                  <CasesDiagnosticsTab
                    key={detail.id}
                    cases={detail.cases}
                    onCopyError={handleCopyError}
                  />
                )}

                {section === "compare" && (
                  <CompareOutputsTab cases={detail.cases} />
                )}

                {section === "waterfall" && (
                  <LatencyWaterfallTab cases={detail.cases} wires={wires} />
                )}

                {section === "wires" && (
                  <WireInspectorTab
                    wires={wires}
                    selectedWire={selectedWire}
                    onSelectWire={setSelectedWire}
                    onCopyError={handleCopyError}
                  />
                )}

                {section === "trajectories" && (
                  <TrajectoriesTimelineTab
                    cases={detail.cases}
                    artifacts={artifacts}
                    timeline={timeline}
                    wires={wires}
                    onJumpToWire={(wire) => {
                      setSelectedWire(wire);
                      setSection("wires");
                    }}
                  />
                )}

                {section === "diff" && (
                  <BaselineDiffTab
                    key={detail.id}
                    runId={detail.id}
                    runs={runs}
                    baselines={baselines}
                    onBaselinesChanged={() => refreshBaselines()}
                    onError={setError}
                  />
                )}

                {previewOpen && (
                  <ReportPreviewModal
                    open={previewOpen}
                    title={t(
                      `综合审计报告 — ${detail.targetName}`,
                      `Audit Report — ${detail.targetName}`,
                    )}
                    subtitle={`${detail.id} · ${formatDateTime(detail.createdAt, locale)}`}
                    pdfFilename={
                      previewLocale === "zh"
                        ? `LLMCheck-审计报告-${detail.targetName}-${detail.id}`
                        : `LLMCheck-Audit-Report-${detail.targetName}-${detail.id}`
                    }
                    html={buildRunHtmlReport(detail, {
                      wires,
                      events: timeline,
                      artifacts,
                      locale: previewLocale,
                      embedded: true,
                    })}
                    reportLocale={previewLocale}
                    onReportLocaleChange={setPreviewLocale}
                    onDownloadHtml={() =>
                      void handleExportRun(detail.id, "html", previewLocale)
                    }
                    onDownloadMd={() =>
                      void handleExportRun(detail.id, "md", previewLocale)
                    }
                    onDownloadJson={() =>
                      void handleExportRun(detail.id, "json", previewLocale)
                    }
                    onDownloadJunit={() =>
                      void handleExportRun(detail.id, "junit", previewLocale)
                    }
                    onClose={() => setPreviewOpen(false)}
                  />
                )}
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

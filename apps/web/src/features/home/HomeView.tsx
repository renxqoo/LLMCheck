import { useConcurrency } from "../../shared/ui/ConcurrencyField.tsx";
import React, { useEffect, useMemo, useState } from "react";
import {
  ALL_PROTOCOLS,
  type PresetId,
  type ProtocolId,
  type RunSummary,
  type TargetSummary,
} from "@llmcheck/spec";
import { api } from "../../api/index.ts";
import {
  formatDateTime,
  formatDurationCompact,
  formatProtocolCompact,
  formatProtocolLabel,
  useI18n,
} from "../../shared/i18n/index.tsx";
import {
  AlertBanner,
  Icons,
  InteractiveTrendChart,
  ModelDiscoveryPicker,
  TargetEndpointFields,
  RunOutcomePill,
  type TrendPoint,
} from "../../shared/ui/index.ts";
import {
  buildRunConnection,
  handleRunLaunchError,
} from "../../shared/utils/runConnection.ts";
import { parseCsvModels } from "../../shared/utils/collections.ts";
import { classifyRunFilterBucket } from "../runs/runDiagnosisHelper.ts";
import type { TabId } from "../../shared/utils/router.ts";

export interface HomeQuickLaunchOptions {
  targetName?: string;
  preset?: PresetId;
  detectorMode?: "api" | "sequence" | "bundles";
}

export interface HomeViewProps {
  targets: TargetSummary[];
  runs: RunSummary[];
  monitorsCount?: number;
  onNavigateTab: (tab: TabId, options?: HomeQuickLaunchOptions) => void;
  onOpenRun: (runId: string) => void;
  onQuickRunStarted: (runId: string) => void;
  onRefreshTargets: () => void;
}

function SampleReportDemoModal({
  open,
  onClose,
  onTryKeyless,
}: {
  open: boolean;
  onClose: () => void;
  onTryKeyless: () => void;
}) {
  const { t } = useI18n();
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="report-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t("真实踩坑示例报告", "Sample Diagnostic Report")}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="share-card-modal" style={{ width: "min(760px, 95vw)" }}>
        <div className="report-modal-bar">
          <div className="report-modal-head">
            <span className="report-modal-icon">
              <Icons.ShieldCheck size={16} />
            </span>
            <div className="min-w-0">
              <h2 className="report-modal-title">
                {t(
                  "示例诊断报告：典型问题中转站长什么样？",
                  "Sample Report: What a Problematic Relay Looks Like",
                )}
              </h2>
              <p className="report-modal-sub">
                {t(
                  "离线演示数据 · 无需 API Key 即可预览 LLMCheck 能揪出的 3 类隐蔽问题",
                  "Offline preview — see the 3 hidden issues LLMCheck catches automatically",
                )}
              </p>
            </div>
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label={t("关闭", "Close")}
            onClick={onClose}
          >
            <Icons.X size={15} />
          </button>
        </div>

        <div
          className="stack-md"
          style={{ padding: "20px 22px", overflowY: "auto" }}
        >
          <div className="verdict-hero-grid">
            <div className="card scorecard-hero" style={{ padding: 18 }}>
              <div>
                <div className="row-between gap-sm">
                  <span className="muted fw-medium">
                    {t("演示渠道 · demo-relay", "Demo · demo-relay")}
                  </span>
                  <span className="pill pill-solid">D</span>
                </div>
                <div className="hero-metric mt-sm">
                  58<span className="scorecard-hero-unit">/ 100</span>
                </div>
                <div className="mt-sm">
                  <span className="badge-alert-err">
                    <Icons.AlertTriangle size={12} />
                    <span>{t("不建议作为主力上线", "Not Recommended")}</span>
                  </span>
                </div>
              </div>
              <div className="muted text-xs mono">
                claude-opus-4-6 · Anthropic Messages
              </div>
            </div>

            <div className="diagnosis-box" style={{ padding: 16 }}>
              <div className="fw-semibold">
                {t("一分钟诊断摘要", "1-Minute Diagnostic Summary")}
              </div>
              <div className="diagnosis-list">
                <div className="diagnosis-item err">
                  <Icons.AlertTriangle size={15} className="shrink-0 mt-2xs" />
                  <div>
                    <strong>
                      {t("疑似暗中换模：", "Suspected Model Swap: ")}
                    </strong>
                    {t(
                      "宣称 claude-opus-4-6，但序列指纹与行为特征 88.4% 指向 claude-sonnet-4-5。",
                      "Claimed claude-opus-4-6, but fingerprint matches claude-sonnet-4-5 (88.4%).",
                    )}
                  </div>
                </div>
                <div className="diagnosis-item err">
                  <Icons.AlertTriangle size={15} className="shrink-0 mt-2xs" />
                  <div>
                    <strong>
                      {t("检出假流式缓冲：", "Fake Streaming Detected: ")}
                    </strong>
                    {t(
                      "网关疑似开启了缓冲，首字等待 9.4s 后一次性吐出全文，打字机体验极差。",
                      "Gateway buffered full reply for 9.4s before flushing in a single burst.",
                    )}
                  </div>
                </div>
                <div className="diagnosis-item warn">
                  <Icons.AlertTriangle size={15} className="shrink-0 mt-2xs" />
                  <div>
                    <strong>
                      {t("Token 计费偏高 +34%：", "Billing Inflation +34%: ")}
                    </strong>
                    {t(
                      "本地精确分词与上游上报 usage 存在显著线性偏差，疑似隐形加注或重复计费。",
                      "Reported usage exceeds local tokenizer counts consistently across turns.",
                    )}
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div className="row-between row-wrap gap-sm">
            <span className="muted text-sm">
              {t(
                "所有真实报告均附带「一键复制脱敏 curl」与「可分享 PNG 验货长图」。",
                "Every real report includes redacted curl replay and a shareable PNG audit card.",
              )}
            </span>
            <div className="row gap-sm">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => {
                  onClose();
                  onTryKeyless();
                }}
              >
                <Icons.Fingerprint size={14} />
                <span>{t("去试免 Key 盲测", "Try Keyless Blind Test")}</span>
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={onClose}
              >
                {t("我知道了", "Got It")}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export function HomeView({
  targets,
  runs,
  monitorsCount = 0,
  onNavigateTab,
  onOpenRun,
  onQuickRunStarted,
  onRefreshTargets,
}: HomeViewProps) {
  const { locale, t } = useI18n();
  const [selectedTarget, setSelectedTarget] = useState(targets[0]?.name ?? "");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [directProtocol, setDirectProtocol] =
    useState<ProtocolId>("openai-chat");
  const [modelsText, setModelsText] = useState(targets[0]?.defaultModel ?? "");
  const models = parseCsvModels(modelsText);
  const [quickDepth, setQuickDepth] = useState<"smoke" | "standard">("smoke");
  const maxUsd = quickDepth === "smoke" ? 0.3 : 1;
  const [launching, setLaunching] = useState(false);
  const {
    concurrency,
    field,
    valid: concurrencyValid,
  } = useConcurrency({
    scope: "cases",
    disabled: launching,
  });
  const [error, setError] = useState<string | null>(null);
  const [demoOpen, setDemoOpen] = useState(false);

  const activeTargetObj = useMemo(
    () => targets.find((tg) => tg.name === selectedTarget) ?? null,
    [targets, selectedTarget],
  );

  const isDirect = !activeTargetObj;
  const discoveryProtocol: ProtocolId =
    activeTargetObj?.protocols[0] ?? directProtocol;

  const canLaunch =
    concurrencyValid &&
    models.length > 0 &&
    (selectedTarget
      ? Boolean(activeTargetObj)
      : Boolean(baseUrl.trim()) && Boolean(apiKey.trim()));

  const handleQuickStart = async (e: React.FormEvent) => {
    e.preventDefault();
    if (launching) return;
    setError(null);
    if (!canLaunch) {
      setError(
        t(
          "请先选择中转站（或填写 Base URL 与 API Key）并输入待测模型 ID。",
          "Choose a saved relay (or enter Base URL & API Key) and specify a model ID.",
        ),
      );
      return;
    }
    setLaunching(true);
    try {
      const protocols: ProtocolId[] =
        activeTargetObj && activeTargetObj.protocols.length > 0
          ? [...activeTargetObj.protocols]
          : [directProtocol];
      const { runId } = await api.startRun({
        ...buildRunConnection(
          { targetName: selectedTarget, baseUrl, apiKey },
          activeTargetObj,
        ),
        models,
        concurrency,
        protocols,
        drivers: ["raw"],
        preset: quickDepth,
        rubric: "relay-production",
        traceMode: "compact",
        budget: { maxUsd },
      });
      onQuickRunStarted(runId);
    } catch (err) {
      setError(handleRunLaunchError(err, locale, onRefreshTargets));
    } finally {
      setLaunching(false);
    }
  };

  // Aggregate latest run per target for the My Relays health strip
  const latestRunByTarget = useMemo(() => {
    const map = new Map<string, RunSummary>();
    for (const run of runs) {
      if (!map.has(run.targetName)) {
        map.set(run.targetName, run);
      }
    }
    return map;
  }, [runs]);

  const recentRuns = useMemo(() => runs.slice(0, 5), [runs]);

  const startButton = (
    <button
      type="submit"
      className="btn btn-primary"
      style={{ height: 38, padding: "0 20px" }}
      disabled={launching || !canLaunch}
    >
      <Icons.Zap size={14} />
      <span>
        {launching
          ? t("正在启动…", "Launching…")
          : t("一键开始体检", "Start Check")}
      </span>
      {!launching && <Icons.ArrowRight size={14} />}
    </button>
  );
  // Workspace telemetry pulse metrics & interactive quality score trend
  const workspacePulse = useMemo(() => {
    if (runs.length === 0) return null;
    let passedRuns = 0;
    let issueRuns = 0;
    let totalSpendUsd = 0;
    const ttfts: number[] = [];

    for (const r of runs) {
      const bucket = classifyRunFilterBucket(r);
      if (bucket === "passed") passedRuns += 1;
      else if (bucket === "issue") issueRuns += 1;
      totalSpendUsd += r.estimatedCostUsd ?? 0;
      if (r.ttftDistribution?.p50Ms !== undefined) {
        ttfts.push(r.ttftDistribution.p50Ms);
      }
    }

    const scoredPoints: TrendPoint[] = [...runs]
      .filter((r) => r.evaluation || r.scorecard.grade !== "N/A")
      .slice(0, 12)
      .reverse()
      .map((r) => {
        const val = r.evaluation
          ? r.evaluation.customScore
          : r.scorecard.overall;
        return {
          key: r.id,
          label: `${r.targetName} · ${r.models[0] ?? ""}`,
          subLabel: formatDateTime(r.createdAt, locale),
          value: val,
          tone: val >= 85 ? "ok" : val >= 65 ? "warn" : "err",
        };
      });

    const avgTtft =
      ttfts.length > 0
        ? ttfts.reduce((s, v) => s + v, 0) / ttfts.length
        : undefined;
    const latestIssue = runs.find(
      (r) => classifyRunFilterBucket(r) === "issue",
    );

    const evaluatedRuns = passedRuns + issueRuns;
    return {
      totalRuns: runs.length,
      evaluatedRuns,
      passedRuns,
      issueRuns,
      passRatePct:
        evaluatedRuns > 0 ? Math.round((passedRuns / evaluatedRuns) * 100) : 0,
      avgTtft,
      totalSpendUsd,
      scoredPoints,
      latestIssue,
    };
  }, [runs, locale]);

  return (
    <div className="bento-stack">
      <section className="home-hero-card">
        <div className="home-hero-head">
          <div className="min-w-0">
            <h1 className="home-hero-title">
              {t(
                "检查模型接口和流式响应",
                "Check model endpoints and streaming",
              )}
            </h1>
            <p className="home-hero-sub">
              {t(
                "极速体检验证连通性和协议。标准体检还会检查推理、缓存与计费。",
                "Quick checks connectivity and protocol behavior. Standard also checks reasoning, caching and billing.",
              )}
            </p>
          </div>
          <div
            className="segmented shrink-0"
            role="group"
            aria-label={t("体检深度", "Check depth")}
          >
            <button
              type="button"
              className={`segmented-btn ${quickDepth === "smoke" ? "active" : ""}`}
              aria-pressed={quickDepth === "smoke"}
              onClick={() => setQuickDepth("smoke")}
            >
              {t("极速体检 · $0.30 预算", "Quick · $0.30 budget")}
            </button>
            <button
              type="button"
              className={`segmented-btn ${quickDepth === "standard" ? "active" : ""}`}
              aria-pressed={quickDepth === "standard"}
              onClick={() => setQuickDepth("standard")}
            >
              {t("标准体检 · $1 预算", "Standard · $1 budget")}
            </button>
          </div>
        </div>

        <form onSubmit={(e) => void handleQuickStart(e)}>
          <TargetEndpointFields
            targets={targets}
            targetName={selectedTarget}
            targetLabel={t("选择渠道", "Channel Endpoint")}
            directOptionLabel={t(
              "+ 临时填入 Base URL 与 API Key",
              "+ Enter ad-hoc Base URL & API Key",
            )}
            onTargetNameChange={(name) => {
              setSelectedTarget(name);
              const model = targets.find(
                (tg) => tg.name === name,
              )?.defaultModel;
              setModelsText(model ?? "");
            }}
            baseUrl={baseUrl}
            onBaseUrlChange={setBaseUrl}
            apiKey={apiKey}
            onApiKeyChange={setApiKey}
            rowClassName="quick-check-bar"
            directSlot={
              <label className="field">
                {t("协议", "Protocol")}
                <select
                  value={directProtocol}
                  onChange={(e) =>
                    setDirectProtocol(e.target.value as ProtocolId)
                  }
                >
                  {ALL_PROTOCOLS.map((p) => (
                    <option key={p} value={p}>
                      {formatProtocolLabel(p, locale)}
                    </option>
                  ))}
                </select>
              </label>
            }
            rightSlot={
              <>
                <label className="field">
                  <span>{t("测试模型（可多选）", "Models to check")}</span>
                  <input
                    type="text"
                    className="mono"
                    value={modelsText}
                    placeholder={t(
                      "多个模型 ID 用逗号分隔",
                      "Comma-separated model IDs",
                    )}
                    disabled={launching}
                    onChange={(e) => setModelsText(e.target.value)}
                  />
                </label>

                {!isDirect && startButton}
              </>
            }
          />
          <div className="mt-sm">
            <ModelDiscoveryPicker
              targetName={!isDirect ? activeTargetObj?.name : undefined}
              baseUrl={isDirect ? baseUrl : undefined}
              apiKey={isDirect ? apiKey : undefined}
              protocol={discoveryProtocol}
              disabled={launching}
              selectedModels={models}
              onChange={(selected) => setModelsText(selected.join(", "))}
            />
            {field}
            {models.length > 1 && (
              <p className="muted text-xs mt-xs" role="status">
                {t(
                  `${models.length} 个模型在同一次体检中共享 $${maxUsd.toFixed(2)} 预算。`,
                  `${models.length} models share one $${maxUsd.toFixed(2)} budget for this run.`,
                )}
              </p>
            )}
          </div>
          {isDirect && (
            <div className="field-row-single mt-md">{startButton}</div>
          )}
        </form>

        {error && (
          <AlertBanner
            variant="err"
            className="mt-md"
            onDismiss={() => setError(null)}
          >
            {error}
          </AlertBanner>
        )}

        <div className="quick-check-alt">
          <span>
            {t(
              "不想把 API Key 填到页面里？或者想先看看能查出什么问题？",
              "Prefer not to share an API key, or want to preview what we catch?",
            )}
          </span>
          <div className="row row-wrap gap-sm">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() =>
                onNavigateTab("detector", { detectorMode: "sequence" })
              }
            >
              <Icons.Fingerprint size={13} />
              <span>{t("试试免 Key 盲测 →", "Try Keyless Blind Test →")}</span>
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setDemoOpen(true)}
            >
              <Icons.FileSearch size={13} />
              <span>{t("查看示例诊断报告", "Preview Sample Report")}</span>
            </button>
          </div>
        </div>
      </section>

      {/* 4 Intent Task Cards */}
      <div className="intent-grid">
        <button
          type="button"
          className="intent-card"
          onClick={() => onNavigateTab("detector", { detectorMode: "api" })}
        >
          <span className="intent-icon">
            <Icons.Fingerprint size={18} />
          </span>
          <div className="intent-title">
            {t("模型验真打假", "Model Authenticity")}
          </div>
          <div className="intent-desc">
            {t(
              "怀疑买到套壳、换模或量化降级？2–3 轮快速识破，支持 API 直测与免 Key 盲测。",
              "Spot model swaps, wrappers, or silent downgrades in 2–3 rounds via API or keyless blind test.",
            )}
          </div>
          <div className="intent-foot">
            <span>{t("支持 90+ 模型指纹", "90+ model fingerprints")}</span>
            <Icons.ArrowRight size={14} />
          </div>
        </button>

        <button
          type="button"
          className="intent-card"
          onClick={() => onNavigateTab("workbench")}
        >
          <span className="intent-icon">
            <Icons.Sliders size={18} />
          </span>
          <div className="intent-title">
            {t("中转站综合体检", "Full Relay Audit")}
          </div>
          <div className="intent-desc">
            {t(
              "全面核验四协议合规、真假流式、KV 缓存、思考签名透传与 Token 计费偏差。",
              "Audit all 4 protocols, real vs fake streaming, KV cache, thinking signatures, and billing honesty.",
            )}
          </div>
          <div className="intent-foot">
            <span>{t("标准 / 专家双模式", "Standard & Expert modes")}</span>
            <Icons.ArrowRight size={14} />
          </div>
        </button>

        <button
          type="button"
          className="intent-card"
          onClick={() => onNavigateTab("checks")}
        >
          <span className="intent-icon">
            <Icons.Scale size={18} />
          </span>
          <div className="intent-title">
            {t("多渠道 PK 选主力", "Channel PK Compare")}
          </div>
          <div className="intent-desc">
            {t(
              "同一模型多家中转站同场比速度、稳定性与 Agent 工具链，给出主力与备选推荐。",
              "Benchmark multiple relays head-to-head on latency, stability, and tool chains to pick your primary.",
            )}
          </div>
          <div className="intent-foot">
            <span>{t("最多 8 渠道同场对比", "Compare up to 8 relays")}</span>
            <Icons.ArrowRight size={14} />
          </div>
        </button>

        <button
          type="button"
          className="intent-card"
          onClick={() => onNavigateTab("testsets")}
        >
          <span className="intent-icon">
            <Icons.Layers size={18} />
          </span>
          <div className="intent-title">
            {t("自定义业务验收", "Custom Test Playbooks")}
          </div>
          <div className="intent-desc">
            {t(
              "把你的业务 Prompt、参数对比与上线红线打包成可复用方案，一键跑审计或定时巡检。",
              "Bundle your own business prompts, parameter matrices, and pass gates into reusable playbooks.",
            )}
          </div>
          <div className="intent-foot">
            <span>{t("内置 4 套精选模板", "4 starter templates")}</span>
            <Icons.ArrowRight size={14} />
          </div>
        </button>
      </div>

      {/* Workspace Telemetry & Health Pulse (Data Viz Strip when runs exist) */}
      {workspacePulse && (
        <section className="home-pulse-grid">
          <div className="card card-compact home-pulse-trend">
            <div className="row-between gap-sm mb-xs">
              <div>
                <div className="exec-section-kicker m-0">
                  {t("近期体检评分趋势", "Recent Audit Score Trend")}
                </div>
                <div className="muted text-xs">
                  {t(
                    "悬停节点查看各次渠道与模型得分走势",
                    "Hover points to inspect channel & model score history",
                  )}
                </div>
              </div>
              <span className="pill mono text-xs">
                {t(
                  `近 ${workspacePulse.scoredPoints.length} 次有效评分`,
                  `Last ${workspacePulse.scoredPoints.length} scored`,
                )}
              </span>
            </div>
            {workspacePulse.scoredPoints.length > 0 ? (
              <InteractiveTrendChart
                points={workspacePulse.scoredPoints}
                height={72}
                yMin={0}
                yMax={100}
                valueSuffix=" / 100"
                ariaLabel={t("近期体检评分趋势", "Recent audit score trend")}
              />
            ) : (
              <div className="muted text-xs mt-sm">
                {t("暂无已评分运行记录", "No scored runs yet")}
              </div>
            )}
          </div>

          <div className="home-pulse-kpis">
            <div className="card card-compact home-pulse-kpi-card">
              <div className="stack-xs">
                <div className="row-between gap-xs">
                  <div className="exec-section-kicker m-0">
                    {t("历史体检健康率", "Audit Pass Rate")}
                  </div>
                  <span className="text-xs muted mono">
                    {workspacePulse.passedRuns}/{workspacePulse.evaluatedRuns}
                  </span>
                </div>
                <div className="hero-metric-sm mono">
                  {workspacePulse.passRatePct}%
                </div>
                <div className="exec-thin-stacked">
                  {workspacePulse.passedRuns > 0 && (
                    <div
                      className="sb-seg sb-ok"
                      style={{
                        width: `${(workspacePulse.passedRuns / Math.max(1, workspacePulse.evaluatedRuns)) * 100}%`,
                      }}
                    />
                  )}
                  {workspacePulse.issueRuns > 0 && (
                    <div
                      className="sb-seg sb-err"
                      style={{
                        width: `${(workspacePulse.issueRuns / Math.max(1, workspacePulse.evaluatedRuns)) * 100}%`,
                      }}
                    />
                  )}
                </div>
              </div>
              <div className="home-pulse-kpi-foot text-xs muted">
                <span>
                  {t(
                    `通过 ${workspacePulse.passedRuns} 次 · 含异常 ${workspacePulse.issueRuns} 次`,
                    `${workspacePulse.passedRuns} passed · ${workspacePulse.issueRuns} issues`,
                  )}
                </span>
              </div>
            </div>

            <div className="card card-compact home-pulse-kpi-card">
              <div className="stack-xs">
                <div className="exec-section-kicker m-0">
                  {t("平均首字延迟 & 累计消耗", "Avg TTFT & Spend")}
                </div>
                <div className="hero-metric-sm mono">
                  {workspacePulse.avgTtft !== undefined
                    ? formatDurationCompact(workspacePulse.avgTtft)
                    : "—"}
                </div>
                <div className="text-xs muted mono">
                  {t("累计估算费用", "Total est.")}: $
                  {workspacePulse.totalSpendUsd.toFixed(2)}
                </div>
              </div>
              <div className="home-pulse-kpi-foot">
                {workspacePulse.latestIssue ? (
                  <button
                    type="button"
                    className="btn-link-muted text-xs"
                    style={{
                      padding: 0,
                      textAlign: "left",
                      color: "var(--err-ink)",
                    }}
                    onClick={() => onOpenRun(workspacePulse.latestIssue!.id)}
                  >
                    {t(
                      `查看最近异常：${workspacePulse.latestIssue.targetName} →`,
                      `Inspect issue: ${workspacePulse.latestIssue.targetName} →`,
                    )}
                  </button>
                ) : (
                  <span className="text-xs text-ok">
                    {t("近期运行全部正常", "All recent runs healthy")}
                  </span>
                )}
              </div>
            </div>
          </div>
        </section>
      )}

      {/* Bottom Health Strip: My Relays + Recent Reports */}
      <div className="bento-2-eq">
        <section className="card">
          <div className="card-head card-head-compact">
            <div>
              <h2 className="card-title">
                {t(
                  `渠道配置 (${targets.length})`,
                  `Channels (${targets.length})`,
                )}
              </h2>
              <p className="card-desc">
                {t(
                  `已配置 ${monitorsCount} 项定时巡检任务，随时一键测活或复测。`,
                  `${monitorsCount} active scheduled monitor(s). Test health or re-audit anytime.`,
                )}
              </p>
            </div>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => onNavigateTab("targets")}
            >
              {targets.length > 0
                ? t("管理全部", "Manage All")
                : t("+ 添加渠道", "+ Add Channel")}
            </button>
          </div>

          {targets.length === 0 ? (
            <div className="inset-tile mt-sm">
              <div className="fw-semibold">
                {t("尚未配置常用渠道", "No saved channels yet")}
              </div>
              <p className="muted text-sm mt-xs mb-sm">
                {t(
                  "保存常用渠道后（AES-256-GCM 本地加密），可在体检、PK 验收与定时巡检中一键复用。",
                  "Save endpoints with local AES-256-GCM encryption to reuse across audits, PK checks, and monitors.",
                )}
              </p>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => onNavigateTab("targets")}
              >
                <Icons.Plus size={13} />
                <span>{t("添加第一个渠道", "Add First Channel")}</span>
              </button>
            </div>
          ) : (
            <div className="stack-xs mt-sm">
              {targets.slice(0, 4).map((tg) => {
                const lastRun = latestRunByTarget.get(tg.name);
                return (
                  <div key={tg.id} className="detector-history-row">
                    <div className="stack-xs min-w-0">
                      <div className="row row-wrap gap-xs">
                        <strong className="mono">{tg.name}</strong>
                        {lastRun ? (
                          <RunOutcomePill run={lastRun} />
                        ) : (
                          <span className="pill text-xs">
                            {t("尚未体检", "Not audited")}
                          </span>
                        )}
                      </div>
                      <div className="muted text-xs truncate mono">
                        {tg.baseUrl} ·{" "}
                        {tg.protocols
                          .map((p) => formatProtocolCompact(p, locale))
                          .join(" / ")}
                      </div>
                    </div>
                    <div className="row gap-xs shrink-0">
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() =>
                          onNavigateTab("workbench", { targetName: tg.name })
                        }
                      >
                        {t("去体检", "Audit")}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        <section className="card">
          <div className="card-head card-head-compact">
            <div>
              <h2 className="card-title">
                {t("最近体检报告", "Recent Reports")}
              </h2>
              <p className="card-desc">
                {t(
                  `共留存 ${runs.length} 份完整取证与诊断记录。`,
                  `${runs.length} persisted audit & forensic report(s).`,
                )}
              </p>
            </div>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => onNavigateTab("runs")}
            >
              {t("查看全部", "View All")}
            </button>
          </div>

          {recentRuns.length === 0 ? (
            <div className="inset-tile mt-sm">
              <div className="fw-semibold">
                {t("还没有体检记录", "No reports yet")}
              </div>
              <p className="muted text-sm mt-xs mb-0">
                {t(
                  "在上方点击「一键开始体检」，或先点击「查看示例诊断报告」体验完整报告长什么样。",
                  "Run your first check above, or preview the sample diagnostic report to see what gets detected.",
                )}
              </p>
            </div>
          ) : (
            <div className="stack-xs mt-sm">
              {recentRuns.map((run) => (
                <button
                  key={run.id}
                  type="button"
                  className="list-item"
                  onClick={() => onOpenRun(run.id)}
                >
                  <div className="row-between gap-sm">
                    <span className="fw-semibold truncate">
                      {run.targetName}
                    </span>
                    <RunOutcomePill run={run} />
                  </div>
                  <div className="row-between gap-sm mt-2xs text-xs muted">
                    <span className="mono truncate">
                      {run.models.join(", ")} · {run.casePassed}/{run.caseTotal}
                      {run.ttftDistribution?.p50Ms !== undefined
                        ? ` · TTFT ${formatDurationCompact(run.ttftDistribution.p50Ms)}`
                        : ""}
                    </span>
                    <span className="nowrap">
                      {formatDateTime(run.createdAt, locale)}
                    </span>
                  </div>
                </button>
              ))}
            </div>
          )}
        </section>
      </div>

      <SampleReportDemoModal
        open={demoOpen}
        onClose={() => setDemoOpen(false)}
        onTryKeyless={() =>
          onNavigateTab("detector", { detectorMode: "sequence" })
        }
      />
    </div>
  );
}

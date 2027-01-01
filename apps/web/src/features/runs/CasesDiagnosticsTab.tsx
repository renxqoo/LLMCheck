import React, { useMemo, useState } from "react";
import type {
  CaseResult,
  ErrorCategory,
  ErrorDiagnostic,
} from "@llmcheck/spec";
import {
  dedupeAssertionMessage,
  formatDurationCompact,
  formatProtocolCompact,
  formatProtocolLabel,
  formatStatus,
  localizeRunText,
  useI18n,
  type Locale,
} from "../../shared/i18n/index.tsx";
import {
  CopyButton,
  ErrorDiagnosticCard,
  Icons,
  toneForStatus,
} from "../../shared/ui/index.ts";
import {
  buildIncidentTicketText,
  getCategoryMeta,
  getOwnerMeta,
  parseUpstreamErrorBody,
} from "../../shared/utils/errorDiagnostics.ts";
import { computeCaseKvSummary } from "./runMetricsHelper.ts";

const STATUS_FILTERS = [
  "all",
  "failed",
  "warning",
  "flaky",
  "passed",
  "skipped",
] as const;

type StatusFilterKey = (typeof STATUS_FILTERS)[number];

function matchesCaseFilter(status: string, filter: StatusFilterKey): boolean {
  if (filter === "all") return true;
  if (filter === "failed") return status === "failed" || status === "error";
  return status === filter;
}

const KNOWN_PROTOCOL_PREFIX_RE =
  /^\[(?:openai-chat|openai-responses|anthropic-messages|gemini-generate)(?:\/[a-z0-9_-]+)?\]\s*/i;

/** Strips redundant leading "[model]" and "[protocol]" / "[protocol/driver]" prefixes since Model and Protocol/Driver are displayed separately, while preserving custom TestSet probe labels. */
export function cleanCaseTitle(
  title: string,
  locale: Locale,
  model?: string,
  protocol?: string,
): string {
  let stripped = title.trim();
  if (model) {
    const modelPrefix = `[${model}]`;
    if (stripped.toLowerCase().startsWith(modelPrefix.toLowerCase())) {
      stripped = stripped.slice(modelPrefix.length).trimStart();
    }
  }
  if (protocol) {
    const escapedProto = protocol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const protoRe = new RegExp(`^\\[${escapedProto}(?:/[^\\]]+)?\\]\\s*`, "i");
    stripped = stripped.replace(protoRe, "").trim();
  } else {
    stripped = stripped.replace(KNOWN_PROTOCOL_PREFIX_RE, "").trim();
  }
  return localizeRunText(stripped || title, locale);
}

/** Collects deduplicated diagnostics across case.diagnostics and assertion.diagnostic. */
function collectCaseDiagnostics(c: CaseResult): ErrorDiagnostic[] {
  const list: ErrorDiagnostic[] = [...(c.diagnostics ?? [])];
  const seen = new Set(list.map((d) => `${d.stage}:${d.category}:${d.why}`));
  for (const a of c.assertions) {
    if (a.diagnostic) {
      const k = `${a.diagnostic.stage}:${a.diagnostic.category}:${a.diagnostic.why}`;
      if (!seen.has(k)) {
        seen.add(k);
        list.push(a.diagnostic);
      }
    }
  }
  return list;
}

/** Picks the single most informative one-line takeaway for a collapsed row. */
function buildRowTakeaway(c: CaseResult, locale: Locale): string {
  const diags = collectCaseDiagnostics(c);
  if (diags.length > 0) {
    const d0 = diags[0]!;
    const cat = getCategoryMeta(d0.category);
    const up = parseUpstreamErrorBody(d0.evidence);
    const httpTag = d0.statusCode ? `HTTP ${d0.statusCode} · ` : "";
    const label = locale === "zh" ? cat.zhTitle : cat.enTitle;
    if (up?.message) {
      return `${httpTag}${label} — ${up.message}`;
    }
    return `${httpTag}${label}`;
  }
  if (c.error?.message) {
    return `[${c.error.code}] ${localizeRunText(c.error.message, locale)}`;
  }
  const failed = c.assertions.find((a) => !a.passed);
  if (failed) {
    const name = localizeRunText(failed.name, locale);
    const msg = dedupeAssertionMessage(
      name,
      localizeRunText(failed.message, locale),
    );
    return msg ? `${name}：${msg}` : name;
  }
  if (c.assertions.length === 0) return "—";

  const preferred =
    c.assertions.find((a) => /incremental streaming/i.test(a.name)) ??
    c.assertions.find((a) => /non-empty model output/i.test(a.name)) ??
    c.assertions.find((a) => /authenticity verdict/i.test(a.name)) ??
    c.assertions.find((a) => /schema|tool/i.test(a.name)) ??
    c.assertions[0]!;
  const name = localizeRunText(preferred.name, locale);
  const msg = dedupeAssertionMessage(
    name,
    localizeRunText(preferred.message, locale),
  );
  return msg || name;
}

function formatThresholdBadge(threshold: string, locale: Locale): string {
  if (locale !== "zh") return threshold;
  if (threshold === "incremental chunks") return "真流式增量";
  return threshold.replace("<=", "≤").replace(">=", "≥");
}

function formatAssertionSeverity(
  severity: string,
  locale: Locale,
): { label: string; cls: string } {
  if (severity === "critical") {
    return {
      label: locale === "zh" ? "严重" : "CRITICAL",
      cls: "assert-sev-critical",
    };
  }
  if (severity === "warning") {
    return {
      label: locale === "zh" ? "警告" : "WARN",
      cls: "assert-sev-warn",
    };
  }
  return {
    label: locale === "zh" ? "错误" : "ERR",
    cls: "assert-sev-error",
  };
}

export interface CasesDiagnosticsTabProps {
  cases: CaseResult[];
  plannedModels?: readonly string[];
  targetName?: string;
  runId?: string;
  onJumpToWire?: (wireId: string, faultFrameSeq?: number) => void;
  onCopyError: () => void;
}

export function CasesDiagnosticsTab({
  cases,
  plannedModels = [],
  targetName,
  runId,
  onJumpToWire,
  onCopyError,
}: CasesDiagnosticsTabProps) {
  const { locale, t } = useI18n();
  const [statusFilter, setStatusFilter] = useState<StatusFilterKey>("all");
  const [modelFilter, setModelFilter] = useState<string>("all");
  const [categoryFilter, setCategoryFilter] = useState<ErrorCategory | "all">(
    "all",
  );
  const [query, setQuery] = useState("");
  const [showFormulas, setShowFormulas] = useState(false);

  const modelStats = useMemo(() => {
    const counts = new Map<string, number>();
    for (const model of plannedModels) {
      if (model && !counts.has(model)) counts.set(model, 0);
    }
    for (const c of cases) {
      counts.set(c.model, (counts.get(c.model) ?? 0) + 1);
    }
    return Array.from(counts.entries()).map(([model, count]) => ({
      model,
      count,
    }));
  }, [cases, plannedModels]);
  const isMultiModel = modelStats.length > 1;

  // Aggregate root-cause error categories & attribution owners for the triage summary strip
  const errorTriage = useMemo(() => {
    const catCounts = new Map<ErrorCategory, number>();
    const ownerCounts = new Map<string, number>();
    let totalIssueCases = 0;
    let totalTimeoutCases = 0;

    for (const c of cases) {
      const diags = collectCaseDiagnostics(c);
      const isIssue =
        c.status === "failed" ||
        c.status === "error" ||
        c.status === "warning" ||
        Boolean(c.error);
      if (isIssue) totalIssueCases += 1;
      if (
        c.error?.message?.toLowerCase().includes("timed out") ||
        c.assertions.some(
          (a) => !a.passed && a.message.toLowerCase().includes("timed out"),
        )
      ) {
        totalTimeoutCases += 1;
      }
      for (const d of diags) {
        catCounts.set(d.category, (catCounts.get(d.category) ?? 0) + 1);
        ownerCounts.set(d.owner, (ownerCounts.get(d.owner) ?? 0) + 1);
      }
    }

    return {
      totalIssueCases,
      totalTimeoutCases,
      categories: [...catCounts.entries()].sort((a, b) => b[1] - a[1]),
      owners: [...ownerCounts.entries()].sort((a, b) => b[1] - a[1]),
    };
  }, [cases]);

  // Auto-expand up to first 3 failed/warning/flaky/errored cases so issues surface immediately
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => {
    const initial = new Set<string>();
    for (const c of cases) {
      if (
        c.status === "failed" ||
        c.status === "error" ||
        c.status === "warning" ||
        c.status === "flaky" ||
        Boolean(c.error)
      ) {
        initial.add(c.id);
        if (initial.size >= 3) break;
      }
    }
    return initial;
  });

  const modelScopedCases = useMemo(() => {
    if (modelFilter === "all") return cases;
    return cases.filter((c) => c.model === modelFilter);
  }, [cases, modelFilter]);

  const statusCounts = useMemo(() => {
    const counts: Record<StatusFilterKey, number> = {
      all: modelScopedCases.length,
      failed: 0,
      warning: 0,
      flaky: 0,
      passed: 0,
      skipped: 0,
    };
    for (const c of modelScopedCases) {
      if (c.status === "failed" || c.status === "error") {
        counts.failed += 1;
      } else if (c.status === "warning") {
        counts.warning += 1;
      } else if (c.status === "flaky") {
        counts.flaky += 1;
      } else if (c.status === "passed") {
        counts.passed += 1;
      } else if (c.status === "skipped") {
        counts.skipped += 1;
      }
    }
    return counts;
  }, [modelScopedCases]);

  const filteredCases = useMemo(() => {
    const q = query.trim().toLowerCase();
    return modelScopedCases.filter((c) => {
      if (!matchesCaseFilter(c.status, statusFilter)) return false;
      if (categoryFilter !== "all") {
        const diags = collectCaseDiagnostics(c);
        if (!diags.some((d) => d.category === categoryFilter)) return false;
      }
      if (!q) return true;
      const diags = collectCaseDiagnostics(c);
      return (
        c.model.toLowerCase().includes(q) ||
        c.caseId.toLowerCase().includes(q) ||
        (c.ruleId ?? "").toLowerCase().includes(q) ||
        c.title.toLowerCase().includes(q) ||
        c.protocol.toLowerCase().includes(q) ||
        (c.error?.message ?? "").toLowerCase().includes(q) ||
        diags.some(
          (d) =>
            d.category.toLowerCase().includes(q) ||
            d.why.toLowerCase().includes(q) ||
            String(d.statusCode ?? "").includes(q),
        ) ||
        cleanCaseTitle(c.title, locale, c.model, c.protocol)
          .toLowerCase()
          .includes(q)
      );
    });
  }, [modelScopedCases, statusFilter, categoryFilter, query, locale]);

  const allExpanded =
    filteredCases.length > 0 &&
    filteredCases.every((c) => expandedIds.has(c.id));

  const toggleRow = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleExpandAll = () => {
    if (allExpanded) {
      setExpandedIds(new Set());
    } else {
      setExpandedIds(new Set(filteredCases.map((c) => c.id)));
    }
  };

  return (
    <section className="card">
      <div className="card-head card-head-compact">
        <div>
          <h2 className="card-title">
            {t("用例矩阵与根因诊断", "Case Matrix & Root-Cause Diagnostics")}
          </h2>
          <p className="card-desc">
            {t(
              "异常项默认展开，按「故障定性 → 上游原始报错与断点 → 修复建议与抓包取证」三层呈现，支持一键复制排查工单与脱敏 curl。",
              "Issues auto-expand with 3-layer forensics: attribution & stage locator, upstream error payload & fix, plus 1-click wire jump and ticket export.",
            )}
          </p>
        </div>
        {filteredCases.length > 0 && (
          <div className="row gap-xs">
            <button
              type="button"
              className="btn btn-sm"
              onClick={toggleExpandAll}
            >
              {allExpanded
                ? t("全部收起", "Collapse All")
                : t(
                    `全部展开 (${filteredCases.length})`,
                    `Expand All (${filteredCases.length})`,
                  )}
            </button>
          </div>
        )}
      </div>

      {/* Anomaly & Root-Cause Triage Strip when structured errors or timeouts exist */}
      {(errorTriage.categories.length > 0 ||
        errorTriage.totalTimeoutCases > 0) && (
        <div className="triage-strip mb-md">
          <div className="row-between row-wrap gap-sm mb-xs">
            <div className="row gap-xs">
              <Icons.Bug size={14} className="text-err shrink-0" />
              <strong className="text-xs text-ink">
                {t(
                  "异常归因速览（点击按错误类型筛选）",
                  "Error Triage Breakdown (Click to Filter)",
                )}
              </strong>
            </div>
            {errorTriage.owners.length > 0 && (
              <div className="row row-wrap gap-xs text-xs muted">
                <span>{t("主要归属：", "Owners: ")}</span>
                {errorTriage.owners.map(([owner, count]) => {
                  const meta = getOwnerMeta(owner as ErrorDiagnostic["owner"]);
                  return (
                    <span
                      key={owner}
                      className={`triage-owner-pill owner-${meta.tone}`}
                    >
                      {locale === "zh" ? meta.zhLabel : meta.enLabel} ({count})
                    </span>
                  );
                })}
              </div>
            )}
          </div>
          <div className="chip-group m-0">
            {errorTriage.categories.length > 0 && (
              <button
                type="button"
                className={`chip ${categoryFilter === "all" ? "selected" : ""}`}
                onClick={() => setCategoryFilter("all")}
              >
                {t("全部类型", "All Error Types")}
              </button>
            )}
            {errorTriage.categories.map(([cat, count]) => {
              const meta = getCategoryMeta(cat);
              return (
                <button
                  key={cat}
                  type="button"
                  className={`chip triage-cat-chip ${categoryFilter === cat ? "selected" : ""}`}
                  onClick={() => {
                    setCategoryFilter((prev) => (prev === cat ? "all" : cat));
                    setStatusFilter("all");
                  }}
                >
                  <span className="status-dot err" aria-hidden="true" />
                  <span>{locale === "zh" ? meta.zhTitle : meta.enTitle}</span>
                  <span className="chip-count">{count}</span>
                </button>
              );
            })}
            {errorTriage.totalTimeoutCases > 0 &&
              !errorTriage.categories.some(
                ([cat]) =>
                  cat === "GATEWAY_IDLE_TIMEOUT" ||
                  cat === "CLIENT_BUDGET_OR_ABORT",
              ) && (
                <span className="pill text-xs">
                  <Icons.Clock size={11} />
                  <span>
                    {t(
                      `含 ${errorTriage.totalTimeoutCases} 项调用超时`,
                      `${errorTriage.totalTimeoutCases} timeout(s)`,
                    )}
                  </span>
                </span>
              )}
          </div>
        </div>
      )}

      {/* Model filter chips when run spans multiple models */}
      {isMultiModel && (
        <div
          className="chip-group mb-sm"
          role="group"
          aria-label={t("按模型筛选用例", "Filter cases by model")}
        >
          <button
            type="button"
            className={`chip ${modelFilter === "all" ? "selected" : ""}`}
            onClick={() => setModelFilter("all")}
          >
            <span>{t("全部模型", "All Models")}</span>
            <span className="chip-count">{cases.length}</span>
          </button>
          {modelStats.map(({ model, count }) => (
            <button
              key={model}
              type="button"
              className={`chip mono ${modelFilter === model ? "selected" : ""}${count === 0 ? " chip-zero" : ""}`}
              onClick={() => setModelFilter(model)}
            >
              <span>{model}</span>
              <span className="chip-count">{count}</span>
            </button>
          ))}
        </div>
      )}

      {/* Filter chips + search */}
      <div className="row-between row-wrap gap-sm mb-md">
        <div className="chip-group m-0">
          {STATUS_FILTERS.map((st) => {
            const count = statusCounts[st];
            const isZero = st !== "all" && count === 0;
            return (
              <button
                key={st}
                type="button"
                className={`chip ${statusFilter === st ? "selected" : ""}${isZero ? " chip-zero" : ""}`}
                onClick={() => setStatusFilter(st)}
              >
                <span>{formatStatus(st, locale)}</span>
                <span className="chip-count">{count}</span>
              </button>
            );
          })}
        </div>

        {cases.length >= 4 && (
          <div
            className="input-search-wrap filter-search-compact"
            style={{ width: 240 }}
          >
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t(
                "搜索用例、错误码、HTTP 状态…",
                "Filter case, error code, HTTP…",
              )}
              aria-label={t("筛选用例", "Filter cases")}
            />
            <span className="input-search-icon">
              <Icons.Search size={13} />
            </span>
          </div>
        )}
      </div>

      {/* Hairline-divided scannable case list */}
      <div className="case-matrix">
        <div className="case-row-grid case-head-row" aria-hidden="true">
          <span>{t("检测项 / 规则", "Check / Rule")}</span>
          <span>{t("协议", "Protocol")}</span>
          <span className="text-right">{t("耗时 / 首字", "Latency")}</span>
          <span className="text-right">{t("Token", "Tokens")}</span>
          <span className="case-head-checks">
            {t("校验与归因", "Checks & Attribution")}
          </span>
          <span className="text-right">{t("操作", "Action")}</span>
        </div>

        {filteredCases.length === 0 ? (
          <div className="case-empty">
            {modelFilter !== "all" && modelScopedCases.length === 0
              ? t(
                  `模型 ${modelFilter} 未执行任何用例（任务可能已提前中止）。`,
                  `No cases executed for model ${modelFilter} (the run may have stopped early).`,
                )
              : t(
                  "当前筛选条件下暂无用例记录。",
                  "No cases match the selected filter.",
                )}
          </div>
        ) : (
          filteredCases.map((c) => {
            const isOpen = expandedIds.has(c.id);
            const kv = computeCaseKvSummary(c);
            const hasTokens = kv.effectiveInput > 0 || kv.outputTokens > 0;
            const attempts = c.attempts ?? 1;
            const fullProtocol = formatProtocolLabel(c.protocol, locale);
            const ttftMs = c.waterfall?.ttftMs ?? c.ttftMs;
            const tone = c.error ? "err" : toneForStatus(c.status);
            const displayTitle = cleanCaseTitle(
              c.title,
              locale,
              c.model,
              c.protocol,
            );
            const passedAsserts = c.assertions.filter((a) => a.passed).length;
            const totalAsserts = c.assertions.length;
            const failedAsserts = totalAsserts - passedAsserts;
            const takeaway = buildRowTakeaway(c, locale);
            const hasFormulas = c.assertions.some((a) => Boolean(a.formula));
            const diagnostics = collectCaseDiagnostics(c);
            const firstDiag = diagnostics[0];
            const firstWireId = firstDiag?.linkedWireId ?? c.wireIds?.[0];
            const isNonPassStatus =
              c.status === "skipped" ||
              c.status === "failed" ||
              c.status === "error" ||
              Boolean(c.error);

            // Prevent skipped/errored cases from ever displaying a misleading green "1/1 passed" pill
            const badgeText = c.error
              ? t(`中断 · ${c.error.code}`, `Error · ${c.error.code}`)
              : c.status === "skipped"
                ? t("已跳过", "Skipped")
                : totalAsserts > 0
                  ? failedAsserts > 0
                    ? t(
                        `${passedAsserts}/${totalAsserts} · ${failedAsserts} 项异常`,
                        `${passedAsserts}/${totalAsserts} · ${failedAsserts} failed`,
                      )
                    : t(
                        `${passedAsserts}/${totalAsserts} 通过`,
                        `${passedAsserts}/${totalAsserts} passed`,
                      )
                  : formatStatus(c.status, locale);

            const badgeTone = isNonPassStatus
              ? c.status === "skipped" && !c.error
                ? "neutral"
                : "err"
              : tone;

            return (
              <div
                key={c.id}
                className={`case-item${isOpen ? " is-open" : ""}${badgeTone === "err" ? " is-err" : badgeTone === "warn" ? " is-warn" : ""}`}
              >
                <div className="case-row-grid case-row-main">
                  {/* Col 1: Clickable expand button + title + rule/caseId */}
                  <button
                    type="button"
                    className="case-expand-trigger"
                    aria-expanded={isOpen}
                    onClick={() => toggleRow(c.id)}
                  >
                    <span
                      className={`case-chevron${isOpen ? " open" : ""}`}
                      aria-hidden="true"
                    >
                      <Icons.ChevronRight size={14} />
                    </span>
                    <span
                      className={`status-dot ${badgeTone} case-row-dot`}
                      title={formatStatus(c.status, locale)}
                    />
                    <div className="case-name-block">
                      <div className="case-display-title" title={displayTitle}>
                        {displayTitle}
                      </div>
                      <div className="case-id-sub mono">
                        {isMultiModel && (
                          <span className="case-model-code" title={c.model}>
                            {c.model}
                          </span>
                        )}
                        {c.ruleId && (
                          <span className="case-rule-code">{c.ruleId}</span>
                        )}
                        <span className="truncate" title={c.caseId}>
                          {c.caseId}
                        </span>
                      </div>
                    </div>
                  </button>

                  {/* Col 2: Protocol & driver */}
                  <button
                    type="button"
                    className="case-cell-btn"
                    tabIndex={-1}
                    onClick={() => toggleRow(c.id)}
                  >
                    <div className="case-protocol-name" title={fullProtocol}>
                      {formatProtocolCompact(c.protocol, locale)}
                    </div>
                    <div className="case-meta-sub">
                      <span className="case-driver-tag">{c.driver}</span>
                      {attempts > 1 && (
                        <span className="case-attempt-tag retry">
                          {t(`第 ${attempts} 次`, `att ${attempts}`)}
                        </span>
                      )}
                    </div>
                  </button>

                  {/* Col 3: Duration & TTFT */}
                  <button
                    type="button"
                    className="case-cell-btn text-right mono"
                    tabIndex={-1}
                    title={`${Math.round(c.durationMs).toLocaleString()} ms`}
                    onClick={() => toggleRow(c.id)}
                  >
                    <div className="case-duration-primary">
                      {formatDurationCompact(c.durationMs)}
                    </div>
                    <div className="case-duration-sub">
                      {ttftMs !== undefined && Number.isFinite(ttftMs)
                        ? `TTFT ${formatDurationCompact(ttftMs)}`
                        : "—"}
                    </div>
                  </button>

                  {/* Col 4: Tokens & KV / Reasoning */}
                  <button
                    type="button"
                    className="case-cell-btn text-right mono"
                    tabIndex={-1}
                    onClick={() => toggleRow(c.id)}
                  >
                    {hasTokens ? (
                      <>
                        <div className="case-tok-primary">
                          {kv.effectiveInput.toLocaleString()} →{" "}
                          {kv.outputTokens.toLocaleString()}
                        </div>
                        <div className="case-tok-sub">
                          {kv.cacheRead > 0 ? (
                            <span
                              className={`kv-hit-inline${kv.fakeCacheSuspected ? " is-fake" : ""}`}
                            >
                              {kv.fakeCacheSuspected
                                ? t(
                                    `伪KV ${kv.cacheHitRatePct ?? 0}%`,
                                    `Fake KV ${kv.cacheHitRatePct ?? 0}%`,
                                  )
                                : `KV ${kv.cacheHitRatePct ?? 0}%`}
                            </span>
                          ) : kv.reasoningTokens > 0 ? (
                            <span>
                              {t("思考", "Think")}{" "}
                              {kv.reasoningTokens.toLocaleString()}
                            </span>
                          ) : (
                            <span>{t("入/出", "in/out")}</span>
                          )}
                        </div>
                      </>
                    ) : (
                      <span className="muted">—</span>
                    )}
                  </button>

                  {/* Col 5: Check summary, attribution badge & 1-line takeaway */}
                  <button
                    type="button"
                    className="case-cell-btn case-summary-cell"
                    tabIndex={-1}
                    onClick={() => toggleRow(c.id)}
                  >
                    <div className="case-check-head">
                      <span className={`case-check-badge tone-${badgeTone}`}>
                        {badgeText}
                      </span>
                      {firstDiag?.statusCode !== undefined && (
                        <span className="case-http-chip mono">
                          HTTP {firstDiag.statusCode}
                        </span>
                      )}
                      {firstDiag && (
                        <span className="case-diag-pill">
                          {locale === "zh"
                            ? getOwnerMeta(firstDiag.owner).zhLabel
                            : getOwnerMeta(firstDiag.owner).enLabel}
                        </span>
                      )}
                    </div>
                    <div
                      className={`case-takeaway${badgeTone === "err" ? " is-err" : ""}`}
                      title={takeaway}
                    >
                      {takeaway}
                    </div>
                  </button>

                  {/* Col 6: Quick wire jump / curl copy */}
                  <div className="case-action-cell">
                    {firstWireId && onJumpToWire && (
                      <button
                        type="button"
                        className="btn btn-sm case-curl-btn"
                        title={t("查看关联报文抓包", "Inspect wire capture")}
                        onClick={() =>
                          onJumpToWire(firstWireId, firstDiag?.faultFrameSeq)
                        }
                      >
                        <Icons.ExternalLink size={12} />
                        <span>{t("抓包", "Wire")}</span>
                      </button>
                    )}
                    {c.reproCurl ? (
                      <CopyButton
                        text={c.reproCurl}
                        label="curl"
                        copiedLabel={t("已复制", "Copied")}
                        className="btn btn-sm case-curl-btn"
                        iconSize={12}
                        onError={onCopyError}
                      />
                    ) : !firstWireId ? (
                      <span className="muted text-xs">—</span>
                    ) : null}
                  </div>
                </div>

                {/* Expanded Structured Inspection Drawer */}
                {isOpen && (
                  <div className="case-drawer">
                    {/* Case-level fatal error / timeout / cancellation card */}
                    {c.error && diagnostics.length === 0 && (
                      <div className="err-diag-card sev-critical mb-sm">
                        <div className="err-diag-head">
                          <div className="err-diag-title-group">
                            <span className="err-sev-badge sev-critical">
                              <Icons.ShieldAlert size={12} />
                              <span>{t("执行中止", "Execution Aborted")}</span>
                            </span>
                            <span className="err-http-pill mono">
                              {c.error.code}
                            </span>
                            <strong className="err-diag-title">
                              {c.error.message
                                .toLowerCase()
                                .includes("timed out")
                                ? t("任务超时中断", "Run / Case Timed Out")
                                : t("用例未能正常完成", "Case Terminated")}
                            </strong>
                          </div>
                          <div className="err-owner-badge owner-info">
                            <span className="err-owner-label">
                              {t("状态：", "Status: ")}
                              <strong>{formatStatus(c.status, locale)}</strong>
                            </span>
                          </div>
                        </div>
                        <div className="err-diag-body">
                          <p className="err-diag-why">
                            {localizeRunText(c.error.message, locale)}
                          </p>
                          <div className="err-fix-box">
                            <span className="err-fix-icon" aria-hidden="true">
                              <Icons.Wrench size={13} />
                            </span>
                            <div className="min-w-0">
                              <div className="err-fix-head">
                                <strong>
                                  {t("建议排查步骤", "Next Step")}
                                </strong>
                              </div>
                              <div className="err-fix-text">
                                {c.error.message
                                  .toLowerCase()
                                  .includes("timed out")
                                  ? t(
                                      "请前往「报文抓包」查看最后一条发出的请求是否出现上游卡死或思考过长；可在工作台降低探针档位、减少模型并发或提高超时阈值后重跑。",
                                      "Open Wire Inspector to check whether the last request stalled upstream or spent too long reasoning; reduce depth or raise timeouts before retrying.",
                                    )
                                  : t(
                                      "查看关联抓包或时间线日志以确认中断原因，必要时点击右上角「快速复测」。",
                                      "Inspect linked wire captures or timeline logs to locate the failure point.",
                                    )}
                              </div>
                            </div>
                          </div>
                        </div>
                        <div className="err-diag-actions">
                          <div className="row row-wrap gap-xs">
                            {firstWireId && onJumpToWire && (
                              <button
                                type="button"
                                className="btn btn-sm err-action-wire"
                                onClick={() => onJumpToWire(firstWireId)}
                              >
                                <Icons.ExternalLink size={12} />
                                <span>
                                  {t("查看关联原始抓包", "Inspect Linked Wire")}
                                </span>
                              </button>
                            )}
                            <CopyButton
                              text={buildIncidentTicketText({
                                targetName,
                                runId,
                                caseItem: c,
                                locale,
                              })}
                              label={t("复制工单摘要", "Copy Ticket")}
                              copiedLabel={t("已复制工单", "Copied Ticket")}
                              className="btn btn-secondary btn-sm"
                              iconSize={12}
                              onError={onCopyError}
                            />
                          </div>
                        </div>
                      </div>
                    )}

                    {/* Structured 3-Layer Root-Cause Diagnostics (Prioritized at top of drawer!) */}
                    {diagnostics.length > 0 && (
                      <div className="case-diag-stack mb-sm">
                        {diagnostics.map((dg, i) => (
                          <ErrorDiagnosticCard
                            key={`${c.id}-${dg.stage}-${dg.category}-${i}`}
                            diagnostic={dg}
                            caseItem={c}
                            targetName={targetName}
                            runId={runId}
                            onJumpToWire={onJumpToWire}
                            onCopyError={onCopyError}
                          />
                        ))}
                      </div>
                    )}

                    {/* Assertions Checklist Header (hide dummy single passed completion stub when case aborted with c.error) */}
                    {c.assertions.length > 0 &&
                      !(
                        c.error &&
                        c.assertions.length === 1 &&
                        c.assertions[0]?.passed &&
                        c.assertions[0]?.name === "Case execution completed"
                      ) && (
                        <>
                          <div className="case-drawer-bar">
                            <div className="row row-wrap gap-sm text-xs muted">
                              <strong className="text-ink">
                                {t("校验项明细", "Assertion Checklist")}
                              </strong>
                              <span>
                                {t(
                                  `通过 ${passedAsserts}/${totalAsserts}`,
                                  `${passedAsserts}/${totalAsserts} passed`,
                                )}
                              </span>
                              {c.waterfall?.decodeTps !== undefined && (
                                <span className="mono">
                                  · {c.waterfall.decodeTps} tok/s
                                </span>
                              )}
                              {kv.cacheRead > 0 && (
                                <span
                                  className={`kv-hit-inline mono${kv.fakeCacheSuspected ? " is-fake" : ""}`}
                                >
                                  ·{" "}
                                  {kv.fakeCacheSuspected
                                    ? t("疑似伪缓存读", "Fake KV read")
                                    : t("KV 缓存读", "KV read")}{" "}
                                  {kv.cacheRead.toLocaleString()} (
                                  {kv.cacheHitRatePct ?? 0}%)
                                </span>
                              )}
                              {kv.cacheCreate > 0 && (
                                <span className="mono">
                                  · {t("缓存写", "Cache write")}{" "}
                                  {kv.cacheCreate.toLocaleString()}
                                </span>
                              )}
                              {kv.reasoningTokens > 0 && (
                                <span className="mono">
                                  · {t("思考", "Think")}{" "}
                                  {kv.reasoningTokens.toLocaleString()}
                                </span>
                              )}
                              {kv.speedupRatio && (
                                <span className="mono">
                                  · {t("加速", "Speedup")} {kv.speedupRatio}x
                                </span>
                              )}
                            </div>
                            <div className="row gap-xs">
                              {failedAsserts > 0 &&
                                diagnostics.length === 0 && (
                                  <CopyButton
                                    text={buildIncidentTicketText({
                                      targetName,
                                      runId,
                                      caseItem: c,
                                      locale,
                                    })}
                                    label={t("复制工单摘要", "Copy Ticket")}
                                    copiedLabel={t("已复制", "Copied")}
                                    className="btn btn-secondary btn-sm"
                                    iconSize={11}
                                    onError={onCopyError}
                                  />
                                )}
                              {hasFormulas && (
                                <button
                                  type="button"
                                  className="case-formula-toggle"
                                  onClick={() => setShowFormulas((v) => !v)}
                                >
                                  {showFormulas
                                    ? t("隐藏判定公式", "Hide formulas")
                                    : t("显示判定公式", "Show formulas")}
                                </button>
                              )}
                            </div>
                          </div>

                          <div className="case-assert-panel">
                            {c.assertions.map((a) => {
                              const nameText = localizeRunText(a.name, locale);
                              const msgText = dedupeAssertionMessage(
                                nameText,
                                localizeRunText(a.message, locale),
                              );
                              const sev = !a.passed
                                ? formatAssertionSeverity(a.severity, locale)
                                : null;
                              const showDiff =
                                !a.passed &&
                                (a.expected !== undefined ||
                                  a.actual !== undefined);
                              const assertWireId = a.linkedWireIds?.[0];
                              return (
                                <div
                                  key={a.id}
                                  className={`case-assert-row${a.passed ? "" : " is-fail"}`}
                                >
                                  <span
                                    className={`case-assert-icon ${a.passed ? "ok" : "err"}`}
                                    aria-hidden="true"
                                  >
                                    {a.passed ? (
                                      <Icons.Check size={12} />
                                    ) : (
                                      <Icons.X size={12} />
                                    )}
                                  </span>
                                  <div className="case-assert-name">
                                    <span>{nameText}</span>
                                    {sev && (
                                      <span
                                        className={`assert-sev-tag ${sev.cls}`}
                                      >
                                        {sev.label}
                                      </span>
                                    )}
                                  </div>
                                  <div className="case-assert-msg">
                                    <div>{msgText || "—"}</div>
                                    {showDiff && (
                                      <div className="assert-diff-strip mono">
                                        {a.expected !== undefined && (
                                          <span className="assert-diff-exp">
                                            <em>{t("期望", "Expected")}:</em>{" "}
                                            {a.expected}
                                          </span>
                                        )}
                                        {a.actual !== undefined && (
                                          <span className="assert-diff-act">
                                            <em>{t("实测", "Actual")}:</em>{" "}
                                            {a.actual || t("（空）", "(empty)")}
                                          </span>
                                        )}
                                      </div>
                                    )}
                                    {showFormulas && a.formula && (
                                      <div className="case-assert-formula mono">
                                        {a.formula}
                                      </div>
                                    )}
                                  </div>
                                  <div className="case-assert-thresh">
                                    {a.threshold ? (
                                      <span
                                        className="case-thresh-pill mono"
                                        title={a.formula || a.threshold}
                                      >
                                        {formatThresholdBadge(
                                          a.threshold,
                                          locale,
                                        )}
                                      </span>
                                    ) : null}
                                    {!a.passed &&
                                      assertWireId &&
                                      onJumpToWire && (
                                        <button
                                          type="button"
                                          className="assert-wire-link"
                                          onClick={() =>
                                            onJumpToWire(
                                              assertWireId,
                                              a.faultFrameSeq,
                                            )
                                          }
                                        >
                                          {t("报文", "Wire")}
                                        </button>
                                      )}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </>
                      )}

                    {Array.isArray(c.metrics?.reasoningTokensByTurn) && (
                      <div className="muted text-xs mono mt-xs">
                        {t("每轮思考 Token：", "Reasoning tokens/turn: ")}
                        {c.metrics.reasoningTokensByTurn
                          .map((n) => n ?? t("未上报", "unreported"))
                          .join(" / ")}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </section>
  );
}

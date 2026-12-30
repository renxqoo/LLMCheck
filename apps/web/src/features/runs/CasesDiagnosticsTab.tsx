import React, { useMemo, useState } from "react";
import type { CaseResult } from "@llmcheck/spec";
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
import { CopyButton, Icons, toneForStatus } from "../../shared/ui/index.ts";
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

/** Picks the single most informative one-line takeaway for a collapsed row. */
function buildRowTakeaway(c: CaseResult, locale: Locale): string {
  const failed = c.assertions.find((a) => !a.passed);
  if (failed) {
    const name = localizeRunText(failed.name, locale);
    const msg = dedupeAssertionMessage(
      name,
      localizeRunText(failed.message, locale),
    );
    return msg ? `${name}：${msg}` : name;
  }
  if (c.error?.message) {
    return localizeRunText(c.error.message, locale);
  }
  if (c.assertions.length === 0) return "—";

  // Prefer high-signal passing assertions (real streaming, model reply, HTTP status)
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

interface CasesDiagnosticsTabProps {
  cases: CaseResult[];
  plannedModels?: readonly string[];
  onCopyError: () => void;
}

export function CasesDiagnosticsTab({
  cases,
  plannedModels = [],
  onCopyError,
}: CasesDiagnosticsTabProps) {
  const { locale, t } = useI18n();
  const [statusFilter, setStatusFilter] = useState<StatusFilterKey>("all");
  const [modelFilter, setModelFilter] = useState<string>("all");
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

  // Auto-expand up to first 3 failed/warning/flaky cases so issues surface immediately while passing rows stay compact
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => {
    const initial = new Set<string>();
    for (const c of cases) {
      if (
        c.status === "failed" ||
        c.status === "error" ||
        c.status === "warning" ||
        c.status === "flaky"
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
      if (!q) return true;
      return (
        c.model.toLowerCase().includes(q) ||
        c.caseId.toLowerCase().includes(q) ||
        (c.ruleId ?? "").toLowerCase().includes(q) ||
        c.title.toLowerCase().includes(q) ||
        c.protocol.toLowerCase().includes(q) ||
        cleanCaseTitle(c.title, locale, c.model, c.protocol)
          .toLowerCase()
          .includes(q)
      );
    });
  }, [modelScopedCases, statusFilter, query, locale]);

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
              "异常项默认展开，点击任意行查看逐条校验细节，支持一键复制脱敏复现 curl。",
              "Issues auto-expand; click any row to inspect structured assertions and copy redacted curl repros.",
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

      {/* Filter chips + optional search when >= 6 cases */}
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

        {cases.length >= 6 && (
          <div className="input-search-wrap" style={{ width: 220 }}>
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t(
                "筛选模型、规则、用例或协议…",
                "Filter model, rule or case…",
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
          <span className="case-head-checks">{t("校验结果", "Checks")}</span>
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
            const tone = toneForStatus(c.status);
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
            const diagCount = (c.diagnostics ?? []).length;

            return (
              <div
                key={c.id}
                className={`case-item${isOpen ? " is-open" : ""}${tone === "err" ? " is-err" : ""}`}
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
                      className={`status-dot ${tone} case-row-dot`}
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

                  {/* Col 5: Check summary & 1-line takeaway */}
                  <button
                    type="button"
                    className="case-cell-btn case-summary-cell"
                    tabIndex={-1}
                    onClick={() => toggleRow(c.id)}
                  >
                    <div className="case-check-head">
                      <span className={`case-check-badge tone-${tone}`}>
                        {totalAsserts > 0
                          ? failedAsserts > 0
                            ? t(
                                `${passedAsserts}/${totalAsserts} · ${failedAsserts} 项异常`,
                                `${passedAsserts}/${totalAsserts} · ${failedAsserts} failed`,
                              )
                            : t(
                                `${passedAsserts}/${totalAsserts} 通过`,
                                `${passedAsserts}/${totalAsserts} passed`,
                              )
                          : formatStatus(c.status, locale)}
                      </span>
                      {diagCount > 0 && (
                        <span className="case-diag-pill">
                          {t(`${diagCount} 项根因`, `${diagCount} root cause`)}
                        </span>
                      )}
                    </div>
                    <div
                      className={`case-takeaway${failedAsserts > 0 ? " is-err" : ""}`}
                      title={takeaway}
                    >
                      {takeaway}
                    </div>
                  </button>

                  {/* Col 6: Compact curl copy */}
                  <div className="case-action-cell">
                    {c.reproCurl ? (
                      <CopyButton
                        text={c.reproCurl}
                        label="curl"
                        copiedLabel={t("已复制", "Copied")}
                        className="btn btn-sm case-curl-btn"
                        iconSize={12}
                        onError={onCopyError}
                      />
                    ) : (
                      <span className="muted text-xs">—</span>
                    )}
                  </div>
                </div>

                {/* Expanded Structured Inspection Drawer */}
                {isOpen && (
                  <div className="case-drawer">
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

                    {c.assertions.length > 0 && (
                      <div className="case-assert-panel">
                        {c.assertions.map((a) => {
                          const nameText = localizeRunText(a.name, locale);
                          const msgText = dedupeAssertionMessage(
                            nameText,
                            localizeRunText(a.message, locale),
                          );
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
                              <div className="case-assert-name">{nameText}</div>
                              <div className="case-assert-msg">
                                <div>{msgText || "—"}</div>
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
                                    {formatThresholdBadge(a.threshold, locale)}
                                  </span>
                                ) : null}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}

                    {(c.diagnostics ?? []).length > 0 && (
                      <div className="case-diag-stack">
                        {(c.diagnostics ?? []).map((dg, i) => (
                          <div
                            key={`${c.id}-${dg.stage}-${dg.category}-${i}`}
                            className="case-diag-card"
                          >
                            <div className="row-between row-wrap gap-xs mb-2xs">
                              <span className="mono text-xs fw-semibold">
                                {dg.stage} / {dg.category}
                              </span>
                              <span className="pill text-xs mono">
                                {t("归属：", "Owner: ")}
                                {dg.owner}
                              </span>
                            </div>
                            <div className="text-sm">{dg.why}</div>
                            <div className="text-xs muted mt-2xs">
                              {t("修复建议：", "Fix: ")}
                              {dg.remediation}
                            </div>
                          </div>
                        ))}
                      </div>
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

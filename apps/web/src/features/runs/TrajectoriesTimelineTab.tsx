import React, { useMemo, useState } from "react";
import type {
  CaseResult,
  CaseTrajectoryArtifact,
  RunEvent,
  WireExchange,
} from "@llmcheck/spec";
import {
  formatDurationCompact,
  formatProtocolCompact,
  formatStatus,
  localizeRunText,
  useI18n,
  type Locale,
} from "../../shared/i18n/index.tsx";
import { localizeStepSummary } from "../../shared/live/liveRunState.ts";
import { Icons, StatusPill, type StatusTone } from "../../shared/ui/index.ts";
import { extractAgentStepTelemetry } from "./runMetricsHelper.ts";

export type TimelineCategory =
  "lifecycle" | "case" | "step" | "wire" | "budget";

export interface TimelineEventPresentation {
  category: TimelineCategory;
  categoryLabel: string;
  eventTag: string;
  tone: StatusTone;
  title: string;
  subtitle?: string;
  pills: Array<{ label: string; tone?: StatusTone; mono?: boolean }>;
  budgetPct?: number;
  wireId?: string;
}

export function classifyTimelineCategory(
  type: RunEvent["type"],
): TimelineCategory {
  switch (type) {
    case "run.started":
    case "run.completed":
      return "lifecycle";
    case "case.started":
    case "case.finished":
      return "case";
    case "step.completed":
      return "step";
    case "wire.captured":
      return "wire";
    case "budget.updated":
      return "budget";
  }
}

export function timelineCategoryLabel(
  category: TimelineCategory,
  locale: Locale,
): string {
  switch (category) {
    case "wire":
      return locale === "zh" ? "网络抓包" : "Wire";
    case "step":
      return locale === "zh" ? "步骤进度" : "Step";
    case "case":
      return locale === "zh" ? "用例执行" : "Case";
    case "budget":
      return locale === "zh" ? "预算消耗" : "Budget";
    case "lifecycle":
      return locale === "zh" ? "运行状态" : "Lifecycle";
  }
}

export function describeTimelineEvent(
  ev: RunEvent,
  locale: Locale,
): TimelineEventPresentation {
  const zh = locale === "zh";
  const category = classifyTimelineCategory(ev.type);
  const categoryLabel = timelineCategoryLabel(category, locale);

  switch (ev.type) {
    case "run.started":
      return {
        category,
        categoryLabel,
        eventTag: zh ? "任务启动" : "Run Started",
        tone: "neutral",
        title: zh
          ? `启动体检：${ev.targetName}（共 ${ev.totalCases} 项用例）`
          : `Started audit for ${ev.targetName} (${ev.totalCases} cases)`,
        subtitle: ev.testSetName
          ? zh
            ? `测试方案：${ev.testSetName}`
            : `TestSet: ${ev.testSetName}`
          : undefined,
        pills: [
          ...(ev.budgetLimitUsd !== undefined
            ? [
                {
                  label: zh
                    ? `预算上限 $${ev.budgetLimitUsd}`
                    : `Cap $${ev.budgetLimitUsd}`,
                  mono: true,
                },
              ]
            : []),
        ],
      };

    case "run.completed": {
      const passed = ev.summary.casePassed;
      const total = ev.summary.caseTotal;
      const failed = ev.summary.caseFailed;
      const grade = ev.summary.scorecard.grade;
      const tone: StatusTone =
        ev.summary.status === "cancelled"
          ? "neutral"
          : failed > 0 || grade === "F"
            ? "err"
            : grade === "A" || grade === "B"
              ? "ok"
              : "warn";
      return {
        category,
        categoryLabel,
        eventTag: zh ? "任务结束" : "Run Finished",
        tone,
        title: zh
          ? `体检结束：${formatStatus(ev.summary.status, locale)} · 通过 ${passed}/${total}`
          : `Audit ${formatStatus(ev.summary.status, locale)} · ${passed}/${total} passed`,
        subtitle:
          grade !== "N/A"
            ? zh
              ? `综合评分 ${ev.summary.scorecard.overall}/100（评级 ${grade}）`
              : `Score ${ev.summary.scorecard.overall}/100 (Grade ${grade})`
            : undefined,
        pills: [
          ...(grade !== "N/A"
            ? [
                {
                  label: `${grade} · ${ev.summary.scorecard.overall}`,
                  tone,
                  mono: true,
                },
              ]
            : []),
        ],
      };
    }

    case "case.started":
      return {
        category,
        categoryLabel,
        eventTag: zh ? "用例开始" : "Case Start",
        tone: "neutral",
        title: localizeRunText(ev.title || ev.caseId, locale),
        subtitle: ev.caseId,
        pills: [
          { label: formatProtocolCompact(ev.protocol, locale) },
          { label: ev.driver, mono: true },
          { label: ev.model, mono: true },
          ...(ev.totalSteps
            ? [
                {
                  label: zh ? `${ev.totalSteps} 步` : `${ev.totalSteps} steps`,
                  mono: true,
                },
              ]
            : []),
        ],
      };

    case "case.finished": {
      const r = ev.result;
      const tone: StatusTone =
        r.status === "passed"
          ? "ok"
          : r.status === "failed"
            ? "err"
            : r.status === "warning" || r.status === "flaky"
              ? "warn"
              : "neutral";
      return {
        category,
        categoryLabel,
        eventTag: zh
          ? `用例${formatStatus(r.status, locale)}`
          : `Case ${formatStatus(r.status, locale)}`,
        tone,
        title: localizeRunText(r.title || r.caseId, locale),
        subtitle: r.error?.message ? r.error.message : r.caseId,
        pills: [
          { label: formatStatus(r.status, locale), tone },
          { label: formatDurationCompact(r.durationMs), mono: true },
          ...(r.ttftMs !== undefined
            ? [{ label: `TTFT ${formatDurationCompact(r.ttftMs)}`, mono: true }]
            : []),
        ],
      };
    }

    case "step.completed":
      return {
        category,
        categoryLabel,
        eventTag: zh
          ? `步骤 ${ev.stepIndex + 1}/${ev.totalSteps}`
          : `Step ${ev.stepIndex + 1}/${ev.totalSteps}`,
        tone: "ok",
        title:
          localizeStepSummary(ev.summary, locale) ||
          (zh
            ? `完成第 ${ev.stepIndex + 1}/${ev.totalSteps} 步`
            : `Completed step ${ev.stepIndex + 1}/${ev.totalSteps}`),
        subtitle: ev.caseId,
        pills: [
          { label: `${ev.stepIndex + 1}/${ev.totalSteps}`, mono: true },
          { label: formatDurationCompact(ev.durationMs), mono: true },
        ],
      };

    case "wire.captured": {
      const ok =
        !ev.errorMessage &&
        ev.statusCode !== undefined &&
        ev.statusCode >= 200 &&
        ev.statusCode < 300;
      const tone: StatusTone = ev.errorMessage
        ? "err"
        : ev.statusCode === undefined
          ? "neutral"
          : ok
            ? "ok"
            : "err";
      const pills: TimelineEventPresentation["pills"] = [];
      if (ev.statusCode !== undefined) {
        pills.push({ label: `HTTP ${ev.statusCode}`, tone, mono: true });
      }
      if (ev.protocol) {
        pills.push({ label: formatProtocolCompact(ev.protocol, locale) });
      }
      if (ev.stream !== undefined) {
        pills.push({
          label: ev.stream ? (zh ? "流式" : "Stream") : zh ? "非流式" : "JSON",
        });
      }
      if (ev.ttftMs !== undefined) {
        pills.push({
          label: `${zh ? "首字" : "TTFT"} ${formatDurationCompact(ev.ttftMs)}`,
          mono: true,
        });
      }
      pills.push({
        label: `${zh ? "耗时" : "Total"} ${formatDurationCompact(ev.totalMs)}`,
        mono: true,
      });
      if (ev.inputTokens !== undefined || ev.outputTokens !== undefined) {
        pills.push({
          label: `${ev.inputTokens ?? 0}→${ev.outputTokens ?? 0} tok`,
          mono: true,
        });
      }
      if (ev.cacheReadTokens && ev.cacheReadTokens > 0) {
        pills.push({
          label: `KV ${ev.cacheReadTokens.toLocaleString()}`,
          tone: "ok",
          mono: true,
        });
      }

      return {
        category,
        categoryLabel,
        eventTag: zh ? "网络抓包" : "Wire Capture",
        tone,
        title: ev.errorMessage
          ? ev.errorMessage
          : `${ev.method ?? "POST"} ${ev.endpoint ?? ev.caseId}`,
        subtitle: `${ev.caseId} · ${ev.wireId}`,
        pills,
        wireId: ev.wireId,
      };
    }

    case "budget.updated": {
      const pct =
        ev.budgetLimitUsd > 0
          ? Math.min(100, (ev.estimatedCostUsd / ev.budgetLimitUsd) * 100)
          : 0;
      const tone: StatusTone = pct >= 90 ? "err" : pct >= 65 ? "warn" : "ok";
      return {
        category,
        categoryLabel,
        eventTag: zh ? "预算更新" : "Budget",
        tone,
        title: zh
          ? `累计估算消耗 $${ev.estimatedCostUsd.toFixed(5)} / $${ev.budgetLimitUsd}`
          : `Estimated spend $${ev.estimatedCostUsd.toFixed(5)} / $${ev.budgetLimitUsd}`,
        subtitle: zh
          ? `累计 ${ev.totalTokens.toLocaleString()} tokens（占预算上限 ${pct.toFixed(1)}%）`
          : `${ev.totalTokens.toLocaleString()} tokens (${pct.toFixed(1)}% of cap)`,
        pills: [
          { label: `$${ev.estimatedCostUsd.toFixed(4)}`, tone, mono: true },
          {
            label: `${ev.totalTokens.toLocaleString()} tok`,
            mono: true,
          },
        ],
        budgetPct: pct,
      };
    }
  }
}

function formatClockTime(iso: string, locale: Locale): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString(locale === "zh" ? "zh-CN" : "en-US", {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function formatRelativeOffset(
  iso: string,
  baseMs: number | null,
): string | null {
  if (baseMs === null) return null;
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return null;
  const diff = Math.max(0, t - baseMs);
  return `+${formatDurationCompact(diff)}`;
}

const CATEGORY_ORDER: readonly TimelineCategory[] = [
  "wire",
  "step",
  "case",
  "budget",
  "lifecycle",
];

interface TrajectoriesTimelineTabProps {
  cases?: CaseResult[];
  artifacts: CaseTrajectoryArtifact[];
  timeline: RunEvent[];
  wires: WireExchange[];
  onJumpToWire: (wire: WireExchange) => void;
}

export function TrajectoriesTimelineTab({
  cases = [],
  artifacts,
  timeline,
  wires,
  onJumpToWire,
}: TrajectoriesTimelineTabProps) {
  const { locale, t } = useI18n();
  const [categoryFilter, setCategoryFilter] = useState<
    TimelineCategory | "all"
  >("all");
  const [query, setQuery] = useState("");
  const [newestFirst, setNewestFirst] = useState(false);
  const [viewMode, setViewMode] = useState<"list" | "raw">("list");
  const [expandedSeqs, setExpandedSeqs] = useState<Record<number, boolean>>({});

  const stepRows = useMemo(() => extractAgentStepTelemetry(cases), [cases]);

  const wireById = useMemo(() => {
    const map = new Map<string, WireExchange>();
    for (const w of wires) {
      map.set(w.id, w);
    }
    return map;
  }, [wires]);

  const baseTimestampMs = useMemo(() => {
    if (timeline.length === 0) return null;
    const ms = new Date(timeline[0]!.timestamp).getTime();
    return Number.isNaN(ms) ? null : ms;
  }, [timeline]);

  const categoryCounts = useMemo(() => {
    const counts: Record<TimelineCategory, number> = {
      wire: 0,
      step: 0,
      case: 0,
      budget: 0,
      lifecycle: 0,
    };
    for (const ev of timeline) {
      counts[classifyTimelineCategory(ev.type)] += 1;
    }
    return counts;
  }, [timeline]);

  const presentedTimeline = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = timeline
      .map((ev) => ({
        ev,
        meta: describeTimelineEvent(ev, locale),
      }))
      .filter(({ ev, meta }) => {
        if (categoryFilter !== "all" && meta.category !== categoryFilter) {
          return false;
        }
        if (!q) return true;
        return (
          ev.type.toLowerCase().includes(q) ||
          meta.title.toLowerCase().includes(q) ||
          (meta.subtitle?.toLowerCase().includes(q) ?? false) ||
          meta.pills.some((p) => p.label.toLowerCase().includes(q)) ||
          `#${String(ev.seq).padStart(3, "0")}`.includes(q)
        );
      });
    return newestFirst ? [...list].reverse() : list;
  }, [timeline, locale, categoryFilter, query, newestFirst]);

  const toggleExpand = (seq: number) => {
    setExpandedSeqs((prev) => ({ ...prev, [seq]: !prev[seq] }));
  };

  return (
    <div className="bento-stack">
      {stepRows.length > 0 && (
        <section className="card">
          <div className="card-head">
            <div>
              <h2 className="card-title">
                {t(
                  `Agent 逐轮 KV 缓存命中与耗时明细 (${stepRows.length} 步)`,
                  `Per-Step KV Cache Hit & Latency Telemetry (${stepRows.length} steps)`,
                )}
              </h2>
              <p className="card-desc">
                {t(
                  "观察多步长任务每轮的 KV 缓存读取增量、命中率变化与耗时趋势，快速识别中途缓存失效或重新预填充。",
                  "Track per-turn KV cache reads, hit rate progression, and step latency to catch mid-session cache invalidation.",
                )}
              </p>
            </div>
          </div>
          <div className="table-wrap table-scroll">
            <table className="table">
              <thead>
                <tr>
                  <th>{t("步数", "Step")}</th>
                  <th>{t("驱动", "Driver")}</th>
                  <th>{t("耗时", "Latency")}</th>
                  <th>{t("有效输入", "Input Tok")}</th>
                  <th>{t("KV 缓存命中读", "KV Cache Read")}</th>
                  <th>{t("缓存命中率", "KV Hit %")}</th>
                  <th>{t("输出 / 思考", "Out / Think")}</th>
                  <th>{t("摘要", "Summary")}</th>
                </tr>
              </thead>
              <tbody>
                {stepRows.map((row) => (
                  <tr key={`${row.caseId}-${row.stepIndex}`}>
                    <td className="mono fw-semibold nowrap">
                      #{row.stepIndex + 1}
                    </td>
                    <td className="mono muted nowrap">{row.driver}</td>
                    <td className="mono nowrap">
                      {formatDurationCompact(row.durationMs)}
                    </td>
                    <td className="mono nowrap">
                      {row.inputTokens > 0
                        ? row.inputTokens.toLocaleString()
                        : "—"}
                    </td>
                    <td className="mono nowrap">
                      {row.cacheReadTokens > 0 ? (
                        <span className="kv-hit-badge">
                          {row.cacheReadTokens.toLocaleString()}
                        </span>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td className="nowrap">
                      {row.cacheHitRatePct !== undefined ? (
                        <div className="row gap-xs">
                          <div
                            className="progress-track progress-track-sm"
                            style={{ width: 64 }}
                          >
                            <div
                              className="progress-fill"
                              style={{ width: `${row.cacheHitRatePct}%` }}
                            />
                          </div>
                          <span className="mono text-xs">
                            {row.cacheHitRatePct.toFixed(1)}%
                          </span>
                        </div>
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </td>
                    <td className="mono nowrap">
                      {row.outputTokens.toLocaleString()}
                      {row.reasoningTokens > 0
                        ? ` / ${row.reasoningTokens.toLocaleString()}`
                        : ""}
                    </td>
                    <td className="muted">{row.summary || "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {artifacts.length > 0 && (
        <section className="card">
          <div className="card-head">
            <div>
              <h2 className="card-title">
                {t(
                  `场景与 Agent 执行轨迹 (${artifacts.length})`,
                  `Scenario & Agent Trajectories (${artifacts.length})`,
                )}
              </h2>
              <p className="card-desc">
                {t(
                  "点击任意轮次标签可直接跳转至对应的脱敏抓包报文。",
                  "Click any turn chip to jump straight to its captured wire frame.",
                )}
              </p>
            </div>
          </div>
          {artifacts.map((art) => (
            <div key={art.caseId} className="artifact-item">
              <div className="row row-wrap gap-sm mb-sm">
                <strong className="mono">{art.caseId}</strong>
                <span className="pill">{art.template}</span>
                <StatusPill
                  label={
                    art.objectivePassed
                      ? t("验证通过", "VERIFIED")
                      : t("验证失败", "FAILED")
                  }
                  tone={art.objectivePassed ? "ok" : "err"}
                />
              </div>
              <p className="muted mt-0 mb-sm">{art.verificationOutput}</p>
              <div className="chip-group">
                {art.turns.map(
                  (turn) =>
                    turn.wireId && (
                      <button
                        key={turn.wireId}
                        className="chip mono"
                        type="button"
                        onClick={() => {
                          const wire = wireById.get(turn.wireId!);
                          if (wire) {
                            onJumpToWire(wire);
                          }
                        }}
                      >
                        {t("第", "Turn ")}
                        {turn.stepIndex + 1}
                        {t("轮", "")} · {turn.requestId ?? turn.wireId}
                      </button>
                    ),
                )}
              </div>
              <div className={art.fileDiffs.length ? "bento-2-eq" : undefined}>
                <div className="console-box">
                  {JSON.stringify(art.turns, null, 2)}
                </div>
                {art.fileDiffs.length > 0 && (
                  <div className="console-box">
                    {JSON.stringify(art.fileDiffs, null, 2)}
                  </div>
                )}
              </div>
            </div>
          ))}
        </section>
      )}

      <section className="card">
        <div className="card-head card-head-compact">
          <div>
            <h2 className="card-title">
              {t(
                `执行时间线（${timeline.length} 条事件）`,
                `Execution Timeline (${timeline.length} events)`,
              )}
            </h2>
            <p className="card-desc">
              {t(
                "按类别直观查看每次抓包、步骤进度、用例结果与预算消耗；点击抓包行可直接查看原始报文。",
                "Filter events visually by category — inspect wires, steps, cases, and spend at a glance.",
              )}
            </p>
          </div>
          <div className="row row-wrap gap-xs">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => setNewestFirst((v) => !v)}
            >
              {newestFirst
                ? t("最新在前", "Newest First")
                : t("按时间正序", "Chronological")}
            </button>
            <div
              className="segmented segmented-sm"
              role="group"
              aria-label={t("时间线展示视图", "Timeline view mode")}
            >
              <button
                type="button"
                className={`segmented-btn ${viewMode === "list" ? "active" : ""}`}
                onClick={() => setViewMode("list")}
              >
                {t("列表视图", "Visual List")}
              </button>
              <button
                type="button"
                className={`segmented-btn ${viewMode === "raw" ? "active" : ""}`}
                onClick={() => setViewMode("raw")}
              >
                {t("原始日志", "Raw Log")}
              </button>
            </div>
          </div>
        </div>

        {timeline.length === 0 ? (
          <div className="inset-tile muted text-sm mt-sm">
            {t(
              "暂无持久化时间线事件记录。",
              "No persisted timeline events recorded.",
            )}
          </div>
        ) : (
          <div className="stack-sm mt-sm">
            {/* Visual Category Proportion Bar */}
            <div
              className="tl-category-bar"
              aria-label={t("事件类别分布", "Event category breakdown")}
            >
              {CATEGORY_ORDER.map((cat) => {
                const count = categoryCounts[cat];
                if (count === 0) return null;
                const pct = (count / timeline.length) * 100;
                return (
                  <button
                    key={cat}
                    type="button"
                    className={`tl-bar-seg tl-cat-${cat}${categoryFilter === cat ? " active" : ""}`}
                    style={{ width: `${pct}%` }}
                    title={`${timelineCategoryLabel(cat, locale)}: ${count} (${pct.toFixed(0)}%)`}
                    onClick={() =>
                      setCategoryFilter((prev) => (prev === cat ? "all" : cat))
                    }
                  />
                );
              })}
            </div>

            {/* Category Filter Chips + Search */}
            <div className="row-between row-wrap gap-sm">
              <div className="chip-group m-0">
                <button
                  type="button"
                  className={`chip ${categoryFilter === "all" ? "selected" : ""}`}
                  onClick={() => setCategoryFilter("all")}
                >
                  <span>{t("全部", "All")}</span>
                  <span className="chip-count">{timeline.length}</span>
                </button>
                {CATEGORY_ORDER.map((cat) => {
                  const count = categoryCounts[cat];
                  return (
                    <button
                      key={cat}
                      type="button"
                      className={`chip tl-filter-chip ${categoryFilter === cat ? "selected" : ""}${count === 0 ? " chip-zero" : ""}`}
                      onClick={() =>
                        setCategoryFilter((prev) =>
                          prev === cat ? "all" : cat,
                        )
                      }
                    >
                      <span
                        className={`tl-cat-dot tl-cat-${cat}`}
                        aria-hidden="true"
                      />
                      <span>{timelineCategoryLabel(cat, locale)}</span>
                      <span className="chip-count">{count}</span>
                    </button>
                  );
                })}
              </div>

              <div className="input-search-wrap search-compact">
                <input
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={t("筛选用例 / 状态 / wireId…", "Filter events…")}
                  aria-label={t("筛选时间线事件", "Filter timeline events")}
                />
                <span className="input-search-icon">
                  <Icons.Search size={13} />
                </span>
              </div>
            </div>

            {viewMode === "raw" ? (
              <div className="console-box console-box-md">
                {presentedTimeline.length > 0
                  ? presentedTimeline
                      .map(
                        ({ ev }) =>
                          `#${String(ev.seq).padStart(3, "0")} [${ev.timestamp}] ${ev.type} ${JSON.stringify(ev)}`,
                      )
                      .join("\n")
                  : t("没有匹配的事件记录。", "No matching timeline events.")}
              </div>
            ) : presentedTimeline.length === 0 ? (
              <div className="inset-tile muted text-sm text-center">
                {t("当前筛选条件下暂无事件。", "No events match this filter.")}
              </div>
            ) : (
              <div className="tl-list" role="list">
                {presentedTimeline.map(({ ev, meta }) => {
                  const rel = formatRelativeOffset(
                    ev.timestamp,
                    baseTimestampMs,
                  );
                  const linkedWire = meta.wireId
                    ? wireById.get(meta.wireId)
                    : undefined;
                  const isExpanded = Boolean(expandedSeqs[ev.seq]);
                  return (
                    <div
                      key={`${ev.seq}-${ev.type}`}
                      className={`tl-row tl-row-${meta.category}`}
                      role="listitem"
                    >
                      <div className="tl-row-main">
                        <div className="tl-col-time">
                          <span className="tl-seq mono">
                            #{String(ev.seq).padStart(3, "0")}
                          </span>
                          <span className="tl-clock mono">
                            {formatClockTime(ev.timestamp, locale)}
                          </span>
                          {rel && (
                            <span className="tl-rel mono muted">{rel}</span>
                          )}
                        </div>

                        <div className="tl-col-cat">
                          <span
                            className={`tl-cat-badge tl-cat-${meta.category}`}
                          >
                            <span
                              className={`tl-cat-dot tl-cat-${meta.category}`}
                              aria-hidden="true"
                            />
                            <span>{meta.categoryLabel}</span>
                          </span>
                          <span className="tl-event-sub text-xs muted">
                            {meta.eventTag}
                          </span>
                        </div>

                        <div className="tl-col-body">
                          <div className="tl-title">{meta.title}</div>
                          {meta.subtitle && (
                            <div className="tl-subtitle mono">
                              {meta.subtitle}
                            </div>
                          )}
                          {meta.budgetPct !== undefined && (
                            <div
                              className="progress-track progress-track-sm mt-xs"
                              style={{ maxWidth: 220 }}
                            >
                              <div
                                className="progress-fill"
                                style={{
                                  width: `${Math.max(2, meta.budgetPct)}%`,
                                }}
                              />
                            </div>
                          )}
                          {meta.pills.length > 0 && (
                            <div className="tl-pill-row">
                              {meta.pills.map((p, idx) =>
                                p.tone ? (
                                  <StatusPill
                                    key={`${p.label}-${idx}`}
                                    label={p.label}
                                    tone={p.tone}
                                    mono={p.mono}
                                  />
                                ) : (
                                  <span
                                    key={`${p.label}-${idx}`}
                                    className={`pill text-xs${p.mono ? " mono" : ""}`}
                                  >
                                    {p.label}
                                  </span>
                                ),
                              )}
                            </div>
                          )}
                        </div>

                        <div className="tl-col-actions">
                          {linkedWire && (
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              onClick={() => onJumpToWire(linkedWire)}
                            >
                              <span>{t("查看报文", "Wire")}</span>
                              <Icons.ArrowRight size={12} />
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn btn-sm"
                            aria-expanded={isExpanded}
                            onClick={() => toggleExpand(ev.seq)}
                          >
                            <span>JSON</span>
                            <Icons.ChevronDown
                              size={11}
                              className={isExpanded ? "rotate-180" : undefined}
                            />
                          </button>
                        </div>
                      </div>

                      {isExpanded && (
                        <pre className="console-box tl-json-detail">
                          {JSON.stringify(ev, null, 2)}
                        </pre>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}

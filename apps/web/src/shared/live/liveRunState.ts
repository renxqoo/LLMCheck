import type {
  CaseResult,
  CaseStatus,
  DriverId,
  ProtocolId,
  RunEvent,
  RunSummary,
  SuiteId,
} from "@llmcheck/spec";
import {
  formatLayer,
  formatProtocolLabel,
  formatStatus,
  formatSuite,
  formatVerdict,
  type Locale,
} from "../i18n/index.tsx";

export type LiveCaseStatus = "queued" | "running" | CaseStatus;

export interface LiveWireSnapshot {
  readonly wireId: string;
  readonly protocol?: ProtocolId;
  readonly method?: string;
  readonly endpoint?: string;
  readonly stream?: boolean;
  readonly statusCode?: number;
  readonly ttftMs?: number;
  readonly totalMs: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly reasoningTokens?: number;
  readonly cacheReadTokens?: number;
  readonly errorMessage?: string;
  readonly timestamp: string;
}

export interface LiveStepSnapshot {
  readonly stepIndex: number;
  readonly totalSteps: number;
  readonly summary: string;
  readonly durationMs: number;
  readonly timestamp: string;
}

export interface LiveCaseState {
  readonly caseId: string;
  readonly suiteId: SuiteId;
  readonly protocol: ProtocolId;
  readonly driver: DriverId;
  readonly model: string;
  readonly title: string;
  readonly status: LiveCaseStatus;
  readonly startedAtMs?: number;
  readonly finishedAtMs?: number;
  readonly durationMs?: number;
  readonly ttftMs?: number;
  readonly tps?: number;
  readonly totalSteps?: number;
  readonly completedSteps: number;
  readonly latestStep?: LiveStepSnapshot;
  readonly steps: readonly LiveStepSnapshot[];
  readonly wireCount: number;
  readonly errorWireCount: number;
  readonly lastWire?: LiveWireSnapshot;
  readonly keyFinding?: string;
}

export interface LiveFeedEntry {
  readonly seq: number;
  readonly timestamp: string;
  readonly kind: "milestone" | "step" | "wire" | "budget" | "error";
  readonly tone: "neutral" | "ok" | "warn" | "err";
  readonly caseId?: string;
  readonly event: RunEvent;
}

export interface LiveRunState {
  readonly runId: string | null;
  readonly status:
    "idle" | "connecting" | "running" | "completed" | "cancelled" | "failed";
  readonly targetName: string;
  readonly testSetName?: string;
  readonly startedAtMs: number | null;
  readonly finishedAtMs: number | null;
  readonly totalCases: number;
  readonly completedCount: number;
  readonly passedCount: number;
  readonly warnedCount: number;
  readonly failedCount: number;
  readonly skippedCount: number;
  readonly wireCount: number;
  readonly errorWireCount: number;
  readonly estimatedCostUsd: number;
  readonly budgetLimitUsd: number | null;
  readonly totalTokens: number;
  readonly cases: readonly LiveCaseState[];
  readonly feed: readonly LiveFeedEntry[];
  readonly summary?: RunSummary;
}

const MAX_FEED_ENTRIES = 500;
const LAYER_PREFIX_RE =
  /^\[(L0_logprob_distribution|L1_crypto_signature|L2_tokenizer_metadata|L3s_sequence_fingerprint|L3_single_token_jsd|L4b_behavioral_quantization|L4_dynamic_anti_fraud|L5_dynamic_capability)\]\s+(pass|warn|fail|skipped):\s*(.*)$/i;

function parseTimestampMs(ts: string): number {
  const parsed = Date.parse(ts);
  return Number.isFinite(parsed) ? parsed : Date.now();
}

export function formatElapsedDuration(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  if (safe < 1000) return `${safe}ms`;
  const totalSec = Math.floor(safe / 1000);
  if (totalSec < 60) {
    return `${(safe / 1000).toFixed(safe < 10_000 ? 1 : 0)}s`;
  }
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 10_000) return `${(tokens / 1000).toFixed(1)}k`;
  return tokens.toLocaleString();
}

export function localizeStepSummary(summary: string, locale: Locale): string {
  const match = LAYER_PREFIX_RE.exec(summary.trim());
  if (!match) return summary;
  const [, layerId, rawStatus, detail] = match;
  const layerName = formatLayer(layerId!, locale);
  const statusLabel = formatStatus(rawStatus!.toLowerCase(), locale);
  return locale === "zh"
    ? `${layerName} [${statusLabel}]：${detail}`
    : `${layerName} [${statusLabel}]: ${detail}`;
}

function extractKeyFinding(
  result: CaseResult,
  locale: Locale,
): string | undefined {
  const zh = locale === "zh";
  if (result.metrics && typeof result.metrics.verdict === "string") {
    const verdict = formatVerdict(result.metrics.verdict, locale);
    const topCands = Array.isArray(result.metrics.topCandidates)
      ? (result.metrics.topCandidates as Array<{
          modelId?: string;
          posteriorProbability?: number;
          similarity?: number;
        }>)
      : [];
    const top1 = topCands[0];
    const score =
      typeof result.metrics.authenticityScore === "number"
        ? `${result.metrics.authenticityScore}/100`
        : "";
    if (top1?.modelId) {
      const prob =
        typeof top1.posteriorProbability === "number"
          ? ` (${(top1.posteriorProbability * 100).toFixed(1)}%)`
          : typeof top1.similarity === "number"
            ? ` (${(top1.similarity * 100).toFixed(0)}%)`
            : "";
      return zh
        ? `${verdict}${score ? ` ${score}` : ""} · 最接近 ${top1.modelId}${prob}`
        : `${verdict}${score ? ` ${score}` : ""} · Top match ${top1.modelId}${prob}`;
    }
    return score ? `${verdict} (${score})` : verdict;
  }

  const failedCritical = result.assertions.find(
    (a) => !a.passed && (a.severity === "critical" || a.severity === "error"),
  );
  if (failedCritical?.message) return failedCritical.message;

  const warned = result.assertions.find(
    (a) => !a.passed && a.severity === "warning",
  );
  if (warned?.message) return warned.message;

  if (result.error?.message) return result.error.message;

  const aiRev = result.metrics?.aiReview as
    { score?: number; reason?: string } | undefined;
  if (aiRev && typeof aiRev.score === "number") {
    return zh
      ? `AI 评审 ${aiRev.score}/100${aiRev.reason ? ` · ${aiRev.reason}` : ""}`
      : `AI Review ${aiRev.score}/100${aiRev.reason ? ` · ${aiRev.reason}` : ""}`;
  }
  return undefined;
}

export function formatWireInlineMeta(
  wire: Pick<
    LiveWireSnapshot,
    | "statusCode"
    | "endpoint"
    | "stream"
    | "ttftMs"
    | "totalMs"
    | "inputTokens"
    | "outputTokens"
    | "reasoningTokens"
    | "cacheReadTokens"
    | "errorMessage"
  >,
  locale: Locale,
): string {
  const zh = locale === "zh";
  const parts: string[] = [];
  if (wire.endpoint) parts.push(wire.endpoint);
  if (wire.statusCode !== undefined) {
    parts.push(`HTTP ${wire.statusCode}`);
  } else if (wire.errorMessage) {
    parts.push(wire.errorMessage);
  } else {
    parts.push("ERR");
  }
  if (wire.stream) parts.push("SSE");
  if (wire.ttftMs !== undefined) {
    parts.push(`TTFT ${Math.round(wire.ttftMs)}ms`);
  }
  parts.push(formatElapsedDuration(wire.totalMs));
  const tokParts: string[] = [];
  if (wire.inputTokens !== undefined && wire.inputTokens > 0) {
    tokParts.push(
      zh
        ? `入 ${formatCompactTokens(wire.inputTokens)}`
        : `in ${formatCompactTokens(wire.inputTokens)}`,
    );
  }
  if (wire.outputTokens !== undefined && wire.outputTokens > 0) {
    const thinkSuffix =
      wire.reasoningTokens !== undefined && wire.reasoningTokens > 0
        ? zh
          ? `(思 ${formatCompactTokens(wire.reasoningTokens)})`
          : `(think ${formatCompactTokens(wire.reasoningTokens)})`
        : "";
    tokParts.push(
      zh
        ? `出 ${formatCompactTokens(wire.outputTokens)}${thinkSuffix}`
        : `out ${formatCompactTokens(wire.outputTokens)}${thinkSuffix}`,
    );
  }
  if (wire.cacheReadTokens !== undefined && wire.cacheReadTokens > 0) {
    tokParts.push(
      zh
        ? `缓存 ${formatCompactTokens(wire.cacheReadTokens)}`
        : `cache ${formatCompactTokens(wire.cacheReadTokens)}`,
    );
  }
  if (tokParts.length > 0) parts.push(tokParts.join(" / "));
  return parts.join(" · ");
}

export function formatLiveRunEvent(ev: RunEvent, locale: Locale): string {
  const zh = locale === "zh";
  switch (ev.type) {
    case "run.started": {
      const tsTag = ev.testSetName ? ` · ${ev.testSetName}` : "";
      const budgetTag =
        ev.budgetLimitUsd !== undefined
          ? zh
            ? ` · 预算上限 $${ev.budgetLimitUsd.toFixed(2)}`
            : ` · budget $${ev.budgetLimitUsd.toFixed(2)}`
          : "";
      return zh
        ? `▶ 审计任务启动：目标 ${ev.targetName}${tsTag}，共 ${ev.totalCases} 项用例${budgetTag}`
        : `▶ Run started: ${ev.targetName}${tsTag} — ${ev.totalCases} case(s)${budgetTag}`;
    }
    case "case.started": {
      const proto = formatProtocolLabel(ev.protocol, locale);
      const suite = formatSuite(ev.suiteId, locale);
      return zh
        ? `• 开始执行 [${proto} · ${suite}] ${ev.title || ev.caseId}`
        : `• Started [${proto} · ${suite}] ${ev.title || ev.caseId}`;
    }
    case "step.completed": {
      const detail = localizeStepSummary(ev.summary, locale);
      const dur =
        ev.durationMs > 0 ? ` (${formatElapsedDuration(ev.durationMs)})` : "";
      return zh
        ? `  ↳ 步骤 ${ev.stepIndex + 1}/${ev.totalSteps}：${detail}${dur}`
        : `  ↳ step ${ev.stepIndex + 1}/${ev.totalSteps}: ${detail}${dur}`;
    }
    case "wire.captured": {
      const meta = formatWireInlineMeta(ev, locale);
      return zh ? `  · 请求完成：${meta}` : `  · wire: ${meta}`;
    }
    case "budget.updated":
      return zh
        ? `  $ 预算消耗：$${ev.estimatedCostUsd.toFixed(4)} / $${ev.budgetLimitUsd.toFixed(2)}（${formatCompactTokens(ev.totalTokens)} token）`
        : `  $ budget: $${ev.estimatedCostUsd.toFixed(4)} / $${ev.budgetLimitUsd.toFixed(2)} (${formatCompactTokens(ev.totalTokens)} tok)`;
    case "case.finished": {
      const dur = formatElapsedDuration(ev.result.durationMs);
      const ttft = ev.result.ttftMs
        ? ` · TTFT ${Math.round(ev.result.ttftMs)}ms`
        : "";
      const finding = extractKeyFinding(ev.result, locale);
      const suffix = finding ? ` — ${finding}` : "";
      return `[${formatStatus(ev.result.status, locale)}] ${ev.result.caseId} (${dur}${ttft})${suffix}`;
    }
    case "run.completed": {
      const evalPart = ev.summary.evaluation
        ? zh
          ? `${ev.summary.evaluation.verdictLabel} (${ev.summary.evaluation.customScore}/100)`
          : `${ev.summary.evaluation.verdictLabel} (${ev.summary.evaluation.customScore}/100)`
        : zh
          ? `评级 ${ev.summary.scorecard.grade} (${ev.summary.scorecard.overall}/100)`
          : `Grade ${ev.summary.scorecard.grade} (${ev.summary.scorecard.overall}/100)`;
      return zh
        ? `■ 运行结束：${formatStatus(ev.summary.status, locale)} — ${evalPart} · 估算 $${ev.summary.estimatedCostUsd.toFixed(4)}`
        : `■ Completed: ${ev.summary.status.toUpperCase()} — ${evalPart} · Est. $${ev.summary.estimatedCostUsd.toFixed(4)}`;
    }
  }
}

export function createInitialLiveRunState(
  runId: string | null = null,
): LiveRunState {
  return {
    runId,
    status: runId ? "connecting" : "idle",
    targetName: "",
    startedAtMs: runId ? Date.now() : null,
    finishedAtMs: null,
    totalCases: 0,
    completedCount: 0,
    passedCount: 0,
    warnedCount: 0,
    failedCount: 0,
    skippedCount: 0,
    wireCount: 0,
    errorWireCount: 0,
    estimatedCostUsd: 0,
    budgetLimitUsd: null,
    totalTokens: 0,
    cases: [],
    feed: [],
  };
}

function appendFeed(
  feed: readonly LiveFeedEntry[],
  entry: LiveFeedEntry,
): readonly LiveFeedEntry[] {
  if (feed.length >= MAX_FEED_ENTRIES) {
    return [...feed.slice(-(MAX_FEED_ENTRIES - 1)), entry];
  }
  return [...feed, entry];
}

function recomputeCounts(cases: readonly LiveCaseState[]) {
  let completedCount = 0;
  let passedCount = 0;
  let warnedCount = 0;
  let failedCount = 0;
  let skippedCount = 0;
  for (const c of cases) {
    if (c.status === "queued" || c.status === "running") continue;
    completedCount += 1;
    if (c.status === "passed") passedCount += 1;
    else if (c.status === "warning" || c.status === "flaky") warnedCount += 1;
    else if (c.status === "skipped") skippedCount += 1;
    else failedCount += 1;
  }
  return {
    completedCount,
    passedCount,
    warnedCount,
    failedCount,
    skippedCount,
  };
}

export function applyRunEventToLiveState(
  state: LiveRunState,
  ev: RunEvent,
  locale: Locale = "zh",
): LiveRunState {
  const tsMs = parseTimestampMs(ev.timestamp);

  switch (ev.type) {
    case "run.started": {
      const plannedCases: LiveCaseState[] = (ev.plannedCases ?? []).map(
        (pc) => ({
          caseId: pc.caseId,
          suiteId: pc.suiteId,
          protocol: pc.protocol,
          driver: pc.driver,
          model: pc.model,
          title: pc.title,
          status: "queued",
          totalSteps: pc.totalSteps,
          completedSteps: 0,
          steps: [],
          wireCount: 0,
          errorWireCount: 0,
        }),
      );
      return {
        ...state,
        runId: ev.runId,
        status: "running",
        targetName: ev.targetName,
        testSetName: ev.testSetName ?? state.testSetName,
        startedAtMs: tsMs,
        finishedAtMs: null,
        totalCases: ev.totalCases,
        budgetLimitUsd: ev.budgetLimitUsd ?? state.budgetLimitUsd,
        cases: plannedCases.length > 0 ? plannedCases : state.cases,
        feed: appendFeed(state.feed, {
          seq: ev.seq,
          timestamp: ev.timestamp,
          kind: "milestone",
          tone: "neutral",
          event: ev,
        }),
      };
    }

    case "case.started": {
      const idx = state.cases.findIndex((c) => c.caseId === ev.caseId);
      const nextCases = state.cases.slice();
      if (idx >= 0) {
        const existing = nextCases[idx]!;
        nextCases[idx] = {
          ...existing,
          status: "running",
          startedAtMs: tsMs,
          totalSteps: ev.totalSteps ?? existing.totalSteps,
        };
      } else {
        nextCases.push({
          caseId: ev.caseId,
          suiteId: ev.suiteId,
          protocol: ev.protocol,
          driver: ev.driver,
          model: ev.model,
          title: ev.title,
          status: "running",
          startedAtMs: tsMs,
          totalSteps: ev.totalSteps,
          completedSteps: 0,
          steps: [],
          wireCount: 0,
          errorWireCount: 0,
        });
      }
      return {
        ...state,
        runId: ev.runId,
        status: state.status === "connecting" ? "running" : state.status,
        startedAtMs: state.startedAtMs ?? tsMs,
        totalCases: Math.max(state.totalCases, nextCases.length),
        cases: nextCases,
        feed: appendFeed(state.feed, {
          seq: ev.seq,
          timestamp: ev.timestamp,
          kind: "milestone",
          tone: "neutral",
          caseId: ev.caseId,
          event: ev,
        }),
      };
    }

    case "step.completed": {
      const stepSnap: LiveStepSnapshot = {
        stepIndex: ev.stepIndex,
        totalSteps: ev.totalSteps,
        summary: ev.summary,
        durationMs: ev.durationMs,
        timestamp: ev.timestamp,
      };
      const idx = state.cases.findIndex((c) => c.caseId === ev.caseId);
      const nextCases = state.cases.slice();
      if (idx >= 0) {
        const cur = nextCases[idx]!;
        nextCases[idx] = {
          ...cur,
          totalSteps: Math.max(cur.totalSteps ?? 0, ev.totalSteps),
          completedSteps: Math.max(cur.completedSteps, ev.stepIndex + 1),
          latestStep: stepSnap,
          steps: [...cur.steps, stepSnap],
        };
      }
      const lowerSummary = ev.summary.toLowerCase();
      const tone: LiveFeedEntry["tone"] =
        lowerSummary.includes("] fail:") || lowerSummary.includes("failed")
          ? "err"
          : lowerSummary.includes("] warn:") ||
              lowerSummary.includes("below passscore")
            ? "warn"
            : "ok";
      return {
        ...state,
        cases: nextCases,
        feed: appendFeed(state.feed, {
          seq: ev.seq,
          timestamp: ev.timestamp,
          kind: "step",
          tone,
          caseId: ev.caseId,
          event: ev,
        }),
      };
    }

    case "wire.captured": {
      const isErr =
        ev.statusCode === undefined ||
        ev.statusCode >= 400 ||
        Boolean(ev.errorMessage);
      const wireSnap: LiveWireSnapshot = {
        wireId: ev.wireId,
        protocol: ev.protocol,
        method: ev.method,
        endpoint: ev.endpoint,
        stream: ev.stream,
        statusCode: ev.statusCode,
        ttftMs: ev.ttftMs,
        totalMs: ev.totalMs,
        inputTokens: ev.inputTokens,
        outputTokens: ev.outputTokens,
        reasoningTokens: ev.reasoningTokens,
        cacheReadTokens: ev.cacheReadTokens,
        errorMessage: ev.errorMessage,
        timestamp: ev.timestamp,
      };
      const idx = state.cases.findIndex((c) => c.caseId === ev.caseId);
      const nextCases = state.cases.slice();
      if (idx >= 0) {
        const cur = nextCases[idx]!;
        nextCases[idx] = {
          ...cur,
          wireCount: cur.wireCount + 1,
          errorWireCount: cur.errorWireCount + (isErr ? 1 : 0),
          lastWire: wireSnap,
        };
      }
      return {
        ...state,
        wireCount: state.wireCount + 1,
        errorWireCount: state.errorWireCount + (isErr ? 1 : 0),
        cases: nextCases,
        feed: appendFeed(state.feed, {
          seq: ev.seq,
          timestamp: ev.timestamp,
          kind: isErr ? "error" : "wire",
          tone: isErr ? "err" : "neutral",
          caseId: ev.caseId,
          event: ev,
        }),
      };
    }

    case "budget.updated": {
      return {
        ...state,
        estimatedCostUsd: ev.estimatedCostUsd,
        budgetLimitUsd: ev.budgetLimitUsd,
        totalTokens: ev.totalTokens,
        feed: appendFeed(state.feed, {
          seq: ev.seq,
          timestamp: ev.timestamp,
          kind: "budget",
          tone:
            ev.estimatedCostUsd / ev.budgetLimitUsd >= 0.85
              ? "warn"
              : "neutral",
          event: ev,
        }),
      };
    }

    case "case.finished": {
      const r = ev.result;
      const keyFinding = extractKeyFinding(r, locale);
      const idx = state.cases.findIndex((c) => c.caseId === r.caseId);
      const nextCases = state.cases.slice();
      if (idx >= 0) {
        const cur = nextCases[idx]!;
        nextCases[idx] = {
          ...cur,
          status: r.status,
          finishedAtMs: tsMs,
          durationMs: r.durationMs,
          ttftMs: r.ttftMs,
          tps: r.waterfall?.decodeTps ?? r.tps,
          keyFinding,
        };
      } else {
        nextCases.push({
          caseId: r.caseId,
          suiteId: r.suiteId,
          protocol: r.protocol,
          driver: r.driver,
          model: r.model,
          title: r.title,
          status: r.status,
          finishedAtMs: tsMs,
          durationMs: r.durationMs,
          ttftMs: r.ttftMs,
          tps: r.waterfall?.decodeTps ?? r.tps,
          completedSteps: 0,
          steps: [],
          wireCount: r.wireIds.length,
          errorWireCount: 0,
          keyFinding,
        });
      }
      const counts = recomputeCounts(nextCases);
      const tone: LiveFeedEntry["tone"] =
        r.status === "passed"
          ? "ok"
          : r.status === "warning" || r.status === "flaky"
            ? "warn"
            : r.status === "skipped"
              ? "neutral"
              : "err";
      return {
        ...state,
        ...counts,
        totalCases: Math.max(state.totalCases, nextCases.length),
        cases: nextCases,
        feed: appendFeed(state.feed, {
          seq: ev.seq,
          timestamp: ev.timestamp,
          kind: "milestone",
          tone,
          caseId: r.caseId,
          event: ev,
        }),
      };
    }

    case "run.completed": {
      const finalStatus =
        ev.summary.status === "cancelled"
          ? "cancelled"
          : ev.summary.status === "failed"
            ? "failed"
            : "completed";
      return {
        ...state,
        status: finalStatus,
        finishedAtMs: tsMs,
        estimatedCostUsd: ev.summary.estimatedCostUsd,
        budgetLimitUsd: ev.summary.budgetLimitUsd,
        totalTokens: ev.summary.totalInputTokens + ev.summary.totalOutputTokens,
        summary: ev.summary,
        feed: appendFeed(state.feed, {
          seq: ev.seq,
          timestamp: ev.timestamp,
          kind: "milestone",
          tone:
            finalStatus === "completed"
              ? ev.summary.caseFailed > 0
                ? "warn"
                : "ok"
              : "err",
          event: ev,
        }),
      };
    }
  }
}

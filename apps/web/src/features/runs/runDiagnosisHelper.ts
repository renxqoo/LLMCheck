import { isRunActive } from "@llmcheck/spec";
import type { RunSummary, RunDetail, WireExchange } from "@llmcheck/spec";
import {
  formatDurationCompact,
  formatProtocolCompact,
  formatSuite,
  type Locale,
} from "../../shared/i18n/index.tsx";
import type { StatusTone } from "../../shared/ui/index.ts";
import {
  classifyCaseStreamMode,
  computeEnrichedRunMetrics,
  formatRunMeasurements,
  resolveCaseWaterfall,
} from "./runMetricsHelper.ts";

export interface DiagnosticFinding {
  id: string;
  tone: StatusTone;
  title: string;
  detail: string;
}

export type ExclusiveRunBucket = "passed" | "issue" | "cancelled" | "pending";

export function classifyRunFilterBucket(run: {
  status: RunSummary["status"];
  caseFailed: number;
  gatePassed?: boolean;
  scorecard: { grade: RunSummary["scorecard"]["grade"] };
  evaluation?: RunSummary["evaluation"];
}): ExclusiveRunBucket {
  if (run.status === "cancelled" || run.status === "aborted_on_restart") {
    return "cancelled";
  }
  if (run.status === "running" || run.status === "pending") {
    return "pending";
  }
  if (
    run.gatePassed === false ||
    run.status === "failed" ||
    run.status === "budget_exceeded" ||
    run.scorecard.grade === "F" ||
    run.caseFailed > 0 ||
    run.evaluation?.verdict === "fail"
  ) {
    return "issue";
  }
  if (!run.evaluation && run.scorecard.grade === "N/A") {
    return "pending";
  }
  return "passed";
}

export function buildRunRecommendation(
  detail: RunDetail,
  locale: Locale,
): { label: string; tone: StatusTone } {
  if (isRunActive(detail.status)) {
    return {
      label: locale === "zh" ? "体检执行中" : "Audit Running",
      tone: "warn",
    };
  }
  if (detail.status === "cancelled" || detail.status === "aborted_on_restart") {
    return {
      label: locale === "zh" ? "已中途取消" : "Cancelled",
      tone: "neutral",
    };
  }
  if (detail.status === "budget_exceeded") {
    return {
      label: locale === "zh" ? "预算熔断 · 部分完成" : "Stopped at Budget Cap",
      tone: "warn",
    };
  }
  if (detail.status === "failed") {
    return {
      label: locale === "zh" ? "异常中止 · 未完成" : "Terminated Early",
      tone: "err",
    };
  }
  if (!detail.gatePassed && detail.evaluation?.verdict !== "fail") {
    return {
      label: locale === "zh" ? "门禁未通过" : "Quality gate failed",
      tone: "err",
    };
  }
  if (detail.evaluation) {
    return {
      label: detail.evaluation.verdictLabel,
      tone:
        detail.evaluation.verdict === "pass"
          ? "ok"
          : detail.evaluation.verdict === "warn"
            ? "warn"
            : "err",
    };
  }
  if (detail.scorecard.grade === "N/A") {
    return {
      label: locale === "zh" ? "暂无有效评分" : "Unscored",
      tone: "neutral",
    };
  }
  if (
    detail.scorecard.overall >= 85 &&
    detail.casePassed > 0 &&
    detail.casePassed === detail.caseTotal
  ) {
    return {
      label: locale === "zh" ? "本次检查通过" : "Selected checks passed",
      tone: "ok",
    };
  }
  if (detail.scorecard.overall >= 65) {
    return {
      label: locale === "zh" ? "请复核用例结果" : "Review case results",
      tone: "warn",
    };
  }
  return {
    label: locale === "zh" ? "本次检查存在风险" : "Issues detected",
    tone: "err",
  };
}

export function buildRunDiagnosticHighlights(
  detail: RunDetail,
  wires: WireExchange[],
  locale: Locale,
): DiagnosticFinding[] {
  const findings: DiagnosticFinding[] = [];

  if (isRunActive(detail.status)) {
    const doneCount = Math.max(
      detail.cases.length,
      detail.casePassed +
        detail.caseFailed +
        detail.caseWarned +
        detail.caseFlaky,
    );
    return [
      {
        id: "running-in-progress",
        tone: "neutral",
        title:
          locale === "zh"
            ? `体检正在进行中（已完成 ${doneCount}/${detail.caseTotal} 项）`
            : `Audit in progress (${doneCount}/${detail.caseTotal} cases finished)`,
        detail:
          locale === "zh"
            ? "可在实时执行面板查看当前进度。完成后将自动生成诊断结论。"
            : "Track progress in the live panel. A final assessment follows completion.",
      },
    ];
  }

  const metrics = computeEnrichedRunMetrics(detail, wires);
  // 0. Early termination / explicit run-level error (timeout, budget cap, cancellation, fatal error)
  const unexecutedCount = Math.max(0, detail.caseTotal - detail.cases.length);
  if (
    detail.errorMessage ||
    detail.status === "budget_exceeded" ||
    (detail.status !== "completed" && unexecutedCount > 0)
  ) {
    const tone: StatusTone =
      detail.status === "cancelled" || detail.status === "aborted_on_restart"
        ? "neutral"
        : detail.status === "budget_exceeded"
          ? "warn"
          : "err";
    const title =
      detail.status === "budget_exceeded"
        ? locale === "zh"
          ? "达到预算上限后提前停止"
          : "Stopped early at budget cap"
        : detail.status === "cancelled" ||
            detail.status === "aborted_on_restart"
          ? locale === "zh"
            ? "本次体检已中途取消"
            : "Audit cancelled before completion"
          : unexecutedCount > 0
            ? locale === "zh"
              ? `任务提前中止（仅执行 ${detail.cases.length}/${detail.caseTotal} 项，${unexecutedCount} 项未执行）`
              : `Run stopped early (${detail.cases.length}/${detail.caseTotal} executed, ${unexecutedCount} not run)`
            : locale === "zh"
              ? "任务执行异常中止"
              : "Run terminated with an error";
    const detailParts: string[] = [];
    if (detail.errorMessage) {
      detailParts.push(detail.errorMessage);
    }
    if (
      unexecutedCount > 0 &&
      (detail.status === "budget_exceeded" ||
        detail.status === "cancelled" ||
        detail.status === "aborted_on_restart")
    ) {
      detailParts.push(
        locale === "zh"
          ? `已完成 ${detail.cases.length}/${detail.caseTotal} 项用例（剩余 ${unexecutedCount} 项未执行）。`
          : `Completed ${detail.cases.length}/${detail.caseTotal} cases (${unexecutedCount} not executed).`,
      );
    }
    findings.push({
      id: "run-terminated",
      tone,
      title,
      detail:
        detailParts.join(" · ") ||
        (locale === "zh"
          ? "可在下方「用例诊断」或「轨迹时间线」查看中断位置。"
          : "Inspect Cases Diagnostics or Timeline below to see where execution stopped."),
    });
  }

  // 1. Fake streaming detection (highest-impact relay cheating signal)
  let fakeStreamCases = 0;
  for (const c of detail.cases) {
    const wf = resolveCaseWaterfall(c, wires);
    if (classifyCaseStreamMode(c, wf, wires) === "fake") {
      fakeStreamCases += 1;
    }
  }
  if (fakeStreamCases > 0) {
    findings.push({
      id: "fake-stream",
      tone: "err",
      title:
        locale === "zh"
          ? `检出 ${fakeStreamCases} 项假流式输出`
          : `Fake streaming detected in ${fakeStreamCases} case(s)`,
      detail:
        locale === "zh"
          ? "网关疑似攒齐完整回复后一次性吐出（或开启了代理缓冲），严重影响交互打字机体验。"
          : "Gateway buffered replies before flushing in a burst (check proxy_buffering).",
    });
  }

  // 2. Authenticity issue
  const authDim = detail.scorecard.modelAuthenticity;
  if (authDim.testedCount > 0 && authDim.score < 80) {
    findings.push({
      id: "auth-warn",
      tone: authDim.score < 50 ? "err" : "warn",
      title:
        locale === "zh"
          ? `模型真伪核验异常（${authDim.score}/100）`
          : `Authenticity anomaly (${authDim.score}/100)`,
      detail:
        locale === "zh"
          ? "检测到疑似换模、量化降级或加密思考签名篡改，建议展开下方「真伪取证」核查证据。"
          : "Possible model swap, downgrade, or tampered thinking signature; inspect forensic evidence below.",
    });
  }

  // 2b. Fabricated / anomalous prompt cache detection
  if (metrics.fakeCacheSuspected) {
    findings.push({
      id: "fake-cache",
      tone: "err",
      title:
        locale === "zh"
          ? "检出疑似伪造或异常 KV 缓存上报"
          : "Suspected fabricated or anomalous KV cache reporting",
      detail:
        locale === "zh"
          ? "冷启动首轮即上报高比例缓存命中，或命中后无对应首字加速，计费缓存字段不可信。"
          : "High cached_tokens reported on a fresh cold prefix or without corresponding TTFT speedup; cache telemetry is untrusted.",
    });
  }

  // 3. Failures & timeouts
  if (detail.caseFailed > 0) {
    const timeoutCases = detail.cases.filter(
      (c) =>
        (c.status === "failed" || c.status === "error") &&
        (c.error?.message?.toLowerCase().includes("timed out") ||
          c.assertions.some((a) =>
            a.message.toLowerCase().includes("timed out"),
          )),
    ).length;
    findings.push({
      id: "failures",
      tone: "err",
      title:
        locale === "zh"
          ? `${detail.caseFailed}/${detail.caseTotal} 项检测未通过${timeoutCases > 0 ? `（含 ${timeoutCases} 项超时）` : ""}`
          : `${detail.caseFailed}/${detail.caseTotal} cases failed${timeoutCases > 0 ? ` (${timeoutCases} timed out)` : ""}`,
      detail:
        locale === "zh"
          ? "可在下方「用例诊断」一键复制脱敏 curl 复现命令，直接发给供应商排查。"
          : "Open Cases Diagnostics below to copy redacted curl commands for reproduction.",
    });
  }

  // 4. Slow TTFT or severe streaming stalls
  const ttftP50 = metrics.ttftDistribution?.p50Ms;
  const itlSummaryZh =
    metrics.itlP95Ms !== undefined
      ? `ITL P95 ${formatDurationCompact(metrics.itlP95Ms)}${metrics.maxItlMs !== undefined && metrics.maxItlMs > metrics.itlP95Ms * 1.2 ? `，最大间隔 ${formatDurationCompact(metrics.maxItlMs)}` : ""}`
      : metrics.maxItlMs !== undefined
        ? `最大间隔 ${formatDurationCompact(metrics.maxItlMs)}`
        : "";
  const itlSummaryEn =
    metrics.itlP95Ms !== undefined
      ? `ITL P95 ${formatDurationCompact(metrics.itlP95Ms)}${metrics.maxItlMs !== undefined && metrics.maxItlMs > metrics.itlP95Ms * 1.2 ? `, max gap ${formatDurationCompact(metrics.maxItlMs)}` : ""}`
      : metrics.maxItlMs !== undefined
        ? `max gap ${formatDurationCompact(metrics.maxItlMs)}`
        : "";
  if (ttftP50 !== undefined && ttftP50 > 5000) {
    findings.push({
      id: "slow-ttft",
      tone: "warn",
      title:
        locale === "zh"
          ? `首字响应偏慢（P50 ${formatDurationCompact(ttftP50)}）`
          : `Slow first-token latency (P50 ${formatDurationCompact(ttftP50)})`,
      detail:
        metrics.totalStallCount > 0
          ? locale === "zh"
            ? `同时观测到 ${metrics.totalStallCount} 次流式卡顿${itlSummaryZh ? `（${itlSummaryZh}）` : ""}。`
            : `Also observed ${metrics.totalStallCount} stream stall(s)${itlSummaryEn ? ` (${itlSummaryEn})` : ""}.`
          : locale === "zh"
            ? "等待首个字符时间较长，对话类场景体感延迟明显。"
            : "Long initial wait before first visible token impacts interactive UX.",
    });
  } else if (metrics.totalStallCount >= 3) {
    findings.push({
      id: "stream-stalls",
      tone: "warn",
      title:
        locale === "zh"
          ? `流式输出卡顿 ${metrics.totalStallCount} 次`
          : `${metrics.totalStallCount} streaming stalls detected`,
      detail:
        locale === "zh"
          ? `出字间隔抖动 ${itlSummaryZh || formatDurationCompact(0)}，建议对比其他渠道。`
          : `Inter-token latency ${itlSummaryEn || formatDurationCompact(0)}.`,
    });
  }

  // 5. Positive signals (KV Cache / Clean Pass)
  if (
    !metrics.fakeCacheSuspected &&
    metrics.cacheHitRatePct !== undefined &&
    metrics.cacheHitRatePct >= 5 &&
    findings.length < 3
  ) {
    findings.push({
      id: "kv-hit",
      tone: "ok",
      title:
        locale === "zh"
          ? `KV 缓存生效（命中率 ${metrics.cacheHitRatePct.toFixed(1)}%）`
          : `KV cache active (${metrics.cacheHitRatePct.toFixed(1)}% hit rate)`,
      detail:
        locale === "zh"
          ? `已读取 ${metrics.totalCacheReadTokens.toLocaleString()} 个缓存 token，可降低长对话成本。`
          : `Reused ${metrics.totalCacheReadTokens.toLocaleString()} cached tokens.`,
    });
  }

  if (
    detail.status === "completed" &&
    detail.gatePassed &&
    detail.evaluation?.verdict !== "fail" &&
    !metrics.fakeCacheSuspected &&
    !detail.errorMessage &&
    detail.caseFailed === 0 &&
    detail.casePassed > 0 &&
    detail.casePassed === detail.caseTotal &&
    fakeStreamCases === 0
  ) {
    const { primary } = formatRunMeasurements(metrics, locale);
    const speed =
      metrics.avgDecodeTps !== undefined || metrics.avgE2eTps !== undefined
        ? `${primary.label} ${primary.value}`
        : undefined;
    findings.unshift({
      id: "all-passed",
      tone: "ok",
      title:
        locale === "zh"
          ? `${detail.casePassed}/${detail.caseTotal} 项检查通过`
          : `All ${detail.casePassed}/${detail.caseTotal} selected checks passed`,
      detail:
        ttftP50 !== undefined
          ? locale === "zh"
            ? `首字延迟 P50 ${formatDurationCompact(ttftP50)}${speed ? "，" + speed : ""}。`
            : `TTFT P50 ${formatDurationCompact(ttftP50)}${speed ? ", " + speed : ""}.`
          : locale === "zh"
            ? "本次结论仅覆盖已执行的检查，未测维度不计入评分。"
            : "This result covers only the checks performed. Untested dimensions are excluded.",
    });
  }

  if (
    findings.length === 0 &&
    (detail.status === "failed" ||
      detail.status === "budget_exceeded" ||
      detail.status === "cancelled" ||
      detail.status === "aborted_on_restart" ||
      (detail.caseTotal > 0 && detail.casePassed === 0))
  ) {
    const firstIssueCase = detail.cases.find((c) => c.status !== "passed");
    const reasonText =
      firstIssueCase?.error?.message ||
      firstIssueCase?.assertions.find((a) => !a.passed)?.message ||
      firstIssueCase?.assertions[0]?.message;
    findings.push({
      id: "run-incomplete",
      tone:
        detail.status === "cancelled" || detail.status === "aborted_on_restart"
          ? "neutral"
          : "err",
      title:
        detail.status === "budget_exceeded"
          ? locale === "zh"
            ? "达到预算上限后自动停止"
            : "Stopped at budget cap"
          : detail.status === "cancelled" ||
              detail.status === "aborted_on_restart"
            ? locale === "zh"
              ? "本次体检已中途取消"
              : "Audit was cancelled before completion"
            : locale === "zh"
              ? `本次体检未产生有效通过用例（0/${detail.caseTotal}）`
              : `No cases passed (0/${detail.caseTotal})`,
      detail:
        reasonText ||
        (locale === "zh"
          ? "请在下方「用例诊断」或「报文抓包」查看具体中断与超时原因。"
          : "Inspect Cases Diagnostics or Wire Inspector below for the exact error."),
    });
  }

  return findings.slice(0, 3);
}

export function formatFriendlyCaseTitle(
  caseId: string,
  suiteId: string,
  protocol: string,
  locale: Locale,
): string {
  const protoLabel = formatProtocolCompact(protocol, locale);
  const suiteLabel = formatSuite(suiteId, locale);
  const parts = caseId.split(".");
  const tail = parts.slice(-2).join(" · ");

  const lower = caseId.toLowerCase();
  if (lower.includes("cursor-chain")) {
    return locale === "zh"
      ? `${protoLabel} · 多步游标工具链`
      : `${protoLabel} · Cursor Tool Chain`;
  }
  if (lower.includes("basic")) {
    return locale === "zh"
      ? `${protoLabel} · 基础非流式连通`
      : `${protoLabel} · Basic Non-Stream`;
  }
  if (lower.includes("streaming") || lower.endsWith(".stream")) {
    return locale === "zh"
      ? `${protoLabel} · ${suiteLabel}（流式）`
      : `${protoLabel} · ${suiteLabel} (Stream)`;
  }
  if (lower.endsWith(".json")) {
    return locale === "zh"
      ? `${protoLabel} · ${suiteLabel}（非流式 JSON）`
      : `${protoLabel} · ${suiteLabel} (JSON)`;
  }
  if (lower.includes("parallel_tools")) {
    return locale === "zh"
      ? `${protoLabel} · 并行工具调用`
      : `${protoLabel} · Parallel Tool Calls`;
  }
  if (lower.includes("structured_output")) {
    return locale === "zh"
      ? `${protoLabel} · 严格结构化输出`
      : `${protoLabel} · Structured Output`;
  }
  if (lower.includes("cache")) {
    return locale === "zh"
      ? `${protoLabel} · KV 缓存验真`
      : `${protoLabel} · Prompt Cache Check`;
  }
  return `${protoLabel} · ${suiteLabel}${tail ? ` (${tail})` : ""}`;
}

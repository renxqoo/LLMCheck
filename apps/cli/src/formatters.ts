import { RunEventSchema, type RunEvent } from "@llmcheck/spec";

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function asBoolean(value: unknown, fallback = false): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function safeJsonFallback(data: unknown): string {
  if (data === undefined) return "undefined";
  try {
    return JSON.stringify(data, null, 2) ?? String(data);
  } catch {
    return String(data);
  }
}

function pad(str: string, len: number): string {
  return str.length > len
    ? `${str.slice(0, Math.max(0, len - 1))}…`
    : str.padEnd(len);
}

function formatScoreDim(dim: unknown): string {
  if (!isRecord(dim)) return "   —    (0/0)";
  const tested = asNumber(dim.testedCount) ?? 0;
  const passed = asNumber(dim.passedCount) ?? 0;
  const score = asNumber(dim.score) ?? 0;
  const scoreLabel =
    tested > 0 ? `${String(score).padStart(3)}/100` : "   —   ";
  return `${scoreLabel} (${passed}/${tested})`;
}

function statusIcon(status: string): string {
  if (status === "passed") return "✓";
  if (status === "flaky") return "~";
  if (status === "warning") return "⚠";
  if (status === "skipped") return "○";
  return "✗";
}

export function renderLiveEventLine(ev: RunEvent): string | null {
  switch (ev.type) {
    case "run.started":
      return `▶ Starting LLMCheck run ${ev.runId} against ${ev.targetName} (${ev.totalCases} cases)`;
    case "case.started":
      return `  • [${ev.suiteId}] ${ev.caseId} (${ev.protocol}/${ev.driver}) …`;
    case "step.completed":
      return `    ↳ step ${ev.stepIndex + 1}/${ev.totalSteps} (${ev.durationMs}ms): ${ev.summary}`;
    case "case.finished": {
      const icon = statusIcon(ev.result.status);
      const ttft =
        ev.result.ttftMs !== undefined
          ? ` ttft=${Math.round(ev.result.ttftMs)}ms`
          : "";
      return `  ${icon} ${ev.result.caseId} [${ev.result.status.toUpperCase()}] ${Math.round(ev.result.durationMs)}ms${ttft}`;
    }
    case "budget.updated":
      return `  $ Budget: $${ev.estimatedCostUsd.toFixed(4)} / $${ev.budgetLimitUsd.toFixed(2)} (${ev.totalTokens} tokens)`;
    case "run.completed":
      return `■ Run ${ev.runId} finished: ${ev.summary.status.toUpperCase()} | Grade ${ev.summary.scorecard.grade} (${ev.summary.scorecard.overall}/100)`;
    default:
      return null;
  }
}

export function formatDoctorHuman(data: unknown): string {
  if (!isRecord(data) || !Array.isArray(data.drivers)) {
    return safeJsonFallback(data);
  }
  const lines = [
    "LLMCheck System Doctor",
    "========================",
    `Bun Runtime         : ${asString(data.bunVersion, "-")}`,
    `SQLite State DB     : ${asString(data.dbPath, "-")}`,
    `Saved Targets       : ${asNumber(data.targetCount) ?? 0}`,
    `Fingerprint Profiles: ${asNumber(data.fingerprintProfileCount) ?? 0}`,
    "",
    "Drivers:",
    ...data.drivers.filter(isRecord).map((drv) => {
      const available = asBoolean(drv.available);
      const detail = available
        ? asString(drv.version, "ready")
        : asString(drv.installHint) || asString(drv.reason) || "unavailable";
      return `  ${available ? "✓" : "○"} ${pad(asString(drv.id, "unknown"), 18)} ${pad(asString(drv.kind, "unknown"), 10)} ${detail}`;
    }),
  ];
  return lines.join("\n");
}

export function formatRunHuman(data: unknown): string {
  if (!isRecord(data) || !isRecord(data.summary)) {
    return safeJsonFallback(data);
  }
  const s = data.summary;
  const sc = isRecord(s.scorecard) ? s.scorecard : null;
  if (!sc) return safeJsonFallback(data);

  const estimatedCost = asNumber(s.estimatedCostUsd) ?? 0;
  const budgetLimit = asNumber(s.budgetLimitUsd) ?? 0;
  const gatePassed = asBoolean(s.gatePassed);

  const errorMsg =
    typeof s.errorMessage === "string" && s.errorMessage.trim()
      ? s.errorMessage.replace(/[\r\n]+/g, " ")
      : undefined;

  const lines = [
    `LLMCheck Audit — ${asString(s.targetName, "unknown")} (${asString(s.id, "unknown")})`,
    "================================================================",
    `Status : ${asString(s.status, "unknown").toUpperCase()}   Grade: ${asString(sc.grade, "N/A")} (${asNumber(sc.overall) ?? 0}/100)   Gate: ${gatePassed ? "PASS" : "FAIL"}`,
    ...(errorMsg ? [`Error  : ${errorMsg}`] : []),
    `Rubric : ${asString(s.rubricId, "relay-production")}@${asString(s.rubricVersion, "1.0.0")}   Trace: ${asString(s.traceMode, "compact")}`,
    `Cost   : $${estimatedCost.toFixed(4)} / $${budgetLimit.toFixed(2)}   Tokens: ${asNumber(s.totalInputTokens) ?? 0} in / ${asNumber(s.totalOutputTokens) ?? 0} out`,
    `Cases  : ${asNumber(s.casePassed) ?? 0} passed, ${asNumber(s.caseFlaky) ?? 0} flaky, ${asNumber(s.caseWarned) ?? 0} warned, ${asNumber(s.caseFailed) ?? 0} failed (total ${asNumber(s.caseTotal) ?? 0})`,
    "",
    "Scorecard:",
    `  Stability          : ${formatScoreDim(sc.stability)}`,
    `  Protocol Compliance: ${formatScoreDim(sc.protocolCompliance)}`,
    `  Billing Integrity  : ${formatScoreDim(sc.billingIntegrity)}`,
    `  Model Authenticity : ${formatScoreDim(sc.modelAuthenticity)}`,
    ...(isRecord(sc.modelQuality)
      ? [`  Model Quality      : ${formatScoreDim(sc.modelQuality)}`]
      : []),
    ...(isRecord(sc.safetyAlignment)
      ? [`  Safety & Alignment : ${formatScoreDim(sc.safetyAlignment)}`]
      : []),
  ];

  if (
    isRecord(s.ttftDistribution) &&
    (asNumber(s.ttftDistribution.count) ?? 0) > 0
  ) {
    const d = s.ttftDistribution;
    lines.push(
      "",
      `Latency (TTFT n=${asNumber(d.count) ?? 0}): P50=${asNumber(d.p50Ms) ?? "-"}ms | P95=${asNumber(d.p95Ms) ?? "-"}ms | P99=${asNumber(d.p99Ms) ?? "-"}ms | stddev=${asNumber(d.stddevMs) ?? "-"}ms`,
    );
  }
  if (isRecord(s.economics)) {
    const e = s.economics;
    const extras: string[] = [];
    const judgeUsd = asNumber(e.judgeCostUsd);
    const targetUsd = asNumber(e.targetCostUsd);
    const mult = asNumber(e.pricingMultiplier);
    const localUsd = asNumber(e.localEstimatedCostUsd);
    const fallbackModels = asStringArray(e.fallbackPricingModels);
    if (judgeUsd && targetUsd !== undefined) {
      extras.push(
        `Target=$${targetUsd.toFixed(4)} + Judge=$${judgeUsd.toFixed(4)}`,
      );
    }
    if (mult !== undefined) extras.push(`${mult}x`);
    if (localUsd && localUsd > 0) {
      extras.push(`LocalFallback=$${localUsd.toFixed(4)}`);
    }
    if (fallbackModels.length > 0) {
      extras.push(`FallbackModels=${fallbackModels.join(",")}`);
    }
    const avgDecode = asNumber(e.avgDecodeTps);
    const avgE2e = asNumber(e.avgE2eTps);
    const tpsLabel =
      avgDecode !== undefined
        ? `Decode TPS=${avgDecode}`
        : avgE2e !== undefined
          ? `E2E TPS=${avgE2e}`
          : "Decode TPS=-";
    const cacheHit = asNumber(e.cacheHitRatePct);
    const cacheLabel =
      cacheHit !== undefined
        ? `Cache Hit=${cacheHit}% (Savings=${asNumber(e.cacheSavingsPct) ?? 0}%)`
        : `Cache Savings=${asNumber(e.cacheSavingsPct) ?? 0}%`;
    lines.push(
      `Economics: $${asNumber(e.effectiveUsdPer1MOutput) ?? "-"}/1M out tok | ${tpsLabel} | ${cacheLabel}${extras.length ? ` | ${extras.join(" · ")}` : ""}`,
    );
  }

  const detail = isRecord(data.detail) ? data.detail : null;
  if (
    detail &&
    Array.isArray(detail.fingerprintReports) &&
    detail.fingerprintReports.length > 0
  ) {
    lines.push("", "Model Authenticity Verdicts:");
    for (const fp of detail.fingerprintReports.filter(isRecord)) {
      const flags = asStringArray(fp.flags);
      lines.push(
        `  • ${asString(fp.claimedModel, "unknown")} [${asString(fp.protocol, "unknown")}]: ${asString(fp.verdict, "inconclusive").toUpperCase()} (${asNumber(fp.authenticityScore) ?? 0}/100, conf=${asNumber(fp.confidence) ?? 0})${flags.length ? ` flags=${flags.join(",")}` : ""}`,
      );
    }
  }

  if (detail && Array.isArray(detail.cases) && detail.cases.length > 0) {
    lines.push("", "Case Summary:");
    for (const c of detail.cases.filter(isRecord)) {
      const status = asString(c.status, "error");
      const waterfall = isRecord(c.waterfall) ? c.waterfall : null;
      const decodeTps = waterfall ? asNumber(waterfall.decodeTps) : undefined;
      const tpsStr = decodeTps !== undefined ? ` ${decodeTps}tok/s` : "";
      lines.push(
        `  ${statusIcon(status)} ${pad(asString(c.caseId, "unknown"), 44)} ${pad(status.toUpperCase(), 8)} ${String(Math.round(asNumber(c.durationMs) ?? 0)).padStart(5)}ms${tpsStr}`,
      );
      const diagnostics = Array.isArray(c.diagnostics)
        ? c.diagnostics.filter(isRecord).slice(0, 2)
        : [];
      for (const diag of diagnostics) {
        lines.push(
          `      ↳ [${asString(diag.stage, "unknown")}/${asString(diag.category, "unknown")}] (${asString(diag.owner, "unknown")}) ${asString(diag.why)}`,
        );
        lines.push(`        Fix: ${asString(diag.remediation)}`);
      }
    }
  }

  const gateFailures = asStringArray(s.gateFailures);
  if (isRecord(s.evaluation)) {
    const ev = s.evaluation;
    lines.push(
      "",
      `Custom TestSet Verdict: ${asString(ev.verdictLabel, asString(ev.verdict, "unknown"))} (${asNumber(ev.customScore) ?? 0}/100)`,
      `  Summary: ${asString(ev.summary)}`,
    );
    if (Array.isArray(ev.ruleResults)) {
      for (const rr of ev.ruleResults.filter(isRecord)) {
        const st = asString(rr.status, "fail").toUpperCase();
        const mark =
          st === "PASS"
            ? "✓"
            : st === "WARN"
              ? "⚠"
              : st === "SKIPPED"
                ? "○"
                : "✗";
        lines.push(
          `  ${mark} [${st}] ${asString(rr.label, asString(rr.field))}: ${asString(rr.message)}`,
        );
      }
    }
  }
  if (!gatePassed && gateFailures.length > 0) {
    lines.push(
      "",
      "Quality Gate Failures:",
      ...gateFailures.map((f) => `  ✗ ${f}`),
    );
  }

  return lines.join("\n");
}

export function formatFingerprintHuman(data: unknown): string {
  if (!isRecord(data) || !("report" in data)) {
    return safeJsonFallback(data);
  }
  const runId = asString(data.runId, "unknown");
  if (data.report === null || data.report === undefined) {
    return `Run ${runId}: No fingerprint report generated.`;
  }
  if (!isRecord(data.report)) {
    return safeJsonFallback(data);
  }
  const fp = data.report;
  const flags = asStringArray(fp.flags);
  const topCandidates = Array.isArray(fp.topCandidates)
    ? fp.topCandidates.filter(isRecord)
    : [];
  const layers = Array.isArray(fp.layers) ? fp.layers.filter(isRecord) : [];

  const lines = [
    `Fingerprint Forensics — ${asString(fp.claimedModel, "unknown")} (${asString(fp.protocol, "unknown")})`,
    "================================================================",
    `Verdict : ${asString(fp.verdict, "inconclusive").toUpperCase()}   Score: ${asNumber(fp.authenticityScore) ?? 0}/100   Confidence: ${asNumber(fp.confidence) ?? 0}`,
    `Flags   : ${flags.length > 0 ? flags.join(", ") : "none"}`,
    "",
    "Top Model Matches:",
    ...topCandidates.map((c, i) => {
      const prob = asNumber(c.posteriorProbability) ?? asNumber(c.similarity);
      const engines = isRecord(c.engineScores) ? c.engineScores : undefined;
      const seqScore = engines ? asNumber(engines.sequence) : undefined;
      return `  ${i + 1}. ${pad(asString(c.modelId, "unknown"), 26)} (${pad(asString(c.family, "unknown"), 16)}) match=${prob !== undefined ? `${(prob * 100).toFixed(1)}%` : "n/a"}${seqScore !== undefined ? ` seq=${(seqScore * 100).toFixed(0)}%` : ""} JSD=${asNumber(c.jsdDistance) ?? 0}`;
    }),
    "",
    "Multi-Layer Evidence Chain:",
    ...layers.map(
      (l) =>
        `  [${asString(l.status, "skipped").toUpperCase().padEnd(7)}] ${pad(asString(l.layer, "unknown"), 24)} ${asString(l.summary)}`,
    ),
  ];
  return lines.join("\n");
}

export function formatPlanHuman(data: unknown): string {
  if (
    !isRecord(data) ||
    !Array.isArray(data.suites) ||
    !Array.isArray(data.cases)
  ) {
    return safeJsonFallback(data);
  }
  const estimatedUsd = asNumber(data.estimatedTotalUsd) ?? 0;
  const estimatedJudgeUsd = asNumber(data.estimatedJudgeUsd);
  const pricingMultiplier = asNumber(data.pricingMultiplier);
  const fallbackModels = asStringArray(data.fallbackPricingModels);
  const budgetLimitUsd = asNumber(data.budgetLimitUsd) ?? 0;
  const costExtras: string[] = [];
  if (estimatedJudgeUsd && estimatedJudgeUsd > 0) {
    costExtras.push(`judge ~$${estimatedJudgeUsd.toFixed(4)}`);
  }
  if (pricingMultiplier !== undefined) {
    costExtras.push(`${pricingMultiplier}x`);
  }
  const lines = [
    `Dry-Run Audit Plan — ${asString(data.targetLabel, "unknown")} (preset: ${asString(data.preset, "standard")})`,
    `Suites: ${asStringArray(data.suites).join(", ")}`,
    `Cases : ${asNumber(data.caseCount) ?? 0} | Est. Tokens: ${asNumber(data.estimatedTotalTokens) ?? 0} | Est. Cost: $${estimatedUsd.toFixed(4)}${costExtras.length ? ` (${costExtras.join(", ")})` : ""} (Limit $${budgetLimitUsd.toFixed(2)})`,
    ...(fallbackModels.length > 0
      ? [`Fallback Pricing Models: ${fallbackModels.join(", ")}`]
      : []),
    "",
    ...data.cases
      .filter(isRecord)
      .map(
        (c) =>
          `  • ${pad(asString(c.caseId, "unknown"), 44)} ${pad(asString(c.protocol, "unknown"), 18)} ${pad(asString(c.driver, "unknown"), 14)} ~$${(asNumber(c.estimatedUsd) ?? 0).toFixed(4)}${c.pricingBasis === "fixed" ? " [fixed]" : ""}`,
      ),
  ];
  return lines.join("\n");
}

export function formatDiffHuman(data: unknown): string {
  if (
    !isRecord(data) ||
    typeof data.runIdA !== "string" ||
    typeof data.runIdB !== "string"
  ) {
    return safeJsonFallback(data);
  }
  const fmt = (n: number) => (n >= 0 ? `+${n}` : `${n}`);
  const regressions = Array.isArray(data.regressions)
    ? data.regressions.filter(isRecord)
    : [];
  const improvements = Array.isArray(data.improvements)
    ? data.improvements
    : [];

  const lines = [
    `Run Diff: ${data.runIdA} (${asString(data.targetA, "unknown")}) -> ${data.runIdB} (${asString(data.targetB, "unknown")})`,
    "================================================================",
    `Overall: ${fmt(asNumber(data.overallDelta) ?? 0)} | Stability: ${fmt(asNumber(data.stabilityDelta) ?? 0)} | Protocol: ${fmt(asNumber(data.protocolDelta) ?? 0)} | Billing: ${fmt(asNumber(data.billingDelta) ?? 0)} | Authenticity: ${fmt(asNumber(data.authenticityDelta) ?? 0)}`,
    `Regressions: ${regressions.length} | Improvements: ${improvements.length}`,
  ];
  if (regressions.length > 0) {
    lines.push("", "Regressions:");
    for (const r of regressions) {
      lines.push(
        `  ✗ ${asString(r.caseId, "unknown")} (${asString(r.protocol, "unknown")}): ${asString(r.statusA, "-")} -> ${asString(r.statusB, "-")}`,
      );
    }
  }
  return lines.join("\n");
}

export function formatTargetListHuman(data: unknown): string {
  if (!isRecord(data) || !Array.isArray(data.targets)) {
    return safeJsonFallback(data);
  }
  const targets = data.targets.filter(isRecord);
  if (targets.length === 0) return "No targets configured yet.";
  return [
    "Configured Targets:",
    ...targets.map(
      (t) =>
        `  • ${pad(asString(t.name, "unknown"), 18)} ${pad(asString(t.baseUrl, "-"), 36)} key=${asString(t.apiKeyPreview, "-")} protocols=[${asStringArray(t.protocols).join(",")}]`,
    ),
  ].join("\n");
}

export function formatCatalogHuman(data: unknown): string {
  if (
    !isRecord(data) ||
    !Array.isArray(data.catalog) ||
    !Array.isArray(data.rubrics)
  ) {
    return safeJsonFallback(data);
  }
  const rubrics = data.rubrics.filter(isRecord);
  const catalog = data.catalog.filter(isRecord);
  const lines = [
    "LLMCheck Public Test Specifications & Standard Rubrics",
    "================================================================",
    "Standard Rubrics:",
    ...rubrics.map((r) => {
      const th = isRecord(r.thresholds) ? r.thresholds : {};
      const maxP95 = asNumber(th.maxP95TtftMs) ?? 0;
      const minSla = Math.round((asNumber(th.minSlaAvailability) ?? 0) * 100);
      const maxDrift = Math.round(
        (asNumber(th.maxUsageInputDriftRatio) ?? 0) * 100,
      );
      const minR2 = asNumber(th.minContextLinearityR2) ?? 0;
      return `  • ${pad(asString(r.id, "unknown"), 18)} v${asString(r.version, "0.0.0")}  P95-TTFT<=${maxP95}ms  SLA>=${minSla}%  InDrift<=${maxDrift}%  R²>=${minR2}`;
    }),
    "",
    `Test Rules (${catalog.length}):`,
    ...catalog.map(
      (c) =>
        `  • ${pad(asString(c.ruleId, "unknown"), 14)} [${pad(asString(c.suiteId, "unknown"), 16)}] ${asString(c.title)}\n      Pass: ${asString(c.passCriteria)}`,
    ),
  ];
  return lines.join("\n");
}

function renderUnknownTimelineEvent(e: UnknownRecord): string {
  const seq = String(asNumber(e.seq) ?? 0).padStart(3, "0");
  const timestamp = asString(e.timestamp, "-");
  const type = asString(e.type, "unknown");
  const parsed = RunEventSchema.safeParse(e);
  const rendered = parsed.success
    ? (renderLiveEventLine(parsed.data) ?? "")
    : "";
  return `  #${seq} ${timestamp}  ${pad(type, 16)} ${rendered}`;
}

export function formatTimelineHuman(data: unknown): string {
  if (!isRecord(data) || !Array.isArray(data.events)) {
    return safeJsonFallback(data);
  }
  const runId = asString(data.runId, "unknown");
  const events = data.events.filter(isRecord);
  if (events.length === 0) {
    return `No persisted timeline events found for run ${runId}.`;
  }
  return [
    `Timeline for ${runId} (${events.length} events):`,
    ...events.map(renderUnknownTimelineEvent),
  ].join("\n");
}

export function formatCurlHuman(data: unknown): string {
  if (!isRecord(data) || !Array.isArray(data.commands)) {
    return safeJsonFallback(data);
  }
  const runId = asString(data.runId, "unknown");
  const commands = data.commands.filter(isRecord);
  if (commands.length === 0) {
    return `No curl reproduction commands available for ${runId}.`;
  }
  return commands
    .map(
      (c) =>
        `# ${asString(c.caseId, "unknown")} (${asString(c.wireId, "unknown")})\n${asString(c.curl)}`,
    )
    .join("\n\n");
}

export function formatBaselineListHuman(data: unknown): string {
  if (!isRecord(data) || !Array.isArray(data.baselines)) {
    return safeJsonFallback(data);
  }
  const baselines = data.baselines.filter(isRecord);
  if (baselines.length === 0) {
    return "No Golden Baselines pinned yet.";
  }
  return [
    "Pinned Golden Baselines:",
    ...baselines.map(
      (b) =>
        `  • ${pad(asString(b.name, "unknown"), 20)} run=${asString(b.runId, "-")} target=${asString(b.targetName, "-")} score=${asNumber(b.overallScore) ?? 0} (${asString(b.createdAt, "-")})`,
    ),
  ].join("\n");
}

export function formatTestSetListHuman(data: unknown): string {
  if (!isRecord(data) || !Array.isArray(data.testSets)) {
    return safeJsonFallback(data);
  }
  const items = data.testSets.filter(isRecord);
  if (items.length === 0) {
    return "No custom TestSets saved yet.";
  }
  return [
    "Custom TestSets & Templates:",
    ...items.map((ts) => {
      const kind = asBoolean(ts.isTemplate)
        ? "[TPL]"
        : `[v${asNumber(ts.version) ?? 1}]`;
      const probes = asNumber(ts.probeCount) ?? 0;
      const cases = asNumber(ts.caseCount) ?? 0;
      const rules = asNumber(ts.ruleCount) ?? 0;
      return `  • ${pad(asString(ts.name, "unknown"), 26)} ${pad(kind, 6)} probes=${probes} cases=${cases} rules=${rules} — ${asString(ts.title)}`;
    }),
  ].join("\n");
}

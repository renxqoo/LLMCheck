import {
  isFakeCacheAnomalies,
  type CaseResult,
  type CaseTrajectoryArtifact,
  type RunDetail,
  type RunEvent,
  type WireExchange,
} from "@llmcheck/spec";
import {
  dedupeAssertionMessage,
  formatDateTime,
  formatDurationCompact,
  formatLayer,
  formatProtocolCompact,
  formatProtocolLabel,
  formatRubricDescription,
  formatRubricName,
  formatStatus,
  formatVerdict,
  localizeRunText,
  type Locale,
} from "../../shared/i18n/index.tsx";
import {
  escapeReportHtml,
  FORMAL_REPORT_CSS,
} from "../../shared/utils/reportStyles.ts";
import {
  classifyCaseStreamMode,
  computeCaseKvSummary,
  computeEnrichedRunMetrics,
  resolveCaseWaterfall,
} from "./runMetricsHelper.ts";
import {
  buildRunDiagnosticHighlights,
  buildRunRecommendation,
} from "./runDiagnosisHelper.ts";

export type ReportTemplateId = "executive" | "clean-print" | "forensic";

export interface RunReportExtras {
  wires?: WireExchange[];
  events?: RunEvent[];
  artifacts?: CaseTrajectoryArtifact[];
  locale?: Locale;
  embedded?: boolean;
  template?: ReportTemplateId;
}

function buildInlineGaugeSvg(
  score: number,
  tested: boolean,
  tone: string,
  darkBg: boolean,
): string {
  const size = 76;
  const r = 30;
  const circ = 2 * Math.PI * r;
  const pct = tested ? Math.max(0, Math.min(100, score)) : 0;
  const offset = circ * (1 - pct / 100);
  const stroke = !tested
    ? "#94a3b8"
    : tone === "ok"
      ? "#10b981"
      : tone === "warn"
        ? "#f59e0b"
        : "#ef4444";
  const track = darkBg ? "rgba(255,255,255,0.14)" : "#e2e8f0";
  const textFill = darkBg ? "#ffffff" : "#0f172a";
  return `<svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" aria-hidden="true">
    <circle cx="38" cy="38" r="${r}" fill="none" stroke="${track}" stroke-width="7"/>
    <circle cx="38" cy="38" r="${r}" fill="none" stroke="${stroke}" stroke-width="7" stroke-linecap="round" stroke-dasharray="${circ.toFixed(1)}" stroke-dashoffset="${offset.toFixed(1)}" transform="rotate(-90 38 38)"/>
    <text x="38" y="42" text-anchor="middle" font-size="20" font-weight="800" fill="${textFill}" font-family="Inter,system-ui,sans-serif">${tested ? score : "—"}</text>
  </svg>`;
}

function buildInlineRadarSvg(
  dims: ReadonlyArray<{ name: string; score: number; tested: boolean }>,
): string {
  const vbW = 264;
  const vbH = 208;
  const cx = vbW / 2;
  const cy = vbH / 2;
  const maxR = 62;
  const pt = (idx: number, val: number) => {
    const a = -Math.PI / 2 + (idx * 2 * Math.PI) / dims.length;
    const rad = (Math.max(0, Math.min(100, val)) / 100) * maxR;
    return [cx + rad * Math.cos(a), cy + rad * Math.sin(a)] as const;
  };
  const labelPos = (idx: number) => {
    const [ox, oy] = pt(idx, 100);
    if (idx === 0) return [cx, oy - 14, "middle"] as const;
    if (idx === 3) return [cx, oy + 16, "middle"] as const;
    if (idx === 1 || idx === 2) {
      return [ox + 11, oy + (idx === 1 ? -1 : 3), "start"] as const;
    }
    return [ox - 11, oy + (idx === 5 ? -1 : 3), "end"] as const;
  };
  const rings = [25, 50, 75, 100]
    .map((lv) => {
      const pts = dims
        .map((_, i) =>
          pt(i, lv)
            .map((v) => v.toFixed(1))
            .join(","),
        )
        .join(" ");
      return `<polygon points="${pts}" fill="${lv === 100 ? "#ffffff" : "none"}" stroke="#cbd5e1" stroke-width="${lv === 100 ? "1.1" : "0.7"}"/>`;
    })
    .join("");
  const spokes = dims
    .map((d, i) => {
      const [x, y] = pt(i, 100);
      return `<line x1="${cx}" y1="${cy}" x2="${x.toFixed(1)}" y2="${y.toFixed(1)}" stroke="#cbd5e1" stroke-width="0.7" ${d.tested ? "" : 'stroke-dasharray="3 3"'}/>`;
    })
    .join("");
  const testedCount = dims.filter((d) => d.tested).length;
  const dataPts = dims
    .map((d, i) => pt(i, d.tested ? Math.max(8, d.score) : 0))
    .map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`)
    .join(" ");
  const poly =
    testedCount > 0
      ? `<polygon points="${dataPts}" fill="rgba(15,23,42,0.08)" stroke="#0f172a" stroke-width="1.8" stroke-linejoin="round"/>`
      : "";
  const dotsAndLabels = dims
    .map((d, i) => {
      const [dx, dy] = pt(i, d.tested ? Math.max(8, d.score) : 0);
      const [lx, ly, anchor] = labelPos(i);
      const fill = !d.tested
        ? "#94a3b8"
        : d.score >= 85
          ? "#10b981"
          : d.score >= 65
            ? "#f59e0b"
            : "#ef4444";
      return `${d.tested ? `<circle cx="${dx.toFixed(1)}" cy="${dy.toFixed(1)}" r="3.6" fill="${fill}" stroke="#fff" stroke-width="1.2"/>` : ""}<text x="${lx.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="${anchor}" dominant-baseline="middle" font-size="11" font-weight="${d.tested ? "600" : "400"}" fill="${d.tested ? "#0f172a" : "#94a3b8"}">${escapeReportHtml(d.name)}</text>`;
    })
    .join("");
  return `<svg width="240" height="190" viewBox="0 0 ${vbW} ${vbH}" style="display:block;margin:0 auto">${rings}${spokes}${poly}${dotsAndLabels}</svg>`;
}

interface CompatibilityTable {
  title: string;
  note: string;
  headers: string[];
  rows: string[][];
}

function summarizeCompatibilityCell(
  items: CaseResult[],
  locale: Locale,
): string {
  if (items.length === 0) return "—";
  const passed = items.filter(
    (c) => c.status === "passed" || c.status === "flaky",
  ).length;
  const warned = items.filter((c) => c.status === "warning").length;
  const failed = items.filter(
    (c) => c.status === "failed" || c.status === "error",
  ).length;
  const parts: string[] = [];
  if (warned > 0) {
    parts.push(
      locale === "zh"
        ? `${warned} 项警告`
        : `${warned} warning${warned === 1 ? "" : "s"}`,
    );
  }
  if (failed > 0) {
    parts.push(locale === "zh" ? `${failed} 项失败` : `${failed} failed`);
  }
  return parts.length > 0
    ? `${passed}/${items.length} (${parts.join("，")})`
    : `${passed}/${items.length}`;
}

function buildCompatibilityTables(
  cases: CaseResult[],
  protocols: string[],
  locale: Locale,
  plannedModels: readonly string[] = [],
): CompatibilityTable[] {
  const tables: CompatibilityTable[] = [];
  const models = Array.from(
    new Set([...plannedModels, ...cases.map((c) => c.model)]),
  );
  if (protocols.length > 1 && models.length > 0) {
    tables.push({
      title:
        locale === "zh"
          ? "跨协议兼容性矩阵"
          : "Cross-Protocol Compatibility Matrix",
      note:
        locale === "zh"
          ? "同一模型在不同接口协议下的用例通过概况。"
          : "Per-model case pass summary across tested API protocols.",
      headers: [
        locale === "zh" ? "模型" : "Model",
        ...protocols.map((p) => formatProtocolLabel(p, locale)),
      ],
      rows: models.map((model) => [
        model,
        ...protocols.map((protocol) =>
          summarizeCompatibilityCell(
            cases.filter((c) => c.model === model && c.protocol === protocol),
            locale,
          ),
        ),
      ]),
    });
  }

  const drivers = Array.from(new Set(cases.map((c) => c.driver)));
  if (drivers.length > 1 && models.length > 0) {
    tables.push({
      title:
        locale === "zh"
          ? "跨 SDK 驱动兼容性矩阵"
          : "Cross-Driver SDK Compatibility Matrix",
      note:
        locale === "zh"
          ? "对比原始 HTTP 探针与各官方 SDK 驱动的实测差异。"
          : "Comparison across raw HTTP and official SDK drivers.",
      headers: [locale === "zh" ? "模型" : "Model", ...drivers],
      rows: models.map((model) => [
        model,
        ...drivers.map((driver) =>
          summarizeCompatibilityCell(
            cases.filter((c) => c.model === model && c.driver === driver),
            locale,
          ),
        ),
      ]),
    });
  }
  return tables;
}

function pillClass(status: string): string {
  if (status === "passed" || status === "pass") return "pass";
  if (status === "warning" || status === "warn") return "warn";
  if (status === "flaky") return "flaky";
  if (status === "skipped" || status === "cancelled") return "";
  return "fail";
}

function scoreTone(score: number, tested: boolean): string {
  if (!tested) return "";
  if (score >= 85) return "ok";
  if (score >= 65) return "warn";
  return "fail";
}

export function buildRunMarkdownReport(
  detail: RunDetail,
  locale: Locale,
  wires: WireExchange[] = [],
): string {
  const zh = locale === "zh";
  const s = detail.scorecard;
  const m = computeEnrichedRunMetrics(detail, wires);
  const lines: string[] = [
    zh
      ? `# LLMCheck 综合审计与取证报告 — ${detail.targetName}`
      : `# LLMCheck Forensic Audit Report — ${detail.targetName}`,
    "",
    `- **${zh ? "报告编号" : "Run ID"}**: \`${detail.id}\``,
    `- **${zh ? "生成时间" : "Timestamp"}**: ${formatDateTime(detail.createdAt, locale)}`,
    `- **${zh ? "运行状态" : "Status"}**: ${formatStatus(detail.status, locale)} (${detail.gatePassed ? (zh ? "门禁通过" : "Gate PASS") : zh ? "门禁未通过" : "Gate FAIL"})`,
    ...(detail.errorMessage
      ? [
          `- **${zh ? "中止/异常原因" : "Termination Reason"}**: ${detail.errorMessage.replace(/[\r\n]+/g, " ")}`,
        ]
      : []),
    `- **${zh ? "评分标准" : "Rubric"}**: ${formatRubricName(detail.rubricId, detail.rubricApplied?.name ?? detail.rubricId, locale)} (\`${detail.rubricId}@${detail.rubricVersion}\`)`,
    ...(detail.testSetName
      ? [
          `- **${zh ? "自定义测试集" : "Custom TestSet"}**: \`${detail.testSetName}@v${detail.testSetVersion ?? 1}\``,
        ]
      : []),
    ...(detail.evaluation
      ? (() => {
          const evRules = detail.evaluation.ruleResults.filter(
            (r) => r.status !== "skipped" && r.severity !== "info",
          );
          const scoreLabel =
            evRules.length > 0
              ? zh
                ? `规则达标分 ${detail.evaluation.customScore}/100`
                : `Rule Score ${detail.evaluation.customScore}/100`
              : `${detail.evaluation.customScore}/100`;
          return [
            `- **${zh ? "自定义判定结论" : "Custom Verdict"}**: **${detail.evaluation.verdictLabel}** (${scoreLabel} · ${detail.evaluation.summary})`,
          ];
        })()
      : []),
    `- **${zh ? "被测模型" : "Models"}**: ${detail.models.map((mod) => `\`${mod}\``).join(", ")}`,
    `- **${zh ? "接口协议" : "Protocols"}**: ${detail.protocols.map((p) => formatProtocolLabel(p, locale)).join(" / ")}`,
    `- **${zh ? "基础评分卡 / 评级" : "Scorecard / Grade"}**: **${s.grade}** (${s.grade !== "N/A" ? `${s.overall}/100` : zh ? "未评分" : "N/A"})`,
    `- **${zh ? "用例概况" : "Cases"}**: ${detail.casePassed}/${detail.caseTotal} ${zh ? "通过" : "passed"} (${zh ? "警告" : "warn"} ${detail.caseWarned}, ${zh ? "失败" : "fail"} ${detail.caseFailed}, ${zh ? "波动" : "flaky"} ${detail.caseFlaky})`,
    `- **${zh ? "估算费用" : "Est. Spend"}**: $${m.totalEstimatedCostUsd.toFixed(4)} (${zh ? "被测目标" : "target"} ${m.totalInputTokens.toLocaleString()} ${zh ? "输入" : "in"} / ${m.totalOutputTokens.toLocaleString()} ${zh ? "输出 token" : "out tokens"}${(m.judgeInputTokens ?? 0) + (m.judgeOutputTokens ?? 0) > 0 ? ` · ${zh ? "裁判" : "judge"} ${(m.judgeInputTokens ?? 0).toLocaleString()} ${zh ? "入" : "in"} / ${(m.judgeOutputTokens ?? 0).toLocaleString()} ${zh ? "出" : "out"}` : ""}${m.effectiveUsdPer1MOutput !== undefined ? ` · $${m.effectiveUsdPer1MOutput}/1M` : ""}${m.judgeCostUsd ? ` · ${zh ? "目标" : "target"} $${m.targetCostUsd.toFixed(4)} + ${zh ? "裁判" : "judge"} $${m.judgeCostUsd.toFixed(4)}` : ""}${m.pricingMultiplier ? ` · ${m.pricingMultiplier}x` : ""}${m.localEstimatedCostUsd ? ` · ${zh ? "含本地兜底" : "local est."} $${m.localEstimatedCostUsd.toFixed(4)}` : ""}${m.fallbackPricingModels?.length ? ` · ${zh ? "默认价模型" : "fallback"}: ${m.fallbackPricingModels.join(", ")}` : ""})`,
    `- **${zh ? "KV 缓存效率" : "KV Cache"}**: ${m.cacheHitRatePct !== undefined ? `${m.cacheHitRatePct.toFixed(1)}% (${zh ? "命中读" : "read"} ${m.totalCacheReadTokens.toLocaleString()}${m.totalCacheCreationTokens > 0 ? ` / ${zh ? "写入" : "write"} ${m.totalCacheCreationTokens.toLocaleString()}` : ""} · ${zh ? "估算省" : "est. save"} ${m.cacheSavingsPct ?? 0}%${m.cacheSpeedupRatio ? ` · ${zh ? "加速" : "speedup"} ${m.cacheSpeedupRatio}x` : ""})` : zh ? "未检测到缓存命中" : "No cache hits observed"}`,
    `- **${zh ? "时延与吞吐" : "Latency & Throughput"}**: TTFT P50/P95=${m.ttftDistribution ? `${m.ttftDistribution.p50Ms ?? "—"}/${m.ttftDistribution.p95Ms ?? "—"}ms` : "—"} | ${zh ? "输出速度" : "TPS"}=${m.avgDecodeTps ?? m.avgE2eTps ?? "—"} | Prefill=${m.avgPrefillTps ?? "—"} | TPOT=${m.avgTpotMs !== undefined ? `${m.avgTpotMs}ms` : "—"}`,
    "",
    zh ? "## 维度评分卡" : "## Dimension Scorecard",
    "",
    zh ? "| 维度 | 得分 | 通过/总数 |" : "| Dimension | Score | Passed/Total |",
    "| --- | --- | --- |",
  ];

  const dims = [
    [zh ? "稳定性" : "Stability", s.stability],
    [zh ? "协议与流式合规" : "Protocol Compliance", s.protocolCompliance],
    [zh ? "计费与缓存完整性" : "Billing & Cache Integrity", s.billingIntegrity],
    [zh ? "模型真伪校验" : "Model Authenticity", s.modelAuthenticity],
    [zh ? "模型能力评测" : "Model Quality", s.modelQuality],
    [zh ? "安全与对齐" : "Safety & Alignment", s.safetyAlignment],
  ] as const;

  for (const [name, dim] of dims) {
    if (!dim) continue;
    lines.push(
      `| ${name} | ${dim.testedCount > 0 ? `${dim.score}/100` : zh ? "未测试" : "Not tested"} | ${dim.passedCount}/${dim.testedCount} |`,
    );
  }

  if (detail.evaluation && detail.evaluation.ruleResults.length > 0) {
    lines.push(
      "",
      zh ? "## 自定义测试集达标规则明细" : "## Custom TestSet Evaluation Rules",
      "",
      zh
        ? "| 规则 | 指标字段 | 观测值 | 目标条件 | 状态 | 说明 |"
        : "| Rule | Metric Field | Observed | Target | Status | Details |",
      "| --- | --- | --- | --- | --- | --- |",
    );
    for (const r of detail.evaluation.ruleResults) {
      const obs =
        r.observedValue !== undefined && r.observedValue !== null
          ? String(r.observedValue)
          : "—";
      const tgt =
        r.target !== undefined
          ? `${r.op} ${typeof r.target === "string" ? r.target : JSON.stringify(r.target)}`
          : r.op;
      lines.push(
        `| ${r.label.replace(/\|/g, "\\|")} | \`${r.field}\` | \`${obs}\` | \`${tgt.replace(/\|/g, "\\|")}\` | **${r.status.toUpperCase()}** | ${r.message.replace(/\|/g, "\\|")} |`,
      );
    }
  }

  if (detail.fingerprintReports.length > 0) {
    lines.push(
      "",
      zh ? "## 模型真伪取证" : "## Model Authenticity Forensics",
      "",
    );
    for (const fp of detail.fingerprintReports) {
      lines.push(
        `### \`${fp.claimedModel}\` (${formatProtocolLabel(fp.protocol, locale)}) — **${formatVerdict(fp.verdict, locale)}** (${fp.authenticityScore}/100)`,
        "",
      );
      for (const ly of fp.layers) {
        lines.push(
          `- **${formatLayer(ly.layer, locale)}** [${formatStatus(ly.status, locale)}]: ${ly.summary}`,
        );
      }
      lines.push("");
    }
  }

  lines.push(
    "",
    zh ? "## 用例诊断明细" : "## Case Diagnostics",
    "",
    zh
      ? "| 用例 | 协议 | 状态 | 耗时 | 断言摘要 |"
      : "| Case | Protocol | Status | Duration | Summary |",
    "| --- | --- | --- | --- | --- |",
  );

  for (const c of detail.cases) {
    const msg = c.assertions
      .map(
        (a) =>
          `${a.passed ? "✓" : "✕"} ${localizeRunText(a.name, locale)}: ${localizeRunText(a.message, locale)}`,
      )
      .join(" ; ")
      .replace(/\|/g, "\\|");
    lines.push(
      `| \`${c.caseId}\` | ${formatProtocolLabel(c.protocol, locale)} | ${formatStatus(c.status, locale)} | ${Math.round(c.durationMs)}ms | ${msg || "—"} |`,
    );
  }

  return `${lines.join("\n")}\n`;
}

/**
 * Generates a self-contained, light-paper formal executive audit HTML report
 * directly in the browser with full Chinese / English localization and crisp A4
 * print/PDF pagination rules.
 */
export function buildRunHtmlReport(
  detail: RunDetail,
  extras: RunReportExtras = {},
): string {
  const locale: Locale = extras.locale ?? "zh";
  const zh = locale === "zh";
  const wires = extras.wires ?? [];
  const events = extras.events ?? [];
  const embedded = Boolean(extras.embedded);
  const template: ReportTemplateId = extras.template ?? "executive";
  const isCleanPrint = template === "clean-print";
  const isForensic = template === "forensic";
  const diagnosticFindings = buildRunDiagnosticHighlights(
    detail,
    wires,
    locale,
  );
  const recommendation = buildRunRecommendation(detail, locale);

  const s = detail.scorecard;
  const ev = detail.evaluation;
  const isEarlyStop =
    detail.status === "failed" ||
    detail.status === "budget_exceeded" ||
    detail.status === "cancelled" ||
    detail.status === "aborted_on_restart";
  const testedOverall = ev ? true : s.grade !== "N/A";
  const overallTone =
    detail.status === "failed"
      ? "fail"
      : detail.status === "budget_exceeded" ||
          detail.status === "cancelled" ||
          detail.status === "aborted_on_restart"
        ? ev?.verdict === "fail"
          ? "fail"
          : "warn"
        : ev
          ? ev.verdict === "pass"
            ? "ok"
            : ev.verdict === "warn"
              ? "warn"
              : "fail"
          : !testedOverall
            ? "warn"
            : s.overall >= 85
              ? "ok"
              : s.overall >= 65
                ? "warn"
                : "fail";
  const created = formatDateTime(detail.createdAt, locale);
  const caseSkip = Math.max(
    0,
    detail.caseTotal -
      detail.casePassed -
      detail.caseWarned -
      detail.caseFlaky -
      detail.caseFailed,
  );
  const actionableCases = Math.max(0, detail.caseTotal - caseSkip);
  const passPct =
    actionableCases > 0
      ? Math.round(
          ((detail.casePassed + detail.caseFlaky) / actionableCases) * 100,
        )
      : 0;
  const m = computeEnrichedRunMetrics(detail, wires);
  const totalTokens = m.totalInputTokens + m.totalOutputTokens;
  const judgeTokens = (m.judgeInputTokens ?? 0) + (m.judgeOutputTokens ?? 0);

  const rubricName = formatRubricName(
    detail.rubricId,
    detail.rubricApplied?.name ?? detail.rubricId,
    locale,
  );
  const rubricDesc = detail.rubricApplied
    ? formatRubricDescription(
        detail.rubricApplied.id,
        detail.rubricApplied.description,
        locale,
      )
    : "";

  // Dimension list used by both Executive Summary and Scorecard
  const dimDefs = [
    { name: zh ? "稳定性" : "Stability", dim: s.stability },
    {
      name: zh ? "协议与流式合规" : "Protocol Compliance",
      dim: s.protocolCompliance,
    },
    {
      name: zh ? "计费与缓存完整性" : "Billing & Cache Integrity",
      dim: s.billingIntegrity,
    },
    {
      name: zh ? "模型真伪校验" : "Model Authenticity",
      dim: s.modelAuthenticity,
    },
    { name: zh ? "模型能力评测" : "Model Quality", dim: s.modelQuality },
    { name: zh ? "安全与对齐" : "Safety & Alignment", dim: s.safetyAlignment },
  ];
  const failingDimNames = dimDefs
    .filter((d) => d.dim && d.dim.testedCount > 0 && d.dim.score < 70)
    .map((d) => d.name);

  const evEvaluatedRules = ev
    ? ev.ruleResults.filter(
        (r) => r.status !== "skipped" && r.severity !== "info",
      ).length
    : 0;
  const evHasRules = evEvaluatedRules > 0;
  const evPassedRules = ev
    ? ev.ruleResults.filter((r) => r.status === "pass" && r.severity !== "info")
        .length
    : 0;
  const baselineScoreNoteZh =
    ev && s.grade !== "N/A" ? `基础评分 ${s.overall}/100` : "";
  const baselineScoreNoteEn =
    ev && s.grade !== "N/A" ? `Baseline ${s.overall}/100` : "";

  const execTitle =
    detail.status === "budget_exceeded"
      ? zh
        ? "预算熔断：任务达到上限后提前中止"
        : "Budget Limit Reached: Run stopped before completion"
      : detail.status === "cancelled" || detail.status === "aborted_on_restart"
        ? zh
          ? "任务已中途取消：仅完成部分检测"
          : "Run Cancelled: Only partial checks completed"
        : detail.status === "failed"
          ? zh
            ? "任务异常中止：部分或全部检测未完成"
            : "Run Terminated Early: Audit did not finish cleanly"
          : ev
            ? `${ev.verdictLabel} (${evHasRules ? (zh ? `规则达标分 ${ev.customScore}/100` : `Rule Score ${ev.customScore}/100`) : `${ev.customScore}/100`}${baselineScoreNoteZh ? ` · ${zh ? baselineScoreNoteZh : baselineScoreNoteEn}` : ""})`
            : !testedOverall
              ? zh
                ? "本次任务未产生完整评分（已取消或用例被跳过）"
                : "Run did not produce a complete score (cancelled or skipped)"
              : s.overall >= 85
                ? zh
                  ? "验收通过：通道整体表现稳定合规"
                  : "Audit Passed: Endpoint meets quality and compliance bar"
                : s.overall >= 65
                  ? zh
                    ? "存在风险项：建议排查警告与失败用例后再上线"
                    : "Caution: Resolve warnings and failures before production rollout"
                  : failingDimNames.length > 0
                    ? zh
                      ? `验收不通过：${failingDimNames.join("、")}未达标`
                      : `Audit Failed: ${failingDimNames.join(", ")} below quality bar`
                    : zh
                      ? "验收不通过：存在未通过的关键用例或门禁项"
                      : "Audit Failed: Quality gate or critical case failed";

  const executedPrefixZh =
    isEarlyStop && detail.cases.length < detail.caseTotal
      ? `计划 ${detail.caseTotal} 项、实际执行 ${detail.cases.length} 项用例`
      : `共执行 ${detail.caseTotal} 项用例`;
  const executedPrefixEn =
    isEarlyStop && detail.cases.length < detail.caseTotal
      ? `Executed ${detail.cases.length}/${detail.caseTotal} planned case(s)`
      : `Executed ${detail.caseTotal} case(s)`;

  const execDesc = zh
    ? `${executedPrefixZh}（通过 ${detail.casePassed} 项、警告 ${detail.caseWarned} 项、失败 ${detail.caseFailed} 项、波动 ${detail.caseFlaky} 项），被测目标消耗 ${totalTokens.toLocaleString()} token${judgeTokens > 0 ? `（另含 AI 裁判 ${judgeTokens.toLocaleString()} token）` : ""}${m.cacheHitRatePct !== undefined ? `（KV 缓存命中率 ${m.cacheHitRatePct.toFixed(1)}%，命中读 ${m.totalCacheReadTokens.toLocaleString()} token）` : ""}，估算费用 $${m.totalEstimatedCostUsd.toFixed(4)}。`
    : `${executedPrefixEn} (${detail.casePassed} passed, ${detail.caseWarned} warned, ${detail.caseFailed} failed, ${detail.caseFlaky} flaky), target consumed ${totalTokens.toLocaleString()} tokens${judgeTokens > 0 ? ` (+ ${judgeTokens.toLocaleString()} AI judge tokens)` : ""}${m.cacheHitRatePct !== undefined ? ` (KV cache hit ${m.cacheHitRatePct.toFixed(1)}%, read ${m.totalCacheReadTokens.toLocaleString()})` : ""} ($${m.totalEstimatedCostUsd.toFixed(4)} est.).`;

  const ttft = m.ttftDistribution;
  const ttfc = m.ttfcDistribution;
  const ttftVal =
    ttft && ttft.count > 0
      ? `${ttft.p50Ms !== undefined ? formatDurationCompact(ttft.p50Ms) : "—"} / ${ttft.p95Ms !== undefined ? formatDurationCompact(ttft.p95Ms) : "—"}`
      : "—";
  const ttftSub =
    ttft && ttft.count > 0
      ? zh
        ? `样本 ${ttft.count} · P99 ${ttft.p99Ms !== undefined ? formatDurationCompact(ttft.p99Ms) : "—"}${ttfc?.p50Ms !== undefined ? ` · TTFC ${formatDurationCompact(ttfc.p50Ms)}` : ""}`
        : `n=${ttft.count} · P99 ${ttft.p99Ms !== undefined ? formatDurationCompact(ttft.p99Ms) : "—"}${ttfc?.p50Ms !== undefined ? ` · TTFC ${formatDurationCompact(ttfc.p50Ms)}` : ""}`
      : "—";

  const kvCardVal =
    m.cacheHitRatePct !== undefined ? `${m.cacheHitRatePct.toFixed(1)}%` : "0%";
  const kvCardSub =
    m.totalCacheReadTokens > 0
      ? zh
        ? `读 ${m.totalCacheReadTokens.toLocaleString()} · 省 ${m.cacheSavingsPct ?? 0}%${m.cacheSpeedupRatio ? ` · ${m.cacheSpeedupRatio}x` : ""}`
        : `Read ${m.totalCacheReadTokens.toLocaleString()} · Save ${m.cacheSavingsPct ?? 0}%${m.cacheSpeedupRatio ? ` · ${m.cacheSpeedupRatio}x` : ""}`
      : zh
        ? "未检测到缓存命中"
        : "No cache hits";

  const primaryTps = m.avgDecodeTps ?? m.avgE2eTps;
  const tpsSub =
    primaryTps !== undefined
      ? zh
        ? `${primaryTps} token/秒${m.avgTpotMs !== undefined ? ` · TPOT ${m.avgTpotMs}ms` : ""}`
        : `${primaryTps} tok/s${m.avgTpotMs !== undefined ? ` · TPOT ${m.avgTpotMs}ms` : ""}`
      : `${totalTokens.toLocaleString()} ${zh ? "token" : "tokens"}`;

  // Section 2: Scorecard + Embedded SVG Radar & Case Breakdown
  const testedDims = dimDefs.filter((x) => x.dim && x.dim.testedCount > 0);
  const untestedDims = dimDefs.filter((x) => !x.dim || x.dim.testedCount === 0);
  const radarSvg = buildInlineRadarSvg(
    dimDefs.map((d) => ({
      name: d.name
        .replace("合规", "")
        .replace("完整性", "")
        .replace("校验", "")
        .replace("评测", ""),
      score: d.dim && d.dim.testedCount > 0 ? d.dim.score : 0,
      tested: Boolean(d.dim && d.dim.testedCount > 0),
    })),
  );
  const caseDenom = Math.max(1, detail.caseTotal);
  const showExportRadar = testedDims.length >= 3;
  const radarVisualBlock = `<div class="viz-report-grid"${showExportRadar ? "" : ' style="grid-template-columns:1fr"'}>
    ${showExportRadar ? `<div>${radarSvg}</div>` : ""}
    <div>
      <div class="dim-row" style="margin-bottom:6px"><b>${zh ? "用例结果分布" : "Case Outcomes"}</b><span class="mono">${passPct}% (${detail.casePassed + detail.caseFlaky}/${actionableCases > 0 ? actionableCases : detail.caseTotal})</span></div>
      <div class="stacked-bar">
        ${detail.casePassed > 0 ? `<div class="sb-ok" style="width:${(detail.casePassed / caseDenom) * 100}%"></div>` : ""}
        ${detail.caseWarned > 0 ? `<div class="sb-warn" style="width:${(detail.caseWarned / caseDenom) * 100}%"></div>` : ""}
        ${detail.caseFlaky > 0 ? `<div class="sb-flaky" style="width:${(detail.caseFlaky / caseDenom) * 100}%"></div>` : ""}
        ${detail.caseFailed > 0 ? `<div class="sb-err" style="width:${(detail.caseFailed / caseDenom) * 100}%"></div>` : ""}
        ${caseSkip > 0 ? `<div class="sb-skip" style="width:${(caseSkip / caseDenom) * 100}%"></div>` : ""}
      </div>
      <div class="muted" style="margin-bottom:14px">${zh ? `通过 ${detail.casePassed} · 警告 ${detail.caseWarned} · 波动 ${detail.caseFlaky} · 失败 ${detail.caseFailed}` : `Pass ${detail.casePassed} · Warn ${detail.caseWarned} · Flaky ${detail.caseFlaky} · Fail ${detail.caseFailed}`}</div>
      <div class="dim-row" style="margin-bottom:6px"><b>${zh ? "Token 构成与缓存" : "Token & Cache Mix"}</b><span class="mono">${totalTokens.toLocaleString()} tok</span></div>
      ${
        totalTokens > 0
          ? `<div class="stacked-bar">
              ${Math.max(0, m.totalInputTokens - m.totalCacheReadTokens) > 0 ? `<div class="sb-in" style="width:${(Math.max(0, m.totalInputTokens - m.totalCacheReadTokens) / totalTokens) * 100}%"></div>` : ""}
              ${m.totalCacheReadTokens > 0 ? `<div class="sb-ok" style="width:${(m.totalCacheReadTokens / totalTokens) * 100}%"></div>` : ""}
              ${m.totalReasoningTokens > 0 ? `<div class="sb-flaky" style="width:${(m.totalReasoningTokens / totalTokens) * 100}%"></div>` : ""}
              ${Math.max(0, m.totalOutputTokens - m.totalReasoningTokens) > 0 ? `<div class="sb-out" style="width:${(Math.max(0, m.totalOutputTokens - m.totalReasoningTokens) / totalTokens) * 100}%"></div>` : ""}
            </div>
            <div class="muted">${zh ? `输入 ${m.totalInputTokens.toLocaleString()}（缓存读 ${m.totalCacheReadTokens.toLocaleString()}） · 输出 ${m.totalOutputTokens.toLocaleString()}${m.totalReasoningTokens > 0 ? `（思考 ${m.totalReasoningTokens.toLocaleString()}）` : ""}` : `In ${m.totalInputTokens.toLocaleString()} (KV ${m.totalCacheReadTokens.toLocaleString()}) · Out ${m.totalOutputTokens.toLocaleString()}`}</div>`
          : `<div class="muted">—</div>`
      }
    </div>
  </div>`;

  const scorecardHtml = `
    <div class="sec-head"><h2 class="sec-title"><span class="sec-num">02</span>${zh ? "维度评分卡与健康雷达" : "Dimension Scorecard & Health Radar"}</h2></div>
    ${radarVisualBlock}
    ${
      testedDims.length > 0
        ? `<div class="dim-grid">${testedDims
            .map(({ name, dim }) => {
              const dtone = scoreTone(dim!.score, true);
              return `<div class="dim-card">
                <div class="dim-row"><span class="dim-name">${escapeReportHtml(name)}</span><span class="dim-score">${dim!.score}/100</span></div>
                <div class="bar-track"><div class="bar-fill ${dtone}" style="width:${Math.min(100, dim!.score)}%"></div></div>
                <div class="dim-sub">${dim!.passedCount}/${dim!.testedCount} ${zh ? "项通过" : "passed"}</div>
              </div>`;
            })
            .join("")}</div>`
        : `<div class="sub-panel muted">${zh ? "本次运行未产生已评估维度。" : "No evaluated dimensions in this run."}</div>`
    }
    ${
      untestedDims.length > 0
        ? `<div class="muted" style="margin-top:10px">${zh ? "本次未包含维度：" : "Not tested in this run: "}${untestedDims.map((x) => escapeReportHtml(x.name)).join(" · ")}</div>`
        : ""
    }
    ${
      detail.evaluation
        ? `<div class="sub-panel" style="margin-top:14px">
            <div class="dim-row" style="margin-bottom:8px">
              <h3 style="margin:0">${zh ? "自定义测试集判定报告" : "Custom TestSet Evaluation"} ${detail.evaluation.testSetName ? `<span class="pill mono">${escapeReportHtml(detail.evaluation.testSetName)}@v${detail.evaluation.testSetVersion ?? 1}</span>` : ""}</h3>
              <div><span class="pill ${pillClass(detail.evaluation.verdict)}">${escapeReportHtml(detail.evaluation.verdictLabel)}</span> <b class="mono" style="margin-left:6px">${evHasRules ? (zh ? "规则达标分 " : "Rule Score ") : ""}${detail.evaluation.customScore}/100</b>${baselineScoreNoteZh ? ` <span class="muted mono" style="margin-left:6px">(${zh ? baselineScoreNoteZh : baselineScoreNoteEn})</span>` : ""}</div>
            </div>
            <p class="muted" style="margin:0 0 10px">${escapeReportHtml(detail.evaluation.summary)}</p>
            ${
              detail.evaluation.ruleResults.length > 0
                ? `<div class="table-wrap"><table><thead><tr><th class="nowrap">${zh ? "规则" : "Rule"}</th><th class="nowrap">${zh ? "指标字段" : "Metric"}</th><th class="nowrap">${zh ? "观测值" : "Observed"}</th><th class="nowrap">${zh ? "目标条件" : "Target"}</th><th class="nowrap">${zh ? "状态" : "Status"}</th><th>${zh ? "说明" : "Details"}</th></tr></thead><tbody>${detail.evaluation.ruleResults
                    .map(
                      (r) =>
                        `<tr><td><b>${escapeReportHtml(r.label)}</b></td><td class="mono nowrap">${escapeReportHtml(r.field)}</td><td class="mono nowrap">${escapeReportHtml(r.observedValue !== undefined && r.observedValue !== null ? String(r.observedValue) : "—")}</td><td class="mono nowrap">${escapeReportHtml(`${r.op} ${r.target !== undefined ? (typeof r.target === "string" ? r.target : JSON.stringify(r.target)) : ""}`.trim())}</td><td class="nowrap"><span class="pill ${pillClass(r.status)}">${escapeReportHtml(r.status.toUpperCase())}</span></td><td>${escapeReportHtml(r.message)}</td></tr>`,
                    )
                    .join("")}</tbody></table></div>`
                : ""
            }
          </div>`
        : ""
    }
    ${
      detail.rubricApplied
        ? `<div class="sub-panel" style="margin-top:14px">
            <h3>${zh ? "适用评分标准" : "Applied Standard Rubric"}：${escapeReportHtml(rubricName)} <span class="muted mono">(${escapeReportHtml(detail.rubricApplied.id)}@${escapeReportHtml(detail.rubricApplied.version)})</span></h3>
            <p class="muted" style="margin:0">${escapeReportHtml(rubricDesc)}</p>
            <div class="rubric-kv">
              <div><span>${zh ? "首字延迟上限 (P95 TTFT)" : "P95 TTFT Limit"}</span><strong>&le; ${escapeReportHtml(detail.rubricApplied.thresholds?.maxP95TtftMs ?? "—")}ms</strong></div>
              <div><span>${zh ? "最大流式卡顿" : "Max Stream Stall"}</span><strong>&le; ${escapeReportHtml(detail.rubricApplied.thresholds?.maxStallMs ?? "—")}ms</strong></div>
              <div><span>${zh ? "最低 SLA 可用率" : "Min Availability SLA"}</span><strong>&ge; ${detail.rubricApplied.thresholds?.minSlaAvailability != null ? `${(detail.rubricApplied.thresholds.minSlaAvailability * 100).toFixed(1)}%` : "—"}</strong></div>
            </div>
          </div>`
        : ""
    }
  `;

  // Section 3: Authenticity Forensics
  const hasAuth = detail.fingerprintReports.length > 0;
  const authHtml = hasAuth
    ? `<section id="sec-auth" class="doc-section">
        <div class="sec-head"><h2 class="sec-title"><span class="sec-num">03</span>${zh ? "模型真伪取证" : "Model Authenticity Forensics"}</h2></div>
        ${detail.fingerprintReports
          .map((fp) => {
            const fpCls = fp.verdict.includes("genuine")
              ? "pass"
              : fp.verdict === "confirmed_tampered_or_substituted"
                ? "fail"
                : "warn";
            const candRows = (fp.topCandidates ?? [])
              .slice(0, 5)
              .map(
                (c, idx) =>
                  `<tr>
                    <td class="mono">${idx + 1}</td>
                    <td class="mono"><b>${escapeReportHtml(c.modelId)}</b></td>
                    <td>${escapeReportHtml(c.family || "—")}</td>
                    <td class="mono">${((c.posteriorProbability ?? c.similarity) * 100).toFixed(1)}%</td>
                    <td class="mono">${c.engineScores?.sequence != null ? `${(c.engineScores.sequence * 100).toFixed(0)}%` : "—"}</td>
                    <td class="mono">${c.jsdDistance != null ? c.jsdDistance.toFixed(3) : "—"}</td>
                  </tr>`,
              )
              .join("");
            const bankBadge = fp.statisticalSummary?.sequenceBankSource
              ? ` <span class="pill mono">${escapeReportHtml(fp.statisticalSummary.sequenceBankSource)}</span>`
              : "";
            const layerRows = (fp.layers ?? [])
              .map(
                (ly) =>
                  `<tr>
                    <td class="mono">${escapeReportHtml(formatLayer(ly.layer, locale))}</td>
                    <td><span class="pill ${pillClass(ly.status)}">${escapeReportHtml(formatStatus(ly.status, locale))}</span></td>
                    <td>${escapeReportHtml(ly.summary)}</td>
                  </tr>`,
              )
              .join("");
            return `<div class="sub-panel">
              <div class="dim-row" style="margin-bottom:10px">
                <div><b class="mono" style="font-size:14px">${escapeReportHtml(fp.claimedModel)}</b> <span class="pill">${escapeReportHtml(formatProtocolLabel(fp.protocol, locale))}</span>${bankBadge}</div>
                <div><span class="pill ${fpCls}">${escapeReportHtml(formatVerdict(fp.verdict, locale))}</span> <b class="mono" style="margin-left:8px">${fp.authenticityScore}/100</b></div>
              </div>
              ${
                candRows
                  ? `<div class="table-wrap" style="margin-bottom:10px"><table><thead><tr><th>#</th><th>${zh ? "候选模型" : "Candidate"}</th><th>${zh ? "家族" : "Family"}</th><th>${zh ? "匹配概率" : "Match"}</th><th>${zh ? "序列指纹" : "Sequence"}</th><th>${zh ? "分布散度 (JSD)" : "JSD"}</th></tr></thead><tbody>${candRows}</tbody></table></div>`
                  : ""
              }
              <div class="table-wrap"><table><thead><tr><th>${zh ? "检测层" : "Layer"}</th><th>${zh ? "状态" : "Status"}</th><th>${zh ? "取证摘要" : "Summary"}</th></tr></thead><tbody>${layerRows}</tbody></table></div>
            </div>`;
          })
          .join("")}
      </section>`
    : "";

  // Section 4: Performance, Compatibility & Heatmap
  const perfNum = hasAuth ? "04" : "03";
  const casesNum = hasAuth ? "05" : "04";
  const appendixNum = hasAuth ? "06" : "05";

  const compatTables = buildCompatibilityTables(
    detail.cases,
    detail.protocols,
    locale,
    detail.models,
  );
  const compatHtml = compatTables
    .map(
      (tbl) => `<div class="sub-panel">
        <h3>${escapeReportHtml(tbl.title)}</h3>
        <p class="muted" style="margin:0 0 8px">${escapeReportHtml(tbl.note)}</p>
        <div class="table-wrap"><table><thead><tr>${tbl.headers.map((h) => `<th>${escapeReportHtml(h)}</th>`).join("")}</tr></thead><tbody>${tbl.rows.map((r) => `<tr>${r.map((v) => `<td>${escapeReportHtml(v)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>
      </div>`,
    )
    .join("");

  const kvAndEconHtml = `<div class="sub-panel">
    <h3>${zh ? "Token 构成、KV 缓存效率与成本效益" : "Token Breakdown, KV Cache Efficiency & Economics"}</h3>
    <div class="table-wrap"><table><thead><tr>
      <th>${zh ? "有效输入" : "Input Tok"}</th>
      <th>${zh ? "KV 缓存命中读" : "KV Cache Read"}</th>
      <th>${zh ? "KV 缓存创建写" : "KV Cache Write"}</th>
      <th>${zh ? "KV 命中率 / 估算省" : "KV Hit / Save"}</th>
      <th>${zh ? "总输出 / 思考占比" : "Output / Think"}</th>
      <th>${zh ? "输出速度 / Prefill / TPOT" : "TPS / Prefill / TPOT"}</th>
      <th>${zh ? "有效单价 / 性价比" : "$/1M Out / TPS/$"}</th>
    </tr></thead><tbody><tr>
      <td class="mono">${m.totalInputTokens.toLocaleString()}</td>
      <td class="mono"><b>${m.totalCacheReadTokens.toLocaleString()}</b></td>
      <td class="mono">${m.totalCacheCreationTokens.toLocaleString()}</td>
      <td class="mono">${m.cacheHitRatePct !== undefined ? `<span class="pill ${m.fakeCacheSuspected ? "fail" : "pass"}">${m.cacheHitRatePct.toFixed(1)}%</span>${m.fakeCacheSuspected ? ` · ${zh ? "疑似伪缓存" : "suspected fake"}` : ""} · ${zh ? "省" : "save"} ${m.cacheSavingsPct ?? 0}%${m.cacheSpeedupRatio ? ` · ${m.cacheSpeedupRatio}x` : ""}` : "—"}</td>
      <td class="mono">${m.totalOutputTokens.toLocaleString()}${m.totalReasoningTokens > 0 ? ` (${m.totalReasoningTokens.toLocaleString()} · ${m.reasoningSharePct ?? 0}%)` : ""}</td>
      <td class="mono">${primaryTps ?? "—"} / ${m.avgPrefillTps ?? "—"} / ${m.avgTpotMs !== undefined ? `${m.avgTpotMs}ms` : "—"}</td>
      <td class="mono">${m.effectiveUsdPer1MOutput !== undefined ? `$${m.effectiveUsdPer1MOutput}` : "—"} / ${m.tpsPerUsd ?? "—"}</td>
    </tr></tbody></table></div>
  </div>`;

  const protoCompareHtml =
    m.protocolBreakdown.length > 0
      ? `<div class="sub-panel">
          <h3>${zh ? "按协议性能与 KV 缓存对比" : "Per-Protocol Performance & KV Cache Breakdown"}</h3>
          <div class="table-wrap"><table><thead><tr><th>${zh ? "接口协议" : "Protocol"}</th><th class="nowrap">${zh ? "通过率" : "Pass"}</th><th class="nowrap">TTFT (ms)</th><th class="nowrap">${zh ? "输出 TPS" : "TPS"}</th><th class="nowrap">${zh ? "平均耗时" : "Avg Latency"}</th><th class="nowrap">${zh ? "KV 缓存命中" : "KV Cache"}</th></tr></thead><tbody>${m.protocolBreakdown
            .map(
              (p) => `<tr>
                <td>${escapeReportHtml(formatProtocolLabel(p.protocol, locale))}</td>
                <td class="mono nowrap">${p.passed}/${p.total}</td>
                <td class="mono nowrap">${p.ttftMs !== undefined ? `${p.ttftMs}ms` : "—"}</td>
                <td class="mono nowrap">${p.tps ?? "—"}</td>
                <td class="mono nowrap">${p.latencyMs !== undefined ? `${p.latencyMs}ms` : "—"}</td>
                <td class="mono nowrap">${p.cacheHitRatePct !== undefined ? `<span class="pill ${p.cacheHitRatePct === 0 && (p.cacheReadTokens ?? 0) > 0 ? "fail" : m.fakeCacheSuspected ? "warn" : "pass"}">${p.cacheHitRatePct.toFixed(1)}%</span> (${p.cacheHitRatePct === 0 && (p.cacheReadTokens ?? 0) > 0 ? (zh ? "疑似伪缓存 · 报读 " : "suspected fake · read ") : ""}${(p.cacheReadTokens ?? 0).toLocaleString()})` : "—"}</td>
              </tr>`,
            )
            .join("")}</tbody></table></div>
        </div>`
      : "";

  const ttftTableHtml =
    (ttft && ttft.count > 0) || (ttfc && ttfc.count > 0)
      ? `<div class="sub-panel">
          <h3>${zh ? "首字延迟 (TTFT) 与首可见正文延迟 (TTFC) 分位分布" : "TTFT & TTFC Latency Percentiles"}</h3>
          <div class="table-wrap"><table><thead><tr><th>${zh ? "指标" : "Metric"}</th><th>${zh ? "样本数" : "Samples"}</th><th>${zh ? "最小" : "Min"}</th><th>P50</th><th>P90</th><th>P95</th><th>P99</th><th>${zh ? "最大" : "Max"}</th><th>${zh ? "标准差" : "StdDev"}</th></tr></thead><tbody>
            ${
              ttft && ttft.count > 0
                ? `<tr><td><b>TTFT</b></td><td class="mono">${ttft.count}</td><td class="mono">${ttft.minMs ?? "—"}ms</td><td class="mono"><b>${ttft.p50Ms ?? "—"}ms</b></td><td class="mono">${ttft.p90Ms ?? "—"}ms</td><td class="mono"><b>${ttft.p95Ms ?? "—"}ms</b></td><td class="mono">${ttft.p99Ms ?? "—"}ms</td><td class="mono">${ttft.maxMs ?? "—"}ms</td><td class="mono">${ttft.stddevMs ?? "—"}ms</td></tr>`
                : ""
            }
            ${
              ttfc && ttfc.count > 0
                ? `<tr><td><b>TTFC</b></td><td class="mono">${ttfc.count}</td><td class="mono">${ttfc.minMs ?? "—"}ms</td><td class="mono"><b>${ttfc.p50Ms ?? "—"}ms</b></td><td class="mono">${ttfc.p90Ms ?? "—"}ms</td><td class="mono"><b>${ttfc.p95Ms ?? "—"}ms</b></td><td class="mono">${ttfc.p99Ms ?? "—"}ms</td><td class="mono">${ttfc.maxMs ?? "—"}ms</td><td class="mono">${ttfc.stddevMs ?? "—"}ms</td></tr>`
                : ""
            }
          </tbody></table></div>
        </div>`
      : "";

  const wfRows = detail.cases
    .slice(0, 60)
    .map((c) => {
      const wf = resolveCaseWaterfall(c, wires);
      const total = Math.max(1, wf?.totalMs ?? c.durationMs);
      const ttfbMs = Math.max(0, wf?.ttfbMs ?? 0);
      const ttftMs = Math.max(ttfbMs, wf?.ttftMs ?? c.ttftMs ?? ttfbMs);
      const waitMs = Math.max(0, ttftMs - ttfbMs);
      const thinkMs = Math.max(0, wf?.thinkingDurationMs ?? 0);
      const pTtfb = Math.min(100, (ttfbMs / total) * 100);
      const pWait = Math.min(100 - pTtfb, (waitMs / total) * 100);
      const pThink = Math.min(100 - pTtfb - pWait, (thinkMs / total) * 100);
      const pDec = Math.max(0, 100 - pTtfb - pWait - pThink);
      const tpsCell =
        wf?.decodeTps ??
        c.tps ??
        (wf?.e2eTps !== undefined ? `${wf.e2eTps} (E2E)` : "—");
      const streamMode = classifyCaseStreamMode(c, wf, wires);
      const streamCell =
        streamMode === "fake"
          ? `<span class="pill fail">${zh ? "假流式" : "FAKE"}</span>`
          : streamMode === "real"
            ? `<span class="pill pass">${zh ? "真流式" : "Real"}</span>`
            : streamMode === "non_stream"
              ? `<span class="pill">${zh ? "非流式" : "Non-stream"}</span>`
              : `<span class="muted">—</span>`;
      return `<tr>
        <td class="mono break-anywhere">${escapeReportHtml(c.caseId)}</td>
        <td class="mono nowrap">${wf?.ttfbMs !== undefined ? `${Math.round(wf.ttfbMs)}` : "—"} / ${wf?.ttftMs !== undefined ? `${Math.round(wf.ttftMs)}` : c.ttftMs != null ? `${Math.round(c.ttftMs)}` : "—"}</td>
        <td class="mono nowrap">${tpsCell}</td>
        <td class="mono nowrap">${wf?.tpotMs !== undefined ? `${wf.tpotMs}ms` : "—"}</td>
        <td class="mono nowrap">${wf?.itlP95Ms !== undefined ? Math.round(wf.itlP95Ms) : "—"} / ${wf?.maxItlMs != null ? Math.round(wf.maxItlMs) : c.maxItlMs != null ? Math.round(c.maxItlMs) : "—"}</td>
        <td class="nowrap">${streamCell}</td>
        <td><div class="wf-bar"><div class="wf-ttfb" style="width:${pTtfb}%"></div>${pWait > 0 ? `<div class="wf-wait" style="width:${pWait}%"></div>` : ""}<div class="wf-think" style="width:${pThink}%"></div><div class="wf-decode" style="width:${pDec}%"></div></div></td>
      </tr>`;
    })
    .join("");

  const lctxCases = detail.cases.filter(
    (c) =>
      Array.isArray(c.metrics?.heatmapCells) &&
      (c.metrics.heatmapCells as unknown[]).length > 0,
  );
  const heatmapHtml =
    lctxCases.length > 0
      ? `<div class="sub-panel">
          <h3>${zh ? "超长上下文 2D 深度 × 位置召回热力图" : "Ultra-Long Context 2D Depth × Position Heatmap"}</h3>
          ${lctxCases
            .map((c) => {
              const cells = c.metrics.heatmapCells as Array<{
                depthTokens: number;
                positionRatio: number;
                passed: boolean;
              }>;
              const depths = Array.from(
                new Set(cells.map((x) => x.depthTokens)),
              );
              const positions = Array.from(
                new Set(cells.map((x) => x.positionRatio)),
              ).sort((a, b) => a - b);
              return `<div style="margin-bottom:10px">
                <b class="mono">${escapeReportHtml(c.caseId)}</b> · ${zh ? "截断模式" : "Pattern"}=<code>${escapeReportHtml(c.metrics.truncationPattern ?? (zh ? "无" : "none"))}</code> · ${zh ? "有效窗口" : "ECL"}=<code>${escapeReportHtml(c.metrics.effectiveContextTokens ?? "—")}</code>
                <div class="table-wrap" style="margin-top:6px"><table><thead><tr><th>${zh ? "深度 (token)" : "Depth (tok)"}</th>${positions.map((p) => `<th>${Math.round(p * 100)}%</th>`).join("")}</tr></thead><tbody>${depths
                  .map(
                    (dep) =>
                      `<tr><td class="mono">${dep}</td>${positions
                        .map((pos) => {
                          const hit = cells.find(
                            (x) =>
                              x.depthTokens === dep && x.positionRatio === pos,
                          );
                          const ok = Boolean(hit?.passed);
                          return `<td class="${ok ? "hm-pass" : "hm-miss"}">${ok ? (zh ? "召回" : "PASS") : zh ? "丢失" : "MISS"}</td>`;
                        })
                        .join("")}</tr>`,
                  )
                  .join("")}</tbody></table></div>
              </div>`;
            })
            .join("")}
        </div>`
      : "";

  // Section 5: Cases & Diagnostics
  const caseRowsHtml = detail.cases
    .map((c) => {
      const kv = computeCaseKvSummary(c);
      const caseFakeCache = isFakeCacheAnomalies(c.usageAudit?.anomalies);
      const kvLine =
        kv.effectiveInput > 0 || kv.outputTokens > 0
          ? `<div class="muted mono" style="margin-top:4px">${zh ? "输入" : "In"} ${kv.effectiveInput.toLocaleString()} · ${zh ? "输出" : "Out"} ${kv.outputTokens.toLocaleString()}${kv.cacheRead > 0 ? ` · <span class="pill ${caseFakeCache ? "fail" : "pass"}">${caseFakeCache ? (zh ? "疑似伪缓存" : "Fake Cache") : zh ? "KV 命中" : "KV Hit"} ${kv.cacheRead.toLocaleString()} (${kv.cacheHitRatePct ?? 0}%)</span>` : ""}${kv.reasoningTokens > 0 ? ` · ${zh ? "思考" : "Think"} ${kv.reasoningTokens.toLocaleString()}` : ""}</div>`
          : "";
      const assertHtml = c.assertions
        .map((a) => {
          const nameText = localizeRunText(a.name, locale);
          const msgText = dedupeAssertionMessage(
            nameText,
            localizeRunText(a.message, locale),
          );
          return `<div style="font-size:12px;margin-top:3px">${a.passed ? "✓" : "✕"} <b>${escapeReportHtml(nameText)}</b>${msgText ? `：${escapeReportHtml(msgText)}` : ""}</div>`;
        })
        .join("");
      const diagHtml = (c.diagnostics ?? [])
        .map(
          (dg) =>
            `<div class="diag"><b>[${escapeReportHtml(dg.stage)} / ${escapeReportHtml(dg.category)}]</b> ${zh ? "责任方：" : "Owner: "}<code>${escapeReportHtml(dg.owner)}</code><br/>${escapeReportHtml(dg.why)}<br/><span class="muted">${zh ? "修复建议：" : "Fix: "}${escapeReportHtml(dg.remediation)}</span></div>`,
        )
        .join("");
      return `<tr data-status="${escapeReportHtml(c.status)}">
        <td><div class="mono break-anywhere"><b>${c.ruleId ? `[${escapeReportHtml(c.ruleId)}] ` : ""}${escapeReportHtml(c.caseId)}</b></div><div class="muted">${escapeReportHtml(localizeRunText(c.title, locale))}</div>${kvLine}</td>
        <td class="nowrap"><div title="${escapeReportHtml(formatProtocolLabel(c.protocol, locale))}">${escapeReportHtml(formatProtocolCompact(c.protocol, locale))}</div><div class="muted mono">${escapeReportHtml(c.driver)}</div></td>
        <td class="nowrap"><span class="pill ${pillClass(c.status)}">${escapeReportHtml(formatStatus(c.status, locale))}</span></td>
        <td class="mono nowrap text-right" title="${Math.round(c.durationMs).toLocaleString()} ms">${escapeReportHtml(formatDurationCompact(c.durationMs))}</td>
        <td>${assertHtml || '<span class="muted">—</span>'}${diagHtml}</td>
      </tr>`;
    })
    .join("");

  // Section 6: Appendix (Wires & Timeline)
  const wireHtml = wires
    .slice(0, 60)
    .map(
      (w) => `<div class="sub-panel">
        <div class="dim-row">
          <div><b>${escapeReportHtml(w.method)}</b> <code>${escapeReportHtml(w.urlRedacted)}</code> · HTTP <b>${escapeReportHtml(w.statusCode ?? "ERR")}</b> · ${Math.round(w.timings.totalMs)}ms</div>
        </div>
        <details style="margin-top:6px"><summary class="muted">${zh ? "请求头 / 响应体 / SSE 帧" : "Headers / Body / SSE"} (${w.sseFrames.length})</summary><pre>${escapeReportHtml(JSON.stringify({ requestHeaders: w.requestHeaders, requestBodyPreview: w.requestBodyPreview.slice(0, 1000), responseHeaders: w.responseHeaders, responseBodyPreview: w.responseBodyPreview.slice(0, 1000), sseStats: w.sseStats }, null, 2))}</pre></details>
      </div>`,
    )
    .join("");

  const eventRowsHtml = events
    .slice(0, 80)
    .map(
      (e) =>
        `<tr><td class="mono">${e.seq}</td><td class="mono">${escapeReportHtml(formatDateTime(e.timestamp, locale))}</td><td class="mono">${escapeReportHtml(e.type)}</td><td class="mono">${escapeReportHtml(JSON.stringify(e).slice(0, 160))}</td></tr>`,
    )
    .join("");

  const titleText = zh
    ? `LLMCheck 综合审计报告 — ${detail.targetName} (${detail.id})`
    : `LLMCheck Forensic Audit — ${detail.targetName} (${detail.id})`;

  const gaugeSvg = buildInlineGaugeSvg(
    ev ? ev.customScore : s.overall,
    testedOverall,
    overallTone,
    !isCleanPrint,
  );
  const diagCardsHtml =
    diagnosticFindings.length > 0
      ? `<ul class="diag-list">${diagnosticFindings
          .map(
            (f) =>
              `<li class="diag-row"><span class="diag-dot ${f.tone}"></span><div><b>${escapeReportHtml(f.title)}</b><span class="diag-detail"> — ${escapeReportHtml(f.detail)}</span></div></li>`,
          )
          .join("")}</ul>`
      : "";
  const bodyClasses = [embedded ? "embedded" : "", `tpl-${template}`]
    .filter(Boolean)
    .join(" ");

  return `<!doctype html>
<html lang="${zh ? "zh-CN" : "en"}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeReportHtml(titleText)}</title>
<style>
${FORMAL_REPORT_CSS}
</style>
</head>
<body class="${bodyClasses}">
<header class="report-toolbar no-print">
  <div class="toolbar-left">
    <span class="toolbar-brand"><span class="toolbar-dot"></span><span>${zh ? "LLMCheck 正式审计报告" : "LLMCheck Audit Report"}</span></span>
    <nav class="toolbar-nav">
      <a href="#sec-exec">${zh ? "执行摘要" : "Summary"}</a>
      <a href="#sec-score">${zh ? "评分雷达" : "Scorecard"}</a>
      ${hasAuth ? `<a href="#sec-auth">${zh ? "真伪取证" : "Authenticity"}</a>` : ""}
      <a href="#sec-perf">${zh ? "性能与兼容" : "Performance"}</a>
      <a href="#sec-cases">${zh ? "用例明细" : "Cases"}</a>
      ${isForensic ? `<a href="#sec-appendix">${zh ? "抓包附录" : "Appendix"}</a>` : ""}
    </nav>
  </div>
  <div class="toolbar-actions toolbar-standalone-actions">
    <button type="button" class="btn btn-primary btn-sm" onclick="window.print()">${zh ? "导出 PDF / 打印" : "Export PDF / Print"}</button>
  </div>
</header>

<article class="sheet">
  <div class="cover">
    <div class="cover-top">
      <div>
        <div class="cover-eyebrow">${zh ? "LLMCHECK 大模型渠道体检与真伪取证报告" : "LLMCHECK FORENSIC AUDIT & AUTHENTICITY REPORT"}</div>
        <h1>${escapeReportHtml(detail.targetName)} — ${zh ? "综合体检报告" : "Forensic Audit"}</h1>
        <div class="cover-sub">${escapeReportHtml(recommendation.label)} · ${escapeReportHtml(formatStatus(detail.status, locale))} · ${escapeReportHtml(rubricName)}</div>
      </div>
      <div class="cover-seal-wrap">
        ${gaugeSvg}
        <div>
          <div class="grade-seal-label">${ev ? (evHasRules ? (zh ? "规则达标结论" : "Rule Verdict") : zh ? "自定义结论" : "Verdict") : zh ? "综合评级" : "Grade"}</div>
          <div class="grade-seal-val ${overallTone}" style="font-size:20px">${ev ? escapeReportHtml(ev.verdictLabel) : `${zh ? "评级 " : "Grade "}${escapeReportHtml(s.grade)}`}</div>
          <div class="grade-seal-sub">${ev && evHasRules ? `${evPassedRules}/${evEvaluatedRules} ${zh ? "规则" : "rules"}${baselineScoreNoteZh ? ` · ${zh ? baselineScoreNoteZh : baselineScoreNoteEn}` : ""} · ` : ""}${detail.casePassed}/${detail.caseTotal} ${zh ? "项通过" : "passed"}</div>
        </div>
      </div>
    </div>
    <div class="cover-meta">
      <div><div class="meta-k">${zh ? "报告编号" : "Run ID"}</div><div class="meta-v mono">${escapeReportHtml(detail.id)}</div></div>
      <div><div class="meta-k">${zh ? "生成时间" : "Generated"}</div><div class="meta-v">${escapeReportHtml(created)}</div></div>
      <div><div class="meta-k">${zh ? "被测模型" : "Models Tested"}</div><div class="meta-v mono">${escapeReportHtml(detail.models.join(", "))}</div></div>
      <div><div class="meta-k">${zh ? "协议与估算费用" : "Protocols & Est. Spend"}</div><div class="meta-v">${escapeReportHtml(detail.protocols.map((p) => formatProtocolLabel(p, locale)).join(" / "))} · $${detail.estimatedCostUsd.toFixed(4)}</div></div>
    </div>
  </div>

  <div class="doc-body">
    <section id="sec-exec" class="doc-section">
      <div class="sec-head"><h2 class="sec-title"><span class="sec-num">01</span>${zh ? "执行摘要与诊断结论" : "Executive Summary & Findings"}</h2></div>
      <div class="exec-callout ${overallTone}">
        <div class="exec-callout-title">${escapeReportHtml(execTitle)}</div>
        <p>${escapeReportHtml(execDesc)}</p>
        ${detail.errorMessage ? `<p class="mono" style="margin-top:6px"><b>${zh ? "中止原因：" : "Termination Reason: "}</b>${escapeReportHtml(detail.errorMessage)}</p>` : ""}
      </div>
      ${diagCardsHtml}
      <div class="kpi-grid">
        <div class="kpi-card"><div class="kpi-k">${evHasRules ? (zh ? "规则达标分 / 基础评分" : "Rule Score & Baseline") : zh ? "综合得分 / 通过率" : "Score & Pass Rate"}</div><div class="kpi-v">${testedOverall ? `${ev ? ev.customScore : s.overall}/100` : `${passPct}%`}</div><div class="kpi-sub">${baselineScoreNoteZh ? `${zh ? baselineScoreNoteZh : baselineScoreNoteEn} · ` : ""}${detail.casePassed}/${detail.caseTotal} ${zh ? "项通过" : "passed"} · ${ev ? escapeReportHtml(ev.verdictLabel) : `${zh ? "评级" : "Grade"} ${escapeReportHtml(s.grade)}`}</div></div>
        <div class="kpi-card"><div class="kpi-k">${zh ? "首字延迟 P50 / P95" : "TTFT P50 / P95"}</div><div class="kpi-v">${escapeReportHtml(ttftVal)}</div><div class="kpi-sub">${escapeReportHtml(ttftSub)}</div></div>
        <div class="kpi-card"><div class="kpi-k">${zh ? "KV 缓存命中率" : "KV Cache Hit Rate"}</div><div class="kpi-v">${escapeReportHtml(kvCardVal)}</div><div class="kpi-sub">${escapeReportHtml(kvCardSub)}</div></div>
        <div class="kpi-card"><div class="kpi-k">${zh ? "估算费用与输出速度" : "Est. Spend & Throughput"}</div><div class="kpi-v">$${m.totalEstimatedCostUsd.toFixed(4)}</div><div class="kpi-sub">${escapeReportHtml(tpsSub)}</div></div>
      </div>
    </section>

    <section id="sec-score" class="doc-section">
      ${scorecardHtml}
    </section>

    ${authHtml}

    <section id="sec-perf" class="doc-section">
      <div class="sec-head"><h2 class="sec-title"><span class="sec-num">${perfNum}</span>${zh ? "延迟分布、KV 缓存与成本效益" : "Latency, KV Cache & Economics"}</h2></div>
      ${kvAndEconHtml}
      ${protoCompareHtml}
      ${compatHtml}
      ${ttftTableHtml}
      ${
        wfRows
          ? `<div class="sub-panel">
              <h3>${zh ? "7 阶段延迟瀑布" : "7-Stage Latency Waterfall"}</h3>
              <div class="table-wrap"><table><thead><tr><th>${zh ? "用例" : "Case"}</th><th class="nowrap">TTFB / TTFT (ms)</th><th class="nowrap">${zh ? "输出 TPS" : "TPS"}</th><th class="nowrap">TPOT</th><th class="nowrap">${zh ? "ITL P95/最大" : "ITL P95/Max"}</th><th class="nowrap">${zh ? "流式" : "Stream"}</th><th>${zh ? "阶段分布" : "Breakdown"}</th></tr></thead><tbody>${wfRows}</tbody></table></div>
            </div>`
          : ""
      }
      ${heatmapHtml}
    </section>

    <section id="sec-cases" class="doc-section">
      <div class="sec-head">
        <h2 class="sec-title"><span class="sec-num">${casesNum}</span>${zh ? "测试用例与根因诊断" : "Cases & Root-Cause Diagnostics"}</h2>
        <span class="sec-hint">${detail.cases.length} ${zh ? "项用例" : "cases"}</span>
      </div>
      <div class="filters no-print">
        <button type="button" class="btn btn-sm btn-active" data-filter="all">${zh ? "全部" : "All"}</button>
        <button type="button" class="btn btn-sm" data-filter="failed">${zh ? "失败" : "Failed"}</button>
        <button type="button" class="btn btn-sm" data-filter="warning">${zh ? "警告" : "Warning"}</button>
        <button type="button" class="btn btn-sm" data-filter="passed">${zh ? "通过" : "Passed"}</button>
      </div>
      ${
        caseRowsHtml
          ? `<div class="table-wrap"><table id="cases-table"><thead><tr><th>${zh ? "规则 / 用例" : "Rule / Case"}</th><th class="nowrap">${zh ? "协议 / 驱动" : "Protocol"}</th><th class="nowrap">${zh ? "状态" : "Status"}</th><th class="nowrap text-right">${zh ? "耗时" : "Duration"}</th><th>${zh ? "断言与根因诊断" : "Assertions & Diagnostics"}</th></tr></thead><tbody>${caseRowsHtml}</tbody></table></div>`
          : `<div class="sub-panel muted">${zh ? "无测试用例记录。" : "No cases recorded."}</div>`
      }
    </section>

    <section id="sec-appendix" class="doc-section">
      <div class="sec-head">
        <h2 class="sec-title"><span class="sec-num">${appendixNum}</span>${zh ? "附录：脱敏抓包与执行轨迹" : "Appendix: Redacted Wires & Timeline"}</h2>
        <span class="sec-hint">${wires.length} ${zh ? "条抓包" : "wires"} · ${events.length} ${zh ? "条事件" : "events"}</span>
      </div>
      <details class="appendix${isForensic ? "" : " print-hide"}"${isForensic ? " open" : ""}>
        <summary>${zh ? "脱敏报文抓包明细（点击展开）" : "Redacted Wire Exchanges (click to expand)"} (${wires.length})</summary>
        <div style="margin-top:10px">${wireHtml || `<div class="muted">${zh ? "未嵌入抓包报文。" : "No wire exchanges embedded."}</div>`}</div>
      </details>
      <details class="appendix${isForensic ? "" : " print-hide"}" style="margin-top:10px"${isForensic ? " open" : ""}>
        <summary>${zh ? "运行事件时间线（点击展开）" : "Execution Timeline (click to expand)"} (${events.length})</summary>
        <div class="table-wrap" style="margin-top:10px"><table><thead><tr><th>${zh ? "序号" : "Seq"}</th><th>${zh ? "时间" : "Time"}</th><th>${zh ? "事件类型" : "Type"}</th><th>${zh ? "摘要" : "Payload"}</th></tr></thead><tbody>${eventRowsHtml || `<tr><td colspan="4" class="muted">${zh ? "无时间线记录。" : "No timeline events recorded."}</td></tr>`}</tbody></table></div>
      </details>
      <p class="muted" style="margin:10px 0 0">${zh ? "注：商务简报与极简公文模板在打印 PDF 时默认折叠原始抓包报文以保持排版精简；如需打印完整取证明细请切换至「深度取证」模板。" : "Note: Executive and Clean Print templates fold raw wire dumps for concise A4 PDFs; switch to Forensic template to print full evidence."}</p>
    </section>
  </div>

  <footer class="doc-footer">
    <span>${zh ? "本报告由 LLMCheck 自动生成，所有 API 密钥已在落盘与导出前完成脱敏处理。" : "Generated by LLMCheck. All API keys and credentials are redacted prior to storage and export."}</span>
    <span>${zh ? "适用于内部审计归档与供应商验收沟通" : "Confidential — Internal Audit & Vendor Verification"}</span>
  </footer>
</article>

<script>
(function(){
  var btns = document.querySelectorAll("[data-filter]");
  var rows = document.querySelectorAll("#cases-table tbody tr");
  btns.forEach(function(btn){
    btn.addEventListener("click", function(){
      var f = btn.getAttribute("data-filter");
      btns.forEach(function(b){ b.classList.toggle("btn-active", b === btn); });
      rows.forEach(function(r){
        var st = r.getAttribute("data-status") || "";
        var show = f === "all" || (f === "failed" ? (st === "failed" || st === "error") : st === f);
        r.style.display = show ? "" : "none";
      });
    });
  });
})();
</script>
</body>
</html>`;
}

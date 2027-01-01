import { hasFakeCache as isFakeCache } from "@llmcheck/protocols";
import { isRunActive, type RunDetail } from "@llmcheck/spec";
import { compatibilityTables } from "./compatibility-tables.ts";
import {
  localizeReportText,
  reportLayerLabel,
  reportRubricName,
  reportStatusLabel,
  reportVerdictLabel,
  type ReportLocale,
} from "./i18n.ts";

export function formatReportMarkdown(
  detail: RunDetail,
  locale: ReportLocale = "en",
): string {
  const s = detail.scorecard;
  const zh = locale === "zh";
  const rubricLabel = reportRubricName(
    detail.rubricId,
    detail.rubricId,
    locale,
  );
  const gateText = isRunActive(detail.status)
    ? zh
      ? "待评估"
      : "Pending"
    : detail.gatePassed
      ? zh
        ? "通过"
        : "PASS"
      : zh
        ? "未通过"
        : "FAIL";

  const lines: string[] = [
    zh
      ? `# LLMCheck 中转站审计与取证报告 — ${detail.targetName}`
      : `# LLMCheck Audit Report — ${detail.targetName}`,
    "",
    `- **${zh ? "报告编号" : "Run ID"}**: \`${detail.id}\``,
    ...(detail.testSetName
      ? [
          `- **${zh ? "自定义测试集" : "Custom TestSet"}**: \`${detail.testSetName}@v${detail.testSetVersion ?? 1}\`${detail.evaluation ? ` | **${zh ? "达标结论" : "Verdict"}**: **${detail.evaluation.verdictLabel} (${detail.evaluation.ruleResults.some((r) => r.status !== "skipped" && r.severity !== "info") ? (zh ? `规则达标分 ${detail.evaluation.customScore}/100` : `Rule Score ${detail.evaluation.customScore}/100`) : `${detail.evaluation.customScore}/100`})**` : ""}`,
        ]
      : []),
    `- **${zh ? "任务状态" : "Status"}**: \`${reportStatusLabel(detail.status, locale)}\` | **${zh ? "基础评分卡 / 评级" : "Scorecard / Grade"}**: **${s.grade} (${s.overall}/100)** | **${zh ? "质量门禁" : "Gate"}**: ${gateText}`,
    ...(detail.errorMessage
      ? [
          `- **${zh ? "中止/异常原因" : "Termination Reason"}**: ${detail.errorMessage.replace(/[\r\n]+/g, " ")}${detail.status !== "completed" && detail.cases.length < detail.caseTotal ? ` (${detail.cases.length}/${detail.caseTotal} ${zh ? "已执行" : "executed"})` : ""}`,
        ]
      : []),
    `- **${zh ? "评分标准" : "Standard Rubric"}**: ${rubricLabel} (\`${detail.rubricId}@${detail.rubricVersion}\`) | **${zh ? "抓包模式" : "Trace Mode"}**: ${reportStatusLabel(detail.traceMode, locale)} | **${zh ? "波动用例" : "Flaky Cases"}**: ${detail.caseFlaky}`,
    `- **${zh ? "被测模型" : "Models"}**: ${detail.models.join(", ")}`,
    `- **${zh ? "测试协议" : "Protocols"}**: ${detail.protocols.join(", ")}`,
    `- **${zh ? "估算费用" : "Estimated Cost"}**: \\$${detail.estimatedCostUsd.toFixed(4)} / \\$${detail.budgetLimitUsd.toFixed(2)} (${detail.totalInputTokens} ${zh ? "总输入" : "total in"} / ${detail.totalOutputTokens} ${zh ? "总输出" : "total out"} tokens${detail.economics?.judgeCostUsd || detail.economics?.judgeInputTokens || detail.economics?.judgeOutputTokens ? `, ${zh ? "含裁判" : "incl. judge"}` : ""}${detail.economics?.judgeCostUsd ? ` | ${zh ? "目标" : "target"} \\$${detail.economics.targetCostUsd.toFixed(4)} + ${zh ? "裁判" : "judge"} \\$${detail.economics.judgeCostUsd.toFixed(4)}` : ""}${detail.economics?.pricingMultiplier ? ` | ${detail.economics.pricingMultiplier}x` : ""})`,
    "",
    zh ? "## 多维评分卡" : "## Four-Dimension Scorecard",
    "",
    zh
      ? "| 评估维度 | 得分 | 通过 / 总测试 |"
      : "| Dimension | Score | Passed / Tested |",
    "| :--- | :---: | :---: |",
    `| ${zh ? "稳定性" : "Stability"} | ${s.stability.testedCount > 0 ? s.stability.score : "—"} | ${s.stability.passedCount}/${s.stability.testedCount} |`,
    `| ${zh ? "协议与流式合规" : "Protocol Compliance"} | ${s.protocolCompliance.testedCount > 0 ? s.protocolCompliance.score : "—"} | ${s.protocolCompliance.passedCount}/${s.protocolCompliance.testedCount} |`,
    `| ${zh ? "计费与缓存完整性" : "Billing & Cache Integrity"} | ${s.billingIntegrity.testedCount > 0 ? s.billingIntegrity.score : "—"} | ${s.billingIntegrity.passedCount}/${s.billingIntegrity.testedCount} |`,
    `| ${zh ? "模型真伪校验" : "Model Authenticity"} | ${s.modelAuthenticity.testedCount > 0 ? s.modelAuthenticity.score : "—"} | ${s.modelAuthenticity.passedCount}/${s.modelAuthenticity.testedCount} |`,
    ...(s.modelQuality && s.modelQuality.testedCount > 0
      ? [
          `| ${zh ? "模型能力评测" : "Model Quality & Capability"} | ${s.modelQuality.score} | ${s.modelQuality.passedCount}/${s.modelQuality.testedCount} |`,
        ]
      : []),
    ...(s.safetyAlignment && s.safetyAlignment.testedCount > 0
      ? [
          `| ${zh ? "安全与对齐" : "Safety & Alignment"} | ${s.safetyAlignment.score} | ${s.safetyAlignment.passedCount}/${s.safetyAlignment.testedCount} |`,
        ]
      : []),
    "",
  ];

  if (detail.evaluation && detail.evaluation.ruleResults.length > 0) {
    const ev = detail.evaluation;
    const hasEvaluatedRules = ev.ruleResults.some(
      (r) => r.status !== "skipped" && r.severity !== "info",
    );
    lines.push(
      zh ? "## 自定义测试集判定规则明细" : "## Custom TestSet Evaluation Rules",
      "",
      `- **${zh ? "结论" : "Verdict"}**: **${ev.verdictLabel}** (${hasEvaluatedRules ? (zh ? `规则达标分 ${ev.customScore}/100` : `Rule Score ${ev.customScore}/100`) : `${ev.customScore}/100`}) — ${ev.summary}`,
      ...(ev.baselineName
        ? [`- **${zh ? "对比基线" : "Baseline"}**: \`${ev.baselineName}\``]
        : []),
      "",
      zh
        ? "| 规则 | 指标字段 | 观测值 | 目标 | 基线偏差 | 结果 |"
        : "| Rule | Field | Observed | Target | Baseline Delta | Status |",
      "| :--- | :--- | :---: | :---: | :---: | :---: |",
      ...ev.ruleResults.map((r) => {
        const obs =
          r.observedValue !== undefined && r.observedValue !== null
            ? String(r.observedValue)
            : "—";
        const tgt =
          r.target !== undefined
            ? `${r.op} ${typeof r.target === "string" ? r.target : JSON.stringify(r.target)}`
            : r.op;
        const base =
          r.baselineValue !== undefined
            ? `${r.baselineDelta !== undefined && r.baselineDelta >= 0 ? "+" : ""}${r.baselineDelta ?? 0}`
            : "—";
        const st =
          r.status === "pass"
            ? "PASS"
            : r.status === "warn"
              ? "WARN"
              : r.status === "info"
                ? "INFO"
                : r.status === "skipped"
                  ? "SKIP"
                  : "FAIL";
        return `| ${r.label.replaceAll("|", "\\|")} | \`${r.field}\` | ${obs} | ${tgt.replaceAll("|", "\\|")} | ${base} | **${st}** |`;
      }),
      "",
    );
  }

  for (const table of compatibilityTables(detail.cases, detail.protocols)) {
    lines.push(
      `## ${table.title}`,
      "",
      table.note,
      "",
      `| ${table.headers.join(" | ")} |`,
      `|${" --- |".repeat(table.headers.length)}`,
      ...table.rows.map(
        (row) =>
          `| ${row
            .map((cell) => cell.replaceAll("|", "\\|").replace(/[\r\n]+/g, " "))
            .join(" | ")} |`,
      ),
      "",
    );
  }

  if (
    (detail.ttftDistribution && detail.ttftDistribution.count > 0) ||
    detail.economics
  ) {
    lines.push(
      zh
        ? "## 延迟分布、KV 缓存与成本效益"
        : "## Latency, KV Cache & Economics",
      "",
    );
    if (detail.ttftDistribution && detail.ttftDistribution.count > 0) {
      const d = detail.ttftDistribution;
      lines.push(
        `- **${zh ? "首字延迟 TTFT 分布" : "TTFT Distribution"}** (n=${d.count}): min=${d.minMs ?? "-"}ms | P50=${d.p50Ms ?? "-"}ms | P90=${d.p90Ms ?? "-"}ms | P95=${d.p95Ms ?? "-"}ms | P99=${d.p99Ms ?? "-"}ms | max=${d.maxMs ?? "-"}ms | stddev=${d.stddevMs ?? "-"}ms`,
      );
    }
    if (detail.ttfcDistribution && detail.ttfcDistribution.count > 0) {
      const c = detail.ttfcDistribution;
      lines.push(
        `- **${zh ? "首可见正文延迟 TTFC 分布" : "TTFC Distribution"}** (n=${c.count}): P50=${c.p50Ms ?? "-"}ms | P95=${c.p95Ms ?? "-"}ms | max=${c.maxMs ?? "-"}ms`,
      );
    }
    if (detail.economics) {
      const e = detail.economics;
      const tps = (value?: number) =>
        value === undefined ? "—" : `${value} tok/s`;
      const hitRate =
        e.cacheHitRatePct === undefined
          ? "—"
          : `${e.cacheHitRatePct.toFixed(1)}%`;
      const savings =
        e.cacheSavingsPct === undefined ? "—" : `${e.cacheSavingsPct}%`;
      const hasFakeCache = detail.cases.some(isFakeCache);
      lines.push(
        [
          zh
            ? `- **成本与吞吐**：有效输出单价 \\$${e.effectiveUsdPer1MOutput ?? "—"}/百万 token`
            : `- **Economics**: Effective \\$${e.effectiveUsdPer1MOutput ?? "—"}/1M output tok`,
          `${zh ? "平均解码速度" : "Avg Decode TPS"}=${tps(e.avgDecodeTps)}`,
          `${zh ? "平均端到端吞吐" : "Avg E2E TPS"}=${tps(e.avgE2eTps)}`,
          `Prefill=${tps(e.avgPrefillTps)}`,
          `TPOT=${e.avgTpotMs === undefined ? "—" : `${e.avgTpotMs}ms/tok`}`,
          `TPS/\\$=${e.tpsPerUsd ?? "—"}`,
        ].join(" | "),
        zh
          ? `- **KV 缓存效率**：有效命中率 ${hitRate}${hasFakeCache ? "（含疑似伪缓存）" : ""} | 缓存上报读 ${e.totalCacheReadTokens?.toLocaleString() ?? "—"} | 缓存写入 ${e.totalCacheCreationTokens?.toLocaleString() ?? "—"} | 估算缓存节省 ${savings}${e.cacheSpeedupRatio ? ` | 冷热加速 ${e.cacheSpeedupRatio}x` : ""}`
          : `- **KV Cache**: Effective Hit Rate=${hitRate}${hasFakeCache ? " (suspected fake cache)" : ""} | Reported Cache Read=${e.totalCacheReadTokens?.toLocaleString() ?? "—"} | Cache Write=${e.totalCacheCreationTokens?.toLocaleString() ?? "—"} | Cache Savings=${savings}${e.cacheSpeedupRatio ? ` | Speedup=${e.cacheSpeedupRatio}x` : ""}`,
      );
      if (e.localEstimatedCostUsd || e.fallbackPricingModels?.length) {
        const notes: string[] = [];
        if (e.localEstimatedCostUsd) {
          notes.push(
            zh
              ? `含本地兜底估算 \\$${e.localEstimatedCostUsd.toFixed(4)}（上游未返回 usage）`
              : `includes \\$${e.localEstimatedCostUsd.toFixed(4)} local fallback estimate (missing upstream usage)`,
          );
        }
        if (e.fallbackPricingModels?.length) {
          notes.push(
            zh
              ? `未命中价格表回落默认价：${e.fallbackPricingModels.join(", ")}`
              : `fallback default pricing used for: ${e.fallbackPricingModels.join(", ")}`,
          );
        }
        lines.push(
          `- **${zh ? "计费说明" : "Pricing Notes"}**：${notes.join(" | ")}`,
        );
      }
    }
    lines.push("");
  }

  const allDiagnostics = detail.cases.flatMap((c) =>
    (c.diagnostics ?? []).map((d) => ({ caseId: c.caseId, diag: d })),
  );
  if (allDiagnostics.length > 0) {
    lines.push(
      zh ? "## 失败根因归属" : "## Error Root-Cause Attribution",
      "",
      zh
        ? "| 用例 | 阶段 | 分类 | 责任方 | 原因 | 修复建议 |"
        : "| Case | Stage | Category | Owner | Why | Remediation |",
      "| :--- | :--- | :--- | :--- | :--- | :--- |",
    );
    for (const { caseId, diag } of allDiagnostics.slice(0, 20)) {
      lines.push(
        `| \`${caseId}\` | \`${diag.stage}\` | \`${diag.category}\` | \`${diag.owner}\` | ${diag.why.replace(/\|/g, "/")} | ${diag.remediation.replace(/\|/g, "/")} |`,
      );
    }
    lines.push("");
  }

  if (detail.fingerprintReports.length > 0) {
    lines.push(
      zh ? "## 模型真伪取证详情" : "## Model Authenticity Forensics",
      "",
    );
    for (const fp of detail.fingerprintReports) {
      lines.push(
        `### ${fp.claimedModel} (\`${fp.protocol}\`) — **${reportVerdictLabel(fp.verdict, locale)}** (${fp.authenticityScore}/100, ${zh ? "置信度" : "conf"} ${(fp.confidence * 100).toFixed(0)}%)`,
      );
      if (fp.flags.length > 0) {
        lines.push(
          `- **${zh ? "异常标记" : "Flags"}**: ${fp.flags.join(", ")}`,
        );
      }
      if (fp.statisticalSummary?.sequenceBankSource) {
        lines.push(
          `- **${zh ? "序列指纹参考库" : "Sequence Bank"}**: \`${fp.statisticalSummary.sequenceBankSource}\``,
        );
      }
      if (fp.topCandidates.length > 0) {
        lines.push(
          `- **${zh ? "最接近候选模型" : "Top Candidate Matches"}**: ${fp.topCandidates
            .slice(0, 5)
            .map((c) => {
              const prob = `${((c.posteriorProbability ?? c.similarity) * 100).toFixed(1)}%`;
              const detailStr =
                c.engineScores?.sequence !== undefined
                  ? `seq=${(c.engineScores.sequence * 100).toFixed(0)}%, JSD=${c.jsdDistance}`
                  : `JSD=${c.jsdDistance}`;
              return `${c.modelId} (${prob}, ${detailStr})`;
            })
            .join(", ")}`,
        );
      }
      for (const layer of fp.layers) {
        lines.push(
          `- \`${reportLayerLabel(layer.layer, locale)}\` [${reportStatusLabel(layer.status, locale)}]: ${layer.summary}`,
        );
      }
      lines.push("");
    }
  }

  lines.push(
    zh ? "## 测试用例明细" : "## Case Results",
    "",
    zh
      ? "| 规则 | 用例 | 协议 | 驱动 | 状态 | 尝试 | 耗时 | TTFT | 解码 / 端到端 (tok/s) |"
      : "| Rule | Case | Protocol | Driver | Status | Attempts | Duration | TTFT | Decode / E2E (tok/s) |",
    "| :--- | :--- | :--- | :--- | :---: | :---: | ---: | ---: | ---: |",
  );
  for (const c of detail.cases) {
    const ttft = c.ttftMs ?? c.waterfall?.ttftMs;
    lines.push(
      `| \`${c.ruleId ?? "-"}\` | ${localizeReportText(c.title, locale)} | \`${c.protocol}\` | \`${c.driver}\` | ${reportStatusLabel(c.status, locale)} | ${c.attempts ?? 1} | ${Math.round(c.durationMs)}ms | ${ttft !== undefined ? `${Math.round(ttft)}ms` : "-"} | ${c.waterfall?.decodeTps ?? c.tps ?? "—"} / ${c.waterfall?.e2eTps ?? "—"} |`,
    );
  }
  lines.push("");

  const failedWithCurl = detail.cases.filter(
    (c) =>
      (c.status === "failed" || c.status === "error" || c.status === "flaky") &&
      c.reproCurl,
  );
  if (failedWithCurl.length > 0) {
    lines.push(
      zh ? "## 脱敏复现命令" : "## Redacted Reproduction Commands",
      "",
    );
    for (const c of failedWithCurl.slice(0, 8)) {
      lines.push(
        `### \`${c.caseId}\` (${reportStatusLabel(c.status, locale)})`,
      );
      lines.push("```bash");
      lines.push(c.reproCurl!);
      lines.push("```", "");
    }
  }

  return lines.join("\n");
}

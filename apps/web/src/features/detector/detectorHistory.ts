import type { SequenceDetectorAnalysis } from "@llmcheck/spec";
import {
  formatAbilityTitle,
  formatDateTime,
  formatProtocolLabel,
  formatSequenceProtocol,
  formatStatus,
  formatVerdict,
  localizeAbilitySummary,
  localizeDetectorEvidence,
  type Locale,
} from "../../shared/i18n/index.tsx";
import { downloadTextFile } from "../../shared/utils/download.ts";
import {
  escapeReportHtml,
  FORMAL_REPORT_CSS,
} from "../../shared/utils/reportStyles.ts";

export const DETECTOR_HISTORY_KEY = "llmcheck_detector_history_v1";
const MAX_HISTORY_ITEMS = 30;

export interface DetectorHistoryItem {
  id: string;
  createdAt: string;
  mode: "api" | "manual";
  endpointLabel: string;
  protocol?: string;
  claimedModel: string;
  analysis: SequenceDetectorAnalysis;
}

export interface DetectorReportInput {
  id?: string;
  createdAt: string;
  mode: "api" | "manual";
  endpointLabel?: string;
  protocol?: string;
  claimedModel?: string;
  analysis: SequenceDetectorAnalysis;
}

export function loadDetectorHistory(): DetectorHistoryItem[] {
  try {
    const raw = localStorage.getItem(DETECTOR_HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is DetectorHistoryItem =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as DetectorHistoryItem).id === "string" &&
        Boolean((item as DetectorHistoryItem).analysis),
    );
  } catch {
    return [];
  }
}

export function saveDetectorHistory(
  items: readonly DetectorHistoryItem[],
): void {
  try {
    localStorage.setItem(
      DETECTOR_HISTORY_KEY,
      JSON.stringify(items.slice(0, MAX_HISTORY_ITEMS)),
    );
  } catch {
    // ignore storage quota errors
  }
}

export function appendDetectorHistory(
  prev: readonly DetectorHistoryItem[],
  entry: Omit<DetectorHistoryItem, "id" | "createdAt">,
): DetectorHistoryItem[] {
  const item: DetectorHistoryItem = {
    ...entry,
    id: `det_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    createdAt: new Date().toISOString(),
  };
  const next = [item, ...prev].slice(0, MAX_HISTORY_ITEMS);
  saveDetectorHistory(next);
  return next;
}

function safeFileSlug(raw: string): string {
  return (
    raw
      .trim()
      .replace(/[^a-zA-Z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "model"
  );
}

function verdictTone(
  analysis: SequenceDetectorAnalysis,
): "ok" | "warn" | "fail" {
  if (analysis.decision === "out_of_bank") return "warn";
  if (
    analysis.verdict === "verified_genuine" ||
    analysis.verdict === "likely_genuine"
  ) {
    return "ok";
  }
  if (analysis.verdict === "confirmed_tampered_or_substituted") {
    return "fail";
  }
  return "warn";
}

function buildExecutiveVerdictSummary(
  analysis: SequenceDetectorAnalysis,
  claimed: string,
  locale: Locale,
): string {
  const zh = locale === "zh";
  const top1 = analysis.primaryCandidates[0];
  const hit = top1?.modelId;
  const hitPct =
    top1 != null
      ? `${((top1.probability ?? top1.similarity) * 100).toFixed(1)}%`
      : "";
  if (analysis.decision === "out_of_bank" && hit) {
    return zh
      ? `宣称模型 "${claimed}" 尚未收录在当前 ${analysis.coverage.bankModelCount} 个模型指纹库中；实测底层序列指纹最接近 "${hit}"（匹配度 ${hitPct}），建议在「指纹库」页面录入官方样本后复测。`
      : `Claimed model "${claimed}" is not yet enrolled in the ${analysis.coverage.bankModelCount}-model bank; closest observed sequence match is "${hit}" (${hitPct}).`;
  }
  if (
    (analysis.verdict === "confirmed_tampered_or_substituted" ||
      analysis.verdict === "suspicious") &&
    hit
  ) {
    return zh
      ? `宣称模型为 "${claimed}"，但实测序列指纹最接近 "${hit}"（匹配度 ${hitPct}），存在显著的模型替换或降级特征。`
      : `Claimed "${claimed}", but sequence fingerprint aligns closest with "${hit}" (${hitPct}), indicating likely model substitution or downgrade.`;
  }
  if (
    (analysis.verdict === "verified_genuine" ||
      analysis.verdict === "likely_genuine") &&
    hit
  ) {
    return zh
      ? `实测序列指纹与参考模型 "${hit}" 高度一致（匹配度 ${hitPct}），未检测到替换、降级或脚本伪造特征。`
      : `Observed sequence fingerprint aligns closely with "${hit}" (${hitPct}) with no substitution or spoofing signals detected.`;
  }
  if (hit) {
    return zh
      ? `当前最接近参考模型 "${hit}"（匹配度 ${hitPct}），置信度尚不足以下达最终定论，建议补充探针轮次或切换多语种高精度协议复核。`
      : `Closest reference model is "${hit}" (${hitPct}); run additional probe rounds or multilingual precision mode for higher confidence.`;
  }
  return zh
    ? "未能从上游回复中提取足够的有效数字序列，请核查接口连通性或模型输出内容。"
    : "Not enough valid integer sequences were extracted; inspect endpoint health and raw probe outputs.";
}

export function buildDetectorMarkdownReport(
  item: DetectorReportInput,
  locale: Locale,
): string {
  const { analysis } = item;
  const zh = locale === "zh";
  const top = analysis.primaryCandidates.slice(0, 5);
  const claimed = item.claimedModel || analysis.claimedModel || "—";
  const verdictLabel =
    analysis.decision === "out_of_bank"
      ? zh
        ? "参考库外模型（未录入）"
        : "Model Not in Reference Bank"
      : formatVerdict(analysis.verdict, locale);

  const lines: string[] = [
    zh
      ? `# LLMCheck 模型真伪检测报告 — ${claimed}`
      : `# LLMCheck Model Authenticity Report — ${claimed}`,
    "",
    `- **${zh ? "检测时间" : "Timestamp"}**: ${formatDateTime(item.createdAt, locale)}`,
    `- **${zh ? "检测方式" : "Mode"}**: ${item.mode === "api" ? (zh ? "API 快速检测" : "API Quick Detect") : zh ? "免 Key 离线盲测" : "Keyless Offline Blind-Test"}`,
    ...(item.endpointLabel
      ? [`- **${zh ? "测试目标" : "Endpoint"}**: ${item.endpointLabel}`]
      : []),
    ...(item.protocol
      ? [
          `- **${zh ? "接口协议" : "Protocol"}**: ${formatProtocolLabel(item.protocol, locale)}`,
        ]
      : []),
    `- **${zh ? "宣称模型" : "Claimed Model"}**: \`${claimed}\``,
    `- **${zh ? "探针协议" : "Challenge Protocol"}**: ${formatSequenceProtocol(analysis.protocol, locale)}`,
    `- **${zh ? "判定结论" : "Verdict"}**: **${verdictLabel}**（${formatStatus(analysis.decision, locale)}，${zh ? "置信度" : "confidence"} ${(analysis.confidence * 100).toFixed(0)}%）`,
    `- **${zh ? "有效回复" : "Valid Replies"}**: ${analysis.usedOutputs}/${analysis.diagnostics.length}（${zh ? "首选分差" : "margin"} ${analysis.topMargin ?? "—"}）`,
    `- **${zh ? "参考指纹库" : "Reference Bank"}**: ${formatStatus(analysis.coverage.bankSource, locale)}（${analysis.coverage.bankModelCount} ${zh ? "个模型" : "models"}）`,
    "",
    zh ? "## 执行结论" : "## Executive Summary",
    "",
    buildExecutiveVerdictSummary(analysis, claimed, locale),
    "",
    zh ? "## 候选模型匹配排名 (Top 5)" : "## Top Candidate Matches",
    "",
    zh
      ? "| 排名 | 候选模型 | 家族 | 主分 | 闭集概率 | 相对相似度 | 副库排名 |"
      : "| # | Candidate | Family | Score | Closed-Set P | Relative Sim | Supplemental |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...top.map((c, idx) => {
      const supp =
        analysis.supplementalCandidates.findIndex(
          (s) => s.modelId === c.modelId,
        ) + 1;
      return `| ${idx + 1} | \`${c.modelId}\` | ${c.familyName} | ${c.score.toFixed(3)} | ${c.probability != null ? `${(c.probability * 100).toFixed(1)}%` : "—"} | ${(c.similarity * 100).toFixed(1)}% | ${supp > 0 ? `#${supp}` : "—"} |`;
    }),
    "",
    zh ? "## 逐轮探针诊断" : "## Per-Probe Diagnostics",
    "",
    ...analysis.diagnostics.map((d) =>
      zh
        ? `- 探针 #${d.index + 1}：${d.accepted ? "通过" : "未通过"}（已解析 ${d.parsedNumbers}/${d.expectedCount} 个整数，最低要求 ${d.minimumNumbers} 个，报文格式：${formatStatus(d.unwrappedFormat ?? "plain", locale)}）`
        : `- Probe #${d.index + 1}: ${d.accepted ? "PASS" : "REJECT"} (${d.parsedNumbers}/${d.expectedCount} ints, min ${d.minimumNumbers}, format=${d.unwrappedFormat ?? "plain"})`,
    ),
  ];

  if (analysis.abilityQuickCheck) {
    lines.push(
      "",
      zh ? "## 并发能力快检" : "## Companion Quick Ability Check",
      "",
      ...analysis.abilityQuickCheck.items.map(
        (it) =>
          `- [${it.passed ? "x" : " "}] **${formatAbilityTitle(it.title, locale)}**：${localizeAbilitySummary(it.summary, locale)}`,
      ),
    );
  }

  if (analysis.evidence.length > 0) {
    lines.push(
      "",
      zh ? "## 技术证据明细" : "## Technical Evidence",
      "",
      ...analysis.evidence.map(
        (e) => `- ${localizeDetectorEvidence(e, locale)}`,
      ),
    );
  }

  return `${lines.join("\n")}\n`;
}

/**
 * Generates a formal, print-ready executive A4 HTML authenticity report matching
 * LLMCheck's formal audit report visual system.
 */
export function buildDetectorHtmlReport(
  item: DetectorReportInput,
  locale: Locale,
  options?: { embedded?: boolean },
): string {
  const { analysis } = item;
  const zh = locale === "zh";
  const embedded = Boolean(options?.embedded);
  const claimed = item.claimedModel || analysis.claimedModel || "—";
  const top = analysis.primaryCandidates.slice(0, 8);
  const top1 = top[0];
  const tone = verdictTone(analysis);
  const isOutOfBank = analysis.decision === "out_of_bank";

  const verdictLabel = isOutOfBank
    ? zh
      ? "参考库外模型（未录入）"
      : "Model Not in Reference Bank"
    : formatVerdict(analysis.verdict, locale);

  const sealScore =
    isOutOfBank && top1?.probability != null
      ? `${(top1.probability * 100).toFixed(1)}%`
      : `${(analysis.confidence * 100).toFixed(0)}%`;

  const execSummary = buildExecutiveVerdictSummary(analysis, claimed, locale);
  const created = formatDateTime(item.createdAt, locale);
  const maxVal = Math.max(
    0.01,
    ...top.map((c) => c.probability ?? c.similarity),
  );

  const hasAbility = Boolean(analysis.abilityQuickCheck);
  const evidenceNum = hasAbility ? "05" : "04";

  const candidateRows = top
    .map((c, idx) => {
      const val = c.probability ?? c.similarity;
      const pct = (val * 100).toFixed(1);
      const barWidth = Math.max(4, Math.min(100, (val / maxVal) * 100));
      const supp =
        analysis.supplementalCandidates.findIndex(
          (s) => s.modelId === c.modelId,
        ) + 1;
      const barTone = idx === 0 ? "accent" : "muted";
      return `<tr>
        <td class="mono"><b>${idx + 1}</b></td>
        <td class="mono"><b>${escapeReportHtml(c.modelId)}</b></td>
        <td>${escapeReportHtml(c.familyName)}</td>
        <td class="mono">${c.score.toFixed(3)}</td>
        <td>
          <div class="rank-bar-inline">
            <div class="bar-track"><div class="bar-fill ${barTone}" style="width:${barWidth.toFixed(1)}%"></div></div>
            <span class="mono"><b>${pct}%</b></span>
          </div>
        </td>
        <td class="mono">${(c.similarity * 100).toFixed(1)}%</td>
        <td class="mono">${supp > 0 ? `#${supp}` : "—"}</td>
      </tr>`;
    })
    .join("");

  const probeRows = analysis.diagnostics
    .map(
      (d) => `<tr>
        <td class="mono">#${d.index + 1}</td>
        <td><span class="pill ${d.accepted ? "pass" : "fail"}">${d.accepted ? (zh ? "通过" : "PASS") : zh ? "未通过" : "REJECT"}</span></td>
        <td class="mono">${d.parsedNumbers} / ${d.expectedCount}</td>
        <td class="mono">${d.minimumNumbers}</td>
        <td>${escapeReportHtml(formatStatus(d.unwrappedFormat ?? "plain", locale))}</td>
      </tr>`,
    )
    .join("");

  const abilitySection = analysis.abilityQuickCheck
    ? `<section id="sec-ability" class="doc-section">
        <div class="sec-head">
          <h2 class="sec-title"><span class="sec-num">04</span>${zh ? "并发能力快检" : "Companion Quick Ability Check"}</h2>
          <span class="sec-hint mono">${analysis.abilityQuickCheck.passedCount}/${analysis.abilityQuickCheck.totalCount} (${Math.round(analysis.abilityQuickCheck.overallScore * 100)}%)</span>
        </div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>${zh ? "检测项" : "Check"}</th><th>${zh ? "结论" : "Result"}</th><th>${zh ? "评估摘要" : "Summary"}</th></tr></thead>
            <tbody>
              ${analysis.abilityQuickCheck.items
                .map(
                  (it) => `<tr>
                    <td><b>${escapeReportHtml(formatAbilityTitle(it.title, locale))}</b></td>
                    <td><span class="pill ${it.passed ? "pass" : "fail"}">${it.passed ? (zh ? "通过" : "PASS") : zh ? "未通过" : "FAIL"}</span></td>
                    <td>${escapeReportHtml(localizeAbilitySummary(it.summary, locale))}</td>
                  </tr>`,
                )
                .join("")}
            </tbody>
          </table>
        </div>
      </section>`
    : "";

  const shapeKv = analysis.sequenceShape
    ? `<div class="rubric-kv" style="margin-bottom:14px">
        <div><span>${zh ? "形态防伪门禁" : "Anti-Spoof Gate"}</span><strong>${analysis.sequenceShape.modelLike ? (zh ? "通过（符合语言模型分布）" : "PASS (LLM-like)") : zh ? "拦截（疑似脚本伪造）" : "REJECT (Non-LLM)"}</strong></div>
        <div><span>${zh ? "一阶自相关系数 (r1)" : "Autocorrelation (r1)"}</span><strong>${analysis.sequenceShape.autocorrelation}</strong></div>
        <div><span>${zh ? "小步长 / 邻近对占比" : "Small-Step / Nearby Share"}</span><strong>${analysis.sequenceShape.smallStepShare} / ${analysis.sequenceShape.nearbyPairShare}</strong></div>
      </div>`
    : "";

  const evidenceItems = analysis.evidence
    .map(
      (e) =>
        `<li>${escapeReportHtml(localizeDetectorEvidence(e, locale))}</li>`,
    )
    .join("");

  const titleText = zh
    ? `LLMCheck 模型真伪检测报告 — ${claimed}`
    : `LLMCheck Model Authenticity Report — ${claimed}`;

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
<body${embedded ? ' class="embedded"' : ""}>
<header class="report-toolbar no-print">
  <div class="toolbar-left">
    <span class="toolbar-brand"><span class="toolbar-dot"></span><span>${zh ? "LLMCheck 真伪取证报告" : "LLMCheck Authenticity Report"}</span></span>
    <nav class="toolbar-nav">
      <a href="#sec-verdict">${zh ? "执行结论" : "Verdict"}</a>
      <a href="#sec-candidates">${zh ? "候选排名" : "Candidates"}</a>
      <a href="#sec-probes">${zh ? "探针诊断" : "Probes"}</a>
      ${hasAbility ? `<a href="#sec-ability">${zh ? "能力快检" : "Ability"}</a>` : ""}
      <a href="#sec-evidence">${zh ? "技术证据" : "Evidence"}</a>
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
        <div class="cover-eyebrow">${zh ? "LLMCHECK 模型真伪与序列指纹鉴定报告" : "LLMCHECK MODEL AUTHENTICITY & SEQUENCE FINGERPRINT REPORT"}</div>
        <h1>${escapeReportHtml(claimed)} — ${zh ? "模型真伪检测报告" : "Authenticity Assessment"}</h1>
        <div class="cover-sub">${item.mode === "api" ? (zh ? "API 实时探针检测" : "Live API Probe") : zh ? "免 Key 离线盲测" : "Keyless Offline Blind-Test"} · ${escapeReportHtml(formatSequenceProtocol(analysis.protocol, locale))}</div>
      </div>
      <div class="grade-seal">
        <div class="grade-seal-label">${zh ? "鉴定结论" : "Assessment"}</div>
        <div class="grade-seal-val ${tone}" style="font-size:20px">${escapeReportHtml(verdictLabel)}</div>
        <div class="grade-seal-sub">${zh ? "置信度" : "Confidence"} ${escapeReportHtml(sealScore)}</div>
      </div>
    </div>
    <div class="cover-meta">
      <div><div class="meta-k">${zh ? "检测时间" : "Timestamp"}</div><div class="meta-v">${escapeReportHtml(created)}</div></div>
      <div><div class="meta-k">${zh ? "测试目标" : "Endpoint"}</div><div class="meta-v">${escapeReportHtml(item.endpointLabel || (zh ? "免 Key 离线盲测" : "Offline Blind-Test"))}</div></div>
      <div><div class="meta-k">${zh ? "接口协议" : "Protocol"}</div><div class="meta-v">${escapeReportHtml(item.protocol ? formatProtocolLabel(item.protocol, locale) : zh ? "离线文本/SSE" : "Offline Text/SSE")}</div></div>
      <div><div class="meta-k">${zh ? "参考指纹库" : "Reference Bank"}</div><div class="meta-v">${escapeReportHtml(formatStatus(analysis.coverage.bankSource, locale))} (${analysis.coverage.bankModelCount})</div></div>
    </div>
  </div>

  <div class="doc-body">
    <section id="sec-verdict" class="doc-section">
      <div class="sec-head"><h2 class="sec-title"><span class="sec-num">01</span>${zh ? "执行结论" : "Executive Verdict"}</h2></div>
      <div class="exec-callout ${tone}">
        <div class="exec-callout-title">${escapeReportHtml(verdictLabel)}</div>
        <p>${escapeReportHtml(execSummary)}</p>
      </div>
      <div class="kpi-grid">
        <div class="kpi-card"><div class="kpi-k">${zh ? "宣称模型" : "Claimed Model"}</div><div class="kpi-v mono" style="font-size:15px">${escapeReportHtml(claimed)}</div><div class="kpi-sub">${escapeReportHtml(formatStatus(analysis.decision, locale))}</div></div>
        <div class="kpi-card"><div class="kpi-k">${zh ? "首选匹配模型 (Top-1)" : "Top-1 Match"}</div><div class="kpi-v mono" style="font-size:15px">${escapeReportHtml(top1?.modelId ?? "—")}</div><div class="kpi-sub">${top1 ? `${((top1.probability ?? top1.similarity) * 100).toFixed(1)}% · ${escapeReportHtml(top1.familyName)}` : "—"}</div></div>
        <div class="kpi-card"><div class="kpi-k">${zh ? "有效探针回复" : "Valid Replies"}</div><div class="kpi-v">${analysis.usedOutputs}/${analysis.diagnostics.length}</div><div class="kpi-sub">${zh ? "首选分差" : "Margin"}: ${analysis.topMargin ?? "—"}</div></div>
        <div class="kpi-card"><div class="kpi-k">${zh ? "形态防伪门禁" : "Anti-Spoof Gate"}</div><div class="kpi-v" style="font-size:16px">${analysis.sequenceShape ? (analysis.sequenceShape.modelLike ? (zh ? "通过" : "PASS") : zh ? "拦截" : "REJECT") : "—"}</div><div class="kpi-sub">${analysis.probabilityScope === "reference-closed-set" ? (zh ? "闭集校准概率" : "Closed-set probability") : zh ? "相对相似度模式" : "Relative similarity"}</div></div>
      </div>
    </section>

    <section id="sec-candidates" class="doc-section">
      <div class="sec-head">
        <h2 class="sec-title"><span class="sec-num">02</span>${zh ? "候选模型匹配排名" : "Top Candidate Matches"}</h2>
        <span class="sec-hint">${analysis.probabilityScope === "reference-closed-set" ? (zh ? "闭集校准概率 + 副库交叉校验" : "Closed-set probability + supplemental ranker") : zh ? "相对相似度排序" : "Relative similarity ranking"}</span>
      </div>
      ${
        candidateRows
          ? `<div class="table-wrap"><table><thead><tr><th>${zh ? "排名" : "#"}</th><th>${zh ? "候选模型 ID" : "Candidate Model"}</th><th>${zh ? "模型家族" : "Family"}</th><th>${zh ? "主分" : "Score"}</th><th>${zh ? "闭集概率 / 匹配条" : "Probability / Match"}</th><th>${zh ? "相对相似度" : "Similarity"}</th><th>${zh ? "副库排名" : "Supp."}</th></tr></thead><tbody>${candidateRows}</tbody></table></div>`
          : `<div class="sub-panel muted">${zh ? "暂无有效候选匹配结果。" : "No candidate matches available."}</div>`
      }
    </section>

    <section id="sec-probes" class="doc-section">
      <div class="sec-head">
        <h2 class="sec-title"><span class="sec-num">03</span>${zh ? "逐轮探针解析诊断" : "Per-Probe Diagnostics"}</h2>
        <span class="sec-hint">${zh ? "整数序列提取与报文解包情况" : "Integer extraction and format unwrapping"}</span>
      </div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>${zh ? "轮次" : "Round"}</th><th>${zh ? "解析状态" : "Status"}</th><th>${zh ? "已解析 / 目标整数" : "Parsed / Expected"}</th><th>${zh ? "最低要求" : "Minimum"}</th><th>${zh ? "报文格式" : "Format"}</th></tr></thead>
          <tbody>${probeRows}</tbody>
        </table>
      </div>
    </section>

    ${abilitySection}

    <section id="sec-evidence" class="doc-section">
      <div class="sec-head">
        <h2 class="sec-title"><span class="sec-num">${evidenceNum}</span>${zh ? "技术证据与形态防伪明细" : "Technical Evidence & Shape Gate"}</h2>
        <span class="sec-hint">${analysis.evidence.length} ${zh ? "条证据" : "items"}</span>
      </div>
      ${shapeKv}
      <div class="sub-panel">
        ${
          evidenceItems
            ? `<ul class="evidence-list">${evidenceItems}</ul>`
            : `<div class="muted">${zh ? "无额外技术证据。" : "No additional technical evidence."}</div>`
        }
      </div>
    </section>
  </div>

  <footer class="doc-footer">
    <span>${zh ? "本报告由 LLMCheck 自动生成，不含任何 API 密钥或敏感凭据。" : "Generated by LLMCheck. Contains no API keys or sensitive credentials."}</span>
    <span>${zh ? "序列指纹参考库来源：lmfpd-data / ModelTrace (MIT)" : "Reference bank attribution: lmfpd-data / ModelTrace (MIT)"}</span>
  </footer>
</article>
</body>
</html>`;
}

export function buildDetectorReportSlug(item: DetectorReportInput): string {
  const slug = safeFileSlug(
    item.claimedModel || item.analysis.claimedModel || "detector",
  );
  const stamp = item.createdAt.slice(0, 19).replace(/[:T]/g, "-");
  return `llmcheck-detector-${slug}-${stamp}`;
}

export function exportDetectorReport(
  item: DetectorReportInput,
  format: "md" | "json" | "html",
  locale: Locale,
): { filename: string; bytes: number } {
  const base = buildDetectorReportSlug(item);
  if (format === "json") {
    const filename = `${base}.json`;
    const bytes = downloadTextFile(
      JSON.stringify(item, null, 2),
      filename,
      "application/json;charset=utf-8",
    );
    return { filename, bytes };
  }
  if (format === "html") {
    const filename = `${base}.html`;
    const bytes = downloadTextFile(
      buildDetectorHtmlReport(item, locale),
      filename,
      "text/html;charset=utf-8",
    );
    return { filename, bytes };
  }
  const filename = `${base}.md`;
  const bytes = downloadTextFile(
    buildDetectorMarkdownReport(item, locale),
    filename,
    "text/markdown;charset=utf-8",
  );
  return { filename, bytes };
}

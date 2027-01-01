import { hasFakeCache } from "@llmcheck/protocols";
import { classifyRunOutcome } from "@llmcheck/spec";
import type {
  CaseTrajectoryArtifact,
  RunDetail,
  RunEvent,
  WireExchange,
} from "@llmcheck/spec";
import { compatibilityTables } from "../compatibility-tables.ts";
import type { ReportLocale } from "../i18n.ts";
import { escapeXml } from "../junit.ts";
import { formatReportMarkdown } from "../markdown.ts";
import { HTML_REPORT_STYLES } from "./styles.ts";
import { HTML_REPORT_VIEWER_SCRIPT } from "./viewer-script.ts";

export interface HtmlForensicBundleExtras {
  readonly wires?: WireExchange[];
  readonly events?: RunEvent[];
  readonly artifacts?: CaseTrajectoryArtifact[];
  readonly locale?: ReportLocale;
}

export function safeJsonForHtmlScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/**
 * Self-contained, print-ready formal audit & forensic HTML report bundle.
 * Supports Chinese and English, in-report locale toggling, A4 print/PDF export,
 * and zero external CDN dependencies.
 */
export function formatReportHtml(
  detail: RunDetail,
  extras: HtmlForensicBundleExtras = {},
): string {
  const locale: ReportLocale = extras.locale ?? "en";
  const bundle = {
    locale,
    detail,
    outcome: classifyRunOutcome(detail),
    hasFakeCache: detail.cases.some(hasFakeCache),
    wires: extras.wires ?? [],
    events: extras.events ?? [],
    artifacts: extras.artifacts ?? [],
    tables: compatibilityTables(detail.cases, detail.protocols),
    markdown: formatReportMarkdown(detail, locale),
  };
  const payloadJson = safeJsonForHtmlScript(bundle);
  const titleText =
    locale === "zh"
      ? `LLMCheck 审计报告 — ${detail.targetName} (${detail.id})`
      : `LLMCheck Forensic Audit — ${detail.targetName} (${detail.id})`;

  return `<!doctype html>
<html lang="${locale === "zh" ? "zh-CN" : "en"}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<meta name="generator" content="LLMCheck Forensic Bundle" />
<title>${escapeXml(titleText)}</title>
<style>
${HTML_REPORT_STYLES}
</style>
</head>
<body>
<header class="report-toolbar no-print">
  <div class="toolbar-left">
    <span class="toolbar-brand"><span class="toolbar-dot"></span><span id="tb-brand">LLMCheck</span></span>
    <nav class="toolbar-nav">
      <a id="nav-exec" href="#sec-exec">Summary</a>
      <a id="nav-score" href="#sec-score">Scorecard</a>
      <a id="nav-auth" href="#sec-auth">Authenticity</a>
      <a id="nav-perf" href="#sec-perf">Performance</a>
      <a id="nav-cases" href="#sec-cases">Cases</a>
      <a id="nav-appendix" href="#sec-appendix">Appendix</a>
    </nav>
  </div>
  <div class="toolbar-actions">
    <button id="tb-zh" type="button" class="btn btn-sm" onclick="window.__setLocale('zh')">中文</button>
    <button id="tb-en" type="button" class="btn btn-sm" onclick="window.__setLocale('en')">EN</button>
    <button id="tb-print" type="button" class="btn btn-primary btn-sm" onclick="window.print()">Export PDF / Print</button>
  </div>
</header>

<article class="sheet">
  <div id="cover-root" class="cover"></div>
  <div class="doc-body">
    <section id="sec-exec" class="doc-section"></section>
    <section id="sec-score" class="doc-section"></section>
    <section id="sec-auth" class="doc-section"></section>
    <section id="sec-perf" class="doc-section"></section>
    <section id="sec-cases" class="doc-section"></section>
    <section id="sec-appendix" class="doc-section"></section>
  </div>
  <footer id="doc-footer" class="doc-footer"></footer>
</article>

<script>
const BUNDLE = ${payloadJson};
${HTML_REPORT_VIEWER_SCRIPT}
</script>
</body>
</html>`;
}

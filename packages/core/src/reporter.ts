export {
  computeScorecard,
  diffRunDetails,
  emptyScorecard,
  evaluateQualityGate,
  type QualityGateEvaluation,
  type QualityGateFailureCode,
} from "./scoring/scorecard.ts";
export {
  formatReportHtml,
  safeJsonForHtmlScript,
  type HtmlForensicBundleExtras,
} from "./reporting/html/bundle.ts";
export { escapeXml, formatReportJunitXml } from "./reporting/junit.ts";
export { formatReportMarkdown } from "./reporting/markdown.ts";

import type {
  CaseTrajectoryArtifact,
  ReportExportFormat,
  RunDetail,
  RunEvent,
  WireExchange,
} from "@llmcheck/spec";
import { formatReportHtml } from "./html/bundle.ts";
import type { ReportLocale } from "./i18n.ts";
import { formatReportJunitXml } from "./junit.ts";
import { formatReportMarkdown } from "./markdown.ts";

export type { ReportExportFormat } from "@llmcheck/spec";
export { normalizeReportLocale, type ReportLocale } from "./i18n.ts";

export interface ReportExportProvider {
  getWireExchanges(runId: string): WireExchange[];
  getRunEvents(runId: string): RunEvent[];
  listCaseArtifacts(runId: string): CaseTrajectoryArtifact[];
}

export interface ExportedReport {
  readonly content: string;
  readonly contentType: string;
  readonly extension: string;
}

export function exportRunReport(
  provider: ReportExportProvider,
  detail: RunDetail,
  format: ReportExportFormat,
  locale: ReportLocale = "en",
): ExportedReport {
  if (format === "md") {
    return {
      content: formatReportMarkdown(detail, locale),
      contentType: "text/markdown; charset=utf-8",
      extension: "md",
    };
  }
  if (format === "html") {
    return {
      content: formatReportHtml(detail, {
        wires: provider.getWireExchanges(detail.id),
        events: provider.getRunEvents(detail.id),
        artifacts: provider.listCaseArtifacts(detail.id),
        locale,
      }),
      contentType: "text/html; charset=utf-8",
      extension: "html",
    };
  }
  if (format === "junit") {
    return {
      content: formatReportJunitXml(detail),
      contentType: "application/xml; charset=utf-8",
      extension: "xml",
    };
  }
  return {
    content: JSON.stringify(detail, null, 2),
    contentType: "application/json; charset=utf-8",
    extension: "json",
  };
}

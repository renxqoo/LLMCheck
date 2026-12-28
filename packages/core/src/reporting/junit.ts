import type { RunDetail } from "@llmcheck/spec";

export function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function formatReportJunitXml(detail: RunDetail): string {
  const failures = detail.cases.filter(
    (c) => c.status === "failed" || c.status === "error",
  ).length;
  const skipped = detail.cases.filter((c) => c.status === "skipped").length;
  const totalTimeSec = (
    detail.cases.reduce((acc, c) => acc + c.durationMs, 0) / 1000
  ).toFixed(3);

  const testCasesXml = detail.cases
    .map((c) => {
      const time = (c.durationMs / 1000).toFixed(3);
      const attrs = `classname="${escapeXml(`${c.suiteId}.${c.protocol}.${c.driver}.${c.model}`)}" name="${escapeXml(c.caseId)}" time="${time}"`;
      if (c.status === "skipped") {
        return `    <testcase ${attrs}><skipped message="${escapeXml(c.error?.message ?? "Skipped")}" /></testcase>`;
      }
      if (c.status === "failed" || c.status === "error") {
        const failedDetails = c.assertions
          .filter((a) => !a.passed)
          .map((a) => `${a.name}: ${a.message}`)
          .join("\n");
        return `    <testcase ${attrs}><failure message="${escapeXml(c.error?.message ?? "Audit assertions failed")}">${escapeXml(failedDetails)}</failure></testcase>`;
      }
      return `    <testcase ${attrs} />`;
    })
    .join("\n");

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites name="LLMCheck" tests="${detail.cases.length}" failures="${failures}" skipped="${skipped}" time="${totalTimeSec}">`,
    `  <testsuite name="${escapeXml(detail.targetName)}" tests="${detail.cases.length}" failures="${failures}" skipped="${skipped}" time="${totalTimeSec}">`,
    testCasesXml,
    "  </testsuite>",
    "</testsuites>",
    "",
  ].join("\n");
}

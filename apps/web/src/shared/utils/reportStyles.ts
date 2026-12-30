/**
 * Shared formal executive audit publication styles for self-contained HTML
 * reports (both Run Audit Reports and Model Authenticity Reports).
 * Designed with light paper hierarchy, crisp tabular typography, and exact A4
 * print/PDF pagination rules.
 */
export const FORMAL_REPORT_CSS = String.raw`
  :root {
    --desk: #eef1f5;
    --paper: #ffffff;
    --cover: #0f172a;
    --cover-soft: #1e293b;
    --accent: #2563eb;
    --ink: #0f172a;
    --ink-2: #334155;
    --muted: #64748b;
    --border: #e2e8f0;
    --border-strong: #cbd5e1;
    --surface-tint: #f8fafc;
    --ok: #047857;
    --ok-bg: #ecfdf5;
    --ok-bd: #a7f3d0;
    --warn: #b45309;
    --warn-bg: #fffbeb;
    --warn-bd: #fde68a;
    --bad: #b91c1c;
    --bad-bg: #fef2f2;
    --bad-bd: #fecaca;
    --flaky: #6d28d9;
    --flaky-bg: #f5f3ff;
    --flaky-bd: #ddd6fe;
    --sans: "Inter", -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Segoe UI", system-ui, sans-serif;
    --mono: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  }

  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: var(--desk);
    color: var(--ink);
    font-family: var(--sans);
    font-size: 14px;
    line-height: 1.58;
    -webkit-font-smoothing: antialiased;
  }
  code, .mono { font-family: var(--mono); font-size: 0.88em; }
  b, strong { font-weight: 600; }

  /* Sticky Utility Toolbar (Hidden on Print / PDF) */
  .report-toolbar {
    position: sticky;
    top: 0;
    z-index: 40;
    background: rgba(255, 255, 255, 0.94);
    backdrop-filter: blur(10px);
    border-bottom: 1px solid var(--border);
    padding: 10px 24px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    flex-wrap: wrap;
  }
  body.embedded .toolbar-standalone-actions { display: none; }
  body.embedded .toolbar-brand { display: none; }
  body.embedded .report-toolbar { padding: 6px 20px; justify-content: center; }
  body.embedded .sheet { margin-top: 14px; }
  .toolbar-left { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; }
  .toolbar-brand { font-weight: 700; font-size: 13px; color: var(--ink); letter-spacing: -0.01em; display: inline-flex; align-items: center; gap: 8px; }
  .toolbar-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--accent); display: inline-block; }
  .toolbar-nav { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
  .toolbar-nav a { color: var(--muted); text-decoration: none; font-size: 12.5px; font-weight: 500; padding: 4px 9px; border-radius: 6px; }
  .toolbar-nav a:hover { color: var(--ink); background: var(--surface-tint); }
  .toolbar-actions { display: flex; align-items: center; gap: 8px; }

  .btn {
    display: inline-flex; align-items: center; gap: 6px;
    border: 1px solid var(--border-strong); background: var(--paper); color: var(--ink);
    border-radius: 8px; padding: 6px 12px; font-size: 12.5px; font-weight: 500; cursor: pointer;
    font-family: inherit;
  }
  .btn:hover { background: var(--surface-tint); border-color: var(--ink); }
  .btn-primary { background: var(--ink); border-color: var(--ink); color: #ffffff; }
  .btn-primary:hover { background: #1e293b; border-color: #1e293b; }
  .btn-sm { padding: 4px 9px; font-size: 12px; }
  .btn-active { background: var(--ink); color: #ffffff; border-color: var(--ink); }

  /* Executive Paper Sheet */
  .sheet {
    max-width: 980px;
    margin: 24px auto 48px;
    background: var(--paper);
    border: 1px solid var(--border);
    border-radius: 12px;
    box-shadow: 0 4px 24px rgba(15, 23, 42, 0.06);
    overflow: hidden;
  }

  /* Cover Banner */
  .cover {
    background: var(--cover);
    color: #f8fafc;
    padding: 32px 36px 26px;
    border-top: 4px solid var(--accent);
  }
  .cover-top { display: flex; align-items: flex-start; justify-content: space-between; gap: 24px; flex-wrap: wrap; }
  .cover-eyebrow { font-size: 11px; font-weight: 600; letter-spacing: 0.12em; text-transform: uppercase; color: #94a3b8; margin-bottom: 8px; }
  .cover h1 { margin: 0; font-size: 23px; font-weight: 700; letter-spacing: -0.02em; color: #ffffff; line-height: 1.28; }
  .cover-sub { margin: 6px 0 0; font-size: 13.5px; color: #cbd5e1; }

  .grade-seal {
    min-width: 156px;
    background: rgba(255, 255, 255, 0.06);
    border: 1px solid rgba(255, 255, 255, 0.16);
    border-radius: 10px;
    padding: 12px 16px;
    text-align: right;
  }
  .grade-seal-label { font-size: 11px; color: #94a3b8; text-transform: uppercase; letter-spacing: 0.06em; }
  .grade-seal-val { font-size: 26px; font-weight: 700; line-height: 1.2; margin-top: 2px; font-variant-numeric: tabular-nums; }
  .grade-seal-val.ok { color: #34d399; }
  .grade-seal-val.warn { color: #fbbf24; }
  .grade-seal-val.fail { color: #f87171; }
  .grade-seal-sub { font-size: 12px; color: #cbd5e1; margin-top: 4px; }

  .cover-meta {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 12px 18px;
    margin-top: 22px;
    padding-top: 18px;
    border-top: 1px solid rgba(255, 255, 255, 0.12);
  }
  .meta-k { font-size: 11px; color: #94a3b8; margin-bottom: 2px; }
  .meta-v { font-size: 12.5px; color: #f1f5f9; font-weight: 500; word-break: break-word; }

  /* Document Body & Numbered Sections */
  .doc-body { padding: 28px 36px 36px; display: flex; flex-direction: column; gap: 26px; }
  .doc-section { scroll-margin-top: 64px; }
  .sec-head {
    display: flex; align-items: baseline; justify-content: space-between; gap: 12px;
    padding-bottom: 8px;
    border-bottom: 1.5px solid var(--ink);
    margin-bottom: 16px;
  }
  .sec-title { margin: 0; font-size: 16px; font-weight: 700; letter-spacing: -0.015em; color: var(--ink); display: inline-flex; align-items: baseline; gap: 8px; }
  .sec-num { font-family: var(--mono); font-size: 12px; color: var(--accent); font-weight: 700; }
  .sec-hint { font-size: 12px; color: var(--muted); }

  /* Executive Callout */
  .exec-callout {
    border-radius: 10px;
    padding: 14px 18px;
    border-left: 4px solid var(--border-strong);
    background: var(--surface-tint);
    margin-bottom: 16px;
  }
  .exec-callout.ok { background: var(--ok-bg); border-left-color: var(--ok); }
  .exec-callout.warn { background: var(--warn-bg); border-left-color: var(--warn); }
  .exec-callout.fail { background: var(--bad-bg); border-left-color: var(--bad); }
  .exec-callout-title { font-size: 14.5px; font-weight: 700; margin-bottom: 4px; color: var(--ink); }
  .exec-callout.ok .exec-callout-title { color: var(--ok); }
  .exec-callout.warn .exec-callout-title { color: var(--warn); }
  .exec-callout.fail .exec-callout-title { color: var(--bad); }
  .exec-callout p { margin: 0; font-size: 13px; color: var(--ink-2); }

  /* KPI Grid */
  .kpi-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; }
  .kpi-card { background: var(--surface-tint); border: 1px solid var(--border); border-radius: 10px; padding: 12px 14px; break-inside: avoid; }
  .kpi-k { font-size: 11.5px; color: var(--muted); font-weight: 500; }
  .kpi-v { font-size: 19px; font-weight: 700; color: var(--ink); margin-top: 4px; font-variant-numeric: tabular-nums; letter-spacing: -0.02em; word-break: break-word; }
  .kpi-sub { font-size: 11.5px; color: var(--muted); margin-top: 3px; }

  /* Dimension Scorecard Bars & Candidate Rank Bars */
  .dim-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
  .dim-card { border: 1px solid var(--border); border-radius: 10px; padding: 12px 14px; background: var(--paper); break-inside: avoid; }
  .dim-row { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; flex-wrap: wrap; }
  .dim-name { font-size: 13px; font-weight: 600; color: var(--ink); }
  .dim-score { font-family: var(--mono); font-size: 14.5px; font-weight: 700; color: var(--ink); }
  .bar-track { width: 100%; height: 6px; border-radius: 999px; background: #e2e8f0; overflow: hidden; margin: 8px 0 6px; }
  .bar-fill { height: 100%; border-radius: 999px; background: var(--ink); }
  .bar-fill.ok { background: var(--ok); }
  .bar-fill.warn { background: var(--warn); }
  .bar-fill.fail { background: var(--bad); }
  .bar-fill.accent { background: var(--accent); }
  .bar-fill.muted { background: #64748b; }
  .dim-sub { font-size: 11.5px; color: var(--muted); }

  .rank-bar-inline { display: flex; align-items: center; gap: 8px; min-width: 120px; }
  .rank-bar-inline .bar-track { margin: 0; flex: 1; }

  /* Status Pills */
  .pill { display: inline-flex; align-items: center; padding: 2px 8px; border-radius: 999px; font-size: 11.5px; font-weight: 600; border: 1px solid var(--border); background: var(--surface-tint); color: var(--ink-2); white-space: nowrap; }
  .pill.pass { color: var(--ok); background: var(--ok-bg); border-color: var(--ok-bd); }
  .pill.fail { color: var(--bad); background: var(--bad-bg); border-color: var(--bad-bd); }
  .pill.warn { color: var(--warn); background: var(--warn-bg); border-color: var(--warn-bd); }
  .pill.flaky { color: var(--flaky); background: var(--flaky-bg); border-color: var(--flaky-bd); }

  /* Structured Tables */
  .table-wrap { width: 100%; overflow-x: auto; border: 1px solid var(--border); border-radius: 10px; }
  table { width: 100%; border-collapse: collapse; font-size: 12.5px; font-variant-numeric: tabular-nums; }
  thead { display: table-header-group; }
  th, td { padding: 9px 11px; border-bottom: 1px solid var(--border); text-align: left; vertical-align: top; }
  td { overflow-wrap: break-word; }
  th { background: var(--surface-tint); color: var(--muted); font-weight: 600; font-size: 11.5px; white-space: nowrap; }
  tbody tr:last-child td { border-bottom: none; }
  tr { break-inside: avoid; }
  .break-anywhere { overflow-wrap: anywhere; }
  .text-right { text-align: right; }

  /* Panels, Evidence List, Diagnostics, Waterfall & Heatmap */
  .sub-panel { border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; background: var(--paper); margin-bottom: 12px; break-inside: avoid; }
  .sub-panel:last-child { margin-bottom: 0; }
  .sub-panel h3 { margin: 0 0 8px; font-size: 14px; font-weight: 600; color: var(--ink); }
  .diag { background: var(--bad-bg); border: 1px solid var(--bad-bd); border-radius: 8px; padding: 8px 10px; margin-top: 6px; font-size: 12px; color: var(--ink-2); }
  .filters { display: flex; gap: 6px; margin-bottom: 12px; flex-wrap: wrap; align-items: center; }
  pre { background: var(--surface-tint); border: 1px solid var(--border); padding: 10px 12px; border-radius: 8px; overflow: auto; font-size: 11.5px; font-family: var(--mono); white-space: pre-wrap; word-break: break-word; color: var(--ink-2); margin: 8px 0 0; }
  .wf-bar { display: flex; height: 8px; border-radius: 999px; overflow: hidden; background: #e2e8f0; min-width: 110px; }
  .wf-ttfb { background: #94a3b8; }
  .wf-think { background: #3b82f6; }
  .wf-decode { background: #0f172a; }
  .hm-pass { text-align: center; font-weight: 700; background: var(--ok-bg); color: var(--ok); }
  .hm-miss { text-align: center; font-weight: 700; background: var(--bad-bg); color: var(--bad); }
  .muted { color: var(--muted); font-size: 12px; }

  .rubric-kv { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px 14px; margin-top: 10px; font-size: 12.5px; }
  .rubric-kv div { padding: 8px 10px; background: var(--surface-tint); border-radius: 8px; border: 1px solid var(--border); }
  .rubric-kv span { display: block; font-size: 11px; color: var(--muted); }
  .rubric-kv strong { font-family: var(--mono); color: var(--ink); }

  .evidence-list { margin: 0; padding-left: 18px; color: var(--ink-2); font-size: 13px; line-height: 1.7; }
  .evidence-list li { margin-bottom: 6px; }
  .evidence-list li:last-child { margin-bottom: 0; }

  details.appendix { border: 1px solid var(--border); border-radius: 10px; padding: 10px 14px; background: var(--surface-tint); }
  details.appendix summary { cursor: pointer; font-weight: 600; font-size: 13px; color: var(--ink); }

  .doc-footer {
    padding: 16px 36px;
    border-top: 1px solid var(--border);
    background: var(--surface-tint);
    font-size: 11.5px;
    color: var(--muted);
    display: flex;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
  }

  /* Embedded SVG Visuals inside Exported Report */
  .cover-seal-wrap {
    display: flex;
    align-items: center;
    gap: 14px;
    background: rgba(255, 255, 255, 0.06);
    border: 1px solid rgba(255, 255, 255, 0.16);
    border-radius: 12px;
    padding: 12px 16px;
  }
  .diag-list { display: flex; flex-direction: column; gap: 8px; margin-bottom: 16px; }
  .diag-card { border-radius: 8px; padding: 9px 12px; font-size: 12.5px; border: 1px solid var(--border); background: var(--surface-tint); color: var(--ink-2); }
  .diag-card.ok { background: var(--ok-bg); border-color: var(--ok-bd); color: var(--ok); }
  .diag-card.warn { background: var(--warn-bg); border-color: var(--warn-bd); color: var(--warn); }
  .diag-card.err { background: var(--bad-bg); border-color: var(--bad-bd); color: var(--bad); }

  .viz-report-grid { display: grid; grid-template-columns: 240px minmax(0, 1fr); gap: 16px; align-items: center; margin-bottom: 16px; padding: 14px 16px; border: 1px solid var(--border); border-radius: 10px; background: var(--surface-tint); break-inside: avoid; }
  .stacked-bar { display: flex; width: 100%; height: 9px; border-radius: 999px; overflow: hidden; background: #e2e8f0; gap: 2px; margin: 6px 0; }
  .sb-ok { background: #10b981; }
  .sb-warn { background: #f59e0b; }
  .sb-err { background: #ef4444; }
  .sb-flaky { background: #8b5cf6; }
  .sb-skip { background: #cbd5e1; }
  .sb-in { background: #64748b; }
  .sb-out { background: #0f172a; }

  /* Template Variant: Clean Print (Ink-saving White Paper Formal A4) */
  body.tpl-clean-print { background: #f3f4f6; }
  body.tpl-clean-print .cover {
    background: #ffffff;
    color: var(--ink);
    border-top: 4px solid var(--ink);
    border-bottom: 1.5px solid var(--ink);
  }
  body.tpl-clean-print .cover-eyebrow { color: var(--muted); }
  body.tpl-clean-print .cover h1 { color: var(--ink); }
  body.tpl-clean-print .cover-sub { color: var(--ink-2); }
  body.tpl-clean-print .cover-seal-wrap { background: var(--surface-tint); border-color: var(--border-strong); color: var(--ink); }
  body.tpl-clean-print .grade-seal-label { color: var(--muted); }
  body.tpl-clean-print .grade-seal-sub { color: var(--ink-2); }
  body.tpl-clean-print .grade-seal-val.ok { color: var(--ok); }
  body.tpl-clean-print .grade-seal-val.warn { color: var(--warn); }
  body.tpl-clean-print .grade-seal-val.fail { color: var(--bad); }
  body.tpl-clean-print .cover-meta { border-top-color: var(--border); }
  body.tpl-clean-print .meta-k { color: var(--muted); }
  body.tpl-clean-print .meta-v { color: var(--ink); }
  body.tpl-clean-print .sec-num { color: var(--ink); }

  /* Template Variant: Forensic (Technical Accent) */
  body.tpl-forensic .cover { border-top-color: #10b981; background: #0b1120; }
  body.tpl-forensic .sec-num { color: #047857; }

  @media (max-width: 768px) {
    .cover, .doc-body, .doc-footer { padding-left: 18px; padding-right: 18px; }
    .cover-meta, .kpi-grid, .dim-grid, .rubric-kv, .viz-report-grid { grid-template-columns: 1fr; }
  }

  @media print {
    @page { size: A4; margin: 14mm 12mm 16mm 12mm; }
    * { -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }
    html, body { background: #ffffff !important; font-size: 12px; }
    .no-print { display: none !important; }
    .sheet { max-width: none; margin: 0 !important; border: none; border-radius: 0; box-shadow: none; }
    .cover { padding: 20px 22px 16px; }
    .cover-meta, .kpi-grid { grid-template-columns: repeat(4, minmax(0, 1fr)) !important; }
    .rubric-kv { grid-template-columns: repeat(3, minmax(0, 1fr)) !important; }
    .dim-grid { grid-template-columns: repeat(2, minmax(0, 1fr)) !important; }
    .doc-body { padding: 16px 22px; gap: 16px; }
    .doc-footer { padding: 12px 22px; }
    .table-wrap { overflow: visible; }
    .doc-section { break-inside: auto; }
    .sec-head { break-after: avoid; page-break-after: avoid; }
    .kpi-card, .dim-card, .sub-panel, .exec-callout { break-inside: avoid; }
    .print-hide { display: none !important; }
  }
  .nowrap { white-space: nowrap; }
`.trim();

export function escapeReportHtml(value: unknown): string {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

import React, { useState } from "react";
import type { CaseResult, ErrorDiagnostic } from "@llmcheck/spec";
import { useI18n } from "../i18n/index.tsx";
import {
  buildIncidentTicketText,
  extractDiagnosticContextChips,
  getCategoryMeta,
  getOwnerMeta,
  localizeDiagnosticRemediation,
  localizeDiagnosticWhy,
  parseUpstreamErrorBody,
} from "../utils/errorDiagnostics.ts";
import { FailureStagePipeline } from "./Charts.tsx";
import { CopyButton } from "./CopyButton.tsx";
import { Icons } from "./Icons.tsx";

export interface ErrorDiagnosticCardProps {
  diagnostic: ErrorDiagnostic;
  caseItem?: CaseResult;
  targetName?: string;
  runId?: string;
  onJumpToWire?: (wireId: string, faultFrameSeq?: number) => void;
  onCopyError?: () => void;
}

/**
 * 3-Layer Progressive Error Diagnostic Card:
 * - Layer 1 (2-sec scan): Severity + HTTP/Error badge + Plain-language Category + Attribution Owner + Stage Locator
 * - Layer 2 (10-sec triage): Localized root cause + Parsed upstream JSON error (with Request ID) + Context/Rate-Limit chips + Remediation
 * - Layer 3 (1-click forensics): Jump to linked Wire/Frame + Copy redacted curl + Copy Vendor Incident Ticket + Raw evidence JSON
 */
export function ErrorDiagnosticCard({
  diagnostic,
  caseItem,
  targetName,
  runId,
  onJumpToWire,
  onCopyError,
}: ErrorDiagnosticCardProps) {
  const { locale, t } = useI18n();
  const [showRawEvidence, setShowRawEvidence] = useState(false);

  const catMeta = getCategoryMeta(diagnostic.category);
  const ownerMeta = getOwnerMeta(diagnostic.owner);
  const upstream = parseUpstreamErrorBody(diagnostic.evidence);
  const contextChips = extractDiagnosticContextChips(diagnostic, locale);
  const whyText = localizeDiagnosticWhy(diagnostic, locale);
  const fixText = localizeDiagnosticRemediation(diagnostic, locale);

  const hasRawEvidence =
    diagnostic.evidence && Object.keys(diagnostic.evidence).length > 0;
  const reproCurl = diagnostic.reproCurl ?? caseItem?.reproCurl;
  const linkedWireId = diagnostic.linkedWireId ?? caseItem?.wireIds?.[0];
  const severityCls =
    catMeta.severity === "critical"
      ? "sev-critical"
      : catMeta.severity === "warning"
        ? "sev-warning"
        : "sev-error";

  const ticketText = caseItem
    ? buildIncidentTicketText({
        targetName,
        runId,
        caseItem,
        diagnostic,
        locale,
      })
    : `${locale === "zh" ? catMeta.zhTitle : catMeta.enTitle} (${diagnostic.category})\n${whyText}\n${fixText}`;

  return (
    <div className={`err-diag-card ${severityCls}`}>
      {/* Layer 1: Human Verdict Header + Attribution Owner */}
      <div className="err-diag-head">
        <div className="err-diag-title-group">
          <span className={`err-sev-badge ${severityCls}`}>
            <Icons.ShieldAlert size={12} />
            <span>
              {catMeta.severity === "critical"
                ? t("严重故障", "Critical")
                : catMeta.severity === "warning"
                  ? t("警告", "Warning")
                  : t("失败", "Error")}
            </span>
          </span>
          {diagnostic.statusCode !== undefined && (
            <span className="err-http-pill mono">
              HTTP {diagnostic.statusCode}
              {upstream?.code ? ` · ${upstream.code}` : ""}
            </span>
          )}
          <strong className="err-diag-title">
            {locale === "zh" ? catMeta.zhTitle : catMeta.enTitle}
          </strong>
          <span className="err-cat-code mono">{diagnostic.category}</span>
        </div>

        <div
          className={`err-owner-badge owner-${ownerMeta.tone}`}
          title={
            locale === "zh" ? ownerMeta.zhActionSide : ownerMeta.enActionSide
          }
        >
          <span className="err-owner-label">
            {t("归属：", "Owner: ")}
            <strong>
              {locale === "zh" ? ownerMeta.zhLabel : ownerMeta.enLabel}
            </strong>
          </span>
        </div>
      </div>

      {/* Stage Locator Bar */}
      <div className="err-diag-stage-row">
        <span className="err-stage-kicker">{t("断点位置", "Failed At")}</span>
        <FailureStagePipeline stage={diagnostic.stage} locale={locale} />
      </div>

      {/* Layer 2: Root Cause + Parsed Upstream Error + Context Chips + Remediation */}
      <div className="err-diag-body">
        <p className="err-diag-why">{whyText}</p>

        {upstream && (
          <div className="err-upstream-box">
            <div className="err-upstream-head">
              <span className="err-upstream-kicker">
                {upstream.isHtml
                  ? t("拦截页面摘要 (WAF / HTML)", "Blocked HTML Response")
                  : t("上游原始报错", "Upstream Error Response")}
              </span>
              <div className="row row-wrap gap-xs">
                {upstream.type && (
                  <span className="pill mono text-xs">{upstream.type}</span>
                )}
                {upstream.param && (
                  <span className="pill mono text-xs">
                    param={upstream.param}
                  </span>
                )}
                {upstream.requestId && (
                  <CopyButton
                    text={upstream.requestId}
                    label={`ID: ${upstream.requestId.length > 22 ? `${upstream.requestId.slice(0, 18)}…` : upstream.requestId}`}
                    copiedLabel={t("已复制 ID", "Copied ID")}
                    className="btn btn-sm err-mini-copy mono"
                    iconSize={11}
                    onError={onCopyError}
                  />
                )}
              </div>
            </div>
            {upstream.message && (
              <div className="err-upstream-msg mono">{upstream.message}</div>
            )}
          </div>
        )}

        {contextChips.length > 0 && (
          <div className="err-context-strip">
            {contextChips.map((chip) => (
              <span
                key={`${chip.label}-${chip.value}`}
                className={`err-ctx-chip tone-${chip.tone ?? "neutral"}`}
              >
                <span className="err-ctx-k">{chip.label}</span>
                <span className="err-ctx-v mono">{chip.value}</span>
              </span>
            ))}
          </div>
        )}

        <div className="err-fix-box">
          <span className="err-fix-icon" aria-hidden="true">
            <Icons.Wrench size={13} />
          </span>
          <div className="min-w-0">
            <div className="err-fix-head">
              <strong>{t("建议修复方式", "Recommended Fix")}</strong>
              <span className="muted text-xs">
                ·{" "}
                {locale === "zh"
                  ? ownerMeta.zhActionSide
                  : ownerMeta.enActionSide}
              </span>
            </div>
            <div className="err-fix-text">{fixText}</div>
          </div>
        </div>
      </div>

      {/* Layer 3: Forensic Evidence Actions */}
      <div className="err-diag-actions">
        <div className="row row-wrap gap-xs">
          {linkedWireId && onJumpToWire && (
            <button
              type="button"
              className="btn btn-sm err-action-wire"
              onClick={() =>
                onJumpToWire(linkedWireId, diagnostic.faultFrameSeq)
              }
            >
              <Icons.ExternalLink size={12} />
              <span>
                {diagnostic.faultFrameSeq !== undefined
                  ? t(
                      `查看抓包 · 定位帧 #${diagnostic.faultFrameSeq}`,
                      `Inspect Wire · Frame #${diagnostic.faultFrameSeq}`,
                    )
                  : t("查看关联原始抓包", "Inspect Linked Wire")}
              </span>
            </button>
          )}
          {reproCurl && (
            <CopyButton
              text={reproCurl}
              label={t("复制脱敏 curl", "Copy curl")}
              copiedLabel={t("已复制 curl", "Copied")}
              className="btn btn-sm"
              iconSize={12}
              onError={onCopyError}
            />
          )}
          <CopyButton
            text={ticketText}
            label={t("复制工单摘要", "Copy Ticket")}
            copiedLabel={t("已复制工单", "Copied Ticket")}
            className="btn btn-secondary btn-sm"
            iconSize={12}
            onError={onCopyError}
          />
        </div>

        {hasRawEvidence && (
          <button
            type="button"
            className="case-formula-toggle"
            onClick={() => setShowRawEvidence((v) => !v)}
          >
            {showRawEvidence
              ? t("收起原始 Evidence", "Hide Raw Evidence")
              : t("展开原始 Evidence JSON", "Raw Evidence JSON")}
          </button>
        )}
      </div>

      {showRawEvidence && hasRawEvidence && (
        <pre className="err-raw-evidence mono">
          {JSON.stringify(diagnostic.evidence, null, 2)}
        </pre>
      )}
    </div>
  );
}

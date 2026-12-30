import React, { useEffect, useRef } from "react";
import { useI18n, type Locale } from "../i18n/index.tsx";
import { printHtmlAsPdf, printIframeAsPdf } from "../utils/pdf.ts";
import { Icons } from "./Icons.tsx";

export interface ReportTemplateOption {
  id: string;
  label: string;
}

export interface ReportPreviewModalProps {
  open: boolean;
  title: string;
  subtitle?: string;
  pdfFilename: string;
  html: string;
  reportLocale: Locale;
  onReportLocaleChange: (next: Locale) => void;
  template?: string;
  templates?: readonly ReportTemplateOption[];
  onTemplateChange?: (next: string) => void;
  onOpenShareCard?: () => void;
  onDownloadHtml: () => void;
  onDownloadMd: () => void;
  onDownloadJson: () => void;
  onDownloadJunit?: () => void;
  onClose: () => void;
}

export function ReportPreviewModal({
  open,
  title,
  subtitle,
  pdfFilename,
  html,
  reportLocale,
  onReportLocaleChange,
  template,
  templates,
  onTemplateChange,
  onOpenShareCard,
  onDownloadHtml,
  onDownloadMd,
  onDownloadJson,
  onDownloadJunit,
  onClose,
}: ReportPreviewModalProps) {
  const { t } = useI18n();
  const iframeRef = useRef<HTMLIFrameElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open, onClose]);

  if (!open) return null;

  const handlePrintPdf = () => {
    if (iframeRef.current) {
      const ok = printIframeAsPdf(iframeRef.current, pdfFilename);
      if (ok) return;
    }
    printHtmlAsPdf(html, pdfFilename);
  };

  return (
    <div
      className="report-modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        className="report-modal"
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className="report-modal-bar">
          <div className="report-modal-title-group">
            <span className="report-modal-icon">
              <Icons.FileText size={16} />
            </span>
            <div className="min-w-0">
              <h2 className="report-modal-title">{title}</h2>
              {subtitle && <p className="report-modal-sub">{subtitle}</p>}
            </div>
          </div>

          <div className="report-modal-actions">
            {templates && templates.length > 0 && onTemplateChange && (
              <div
                className="segmented segmented-compact"
                role="group"
                aria-label={t("报告模板", "Report template")}
              >
                {templates.map((tpl) => (
                  <button
                    key={tpl.id}
                    type="button"
                    className={`segmented-btn ${template === tpl.id ? "active" : ""}`}
                    onClick={() => onTemplateChange(tpl.id)}
                  >
                    {tpl.label}
                  </button>
                ))}
              </div>
            )}

            <div
              className="segmented segmented-compact"
              role="group"
              aria-label={t("报告语言", "Report language")}
            >
              <button
                type="button"
                className={`segmented-btn ${reportLocale === "zh" ? "active" : ""}`}
                onClick={() => onReportLocaleChange("zh")}
              >
                中文
              </button>
              <button
                type="button"
                className={`segmented-btn ${reportLocale === "en" ? "active" : ""}`}
                onClick={() => onReportLocaleChange("en")}
              >
                EN
              </button>
            </div>

            {onOpenShareCard && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={onOpenShareCard}
              >
                <Icons.Share size={12} />
                <span>{t("生成长图", "PNG Card")}</span>
              </button>
            )}

            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={handlePrintPdf}
              title={t(
                "在打印窗口中选择「另存为 PDF」即可保存高清 A4 排版报告",
                "Choose 'Save as PDF' in the print dialog for a crisp A4 PDF report",
              )}
            >
              <Icons.Printer size={13} />
              <span>{t("导出 PDF", "Export PDF")}</span>
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={onDownloadHtml}
            >
              <Icons.Download size={12} />
              <span>HTML</span>
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={onDownloadMd}
            >
              <Icons.Download size={12} />
              <span>Markdown</span>
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={onDownloadJson}
            >
              <Icons.Download size={12} />
              <span>JSON</span>
            </button>
            {onDownloadJunit && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={onDownloadJunit}
              >
                <Icons.Download size={12} />
                <span>JUnit</span>
              </button>
            )}
            <button
              type="button"
              className="icon-btn"
              aria-label={t("关闭预览", "Close preview")}
              onClick={onClose}
            >
              <Icons.X size={15} />
            </button>
          </div>
        </div>

        <div className="report-modal-body">
          <iframe
            ref={iframeRef}
            className="report-modal-frame"
            title={title}
            srcDoc={html}
          />
        </div>
      </div>
    </div>
  );
}

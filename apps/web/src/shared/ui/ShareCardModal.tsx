import React, { useEffect, useRef, useState } from "react";
import { useI18n } from "../i18n/index.tsx";
import { Icons } from "./Icons.tsx";

export interface ShareCardMetric {
  label: string;
  value: string;
  tone?: "ok" | "warn" | "err" | "neutral";
}

export interface ShareCardData {
  kind: "audit" | "authenticity";
  badge: string;
  title: string;
  subtitle: string;
  verdictLabel: string;
  verdictTone: "ok" | "warn" | "err" | "neutral";
  scoreText: string;
  scoreSub: string;
  metrics: readonly ShareCardMetric[];
  highlights: readonly {
    text: string;
    tone: "ok" | "warn" | "err" | "neutral";
  }[];
  timestamp: string;
  filename: string;
}

const TONE_COLORS: Record<
  "ok" | "warn" | "err" | "neutral",
  { bg: string; border: string; fg: string; dot: string }
> = {
  ok: { bg: "#ecfdf5", border: "#a7f3d0", fg: "#047857", dot: "#10b981" },
  warn: { bg: "#fffbeb", border: "#fde68a", fg: "#b45309", dot: "#f59e0b" },
  err: { bg: "#fef2f2", border: "#fecaca", fg: "#b91c1c", dot: "#ef4444" },
  neutral: { bg: "#f3f4f6", border: "#d1d5db", fg: "#374151", dot: "#6b7280" },
};

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function wrapTextLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number,
): string[] {
  const chars = [...text];
  const lines: string[] = [];
  let idx = 0;

  while (idx < chars.length && lines.length < maxLines) {
    let line = "";
    const isLastLine = lines.length === maxLines - 1;
    while (idx < chars.length) {
      const candidate = line + chars[idx]!;
      if (ctx.measureText(candidate).width > maxWidth && line.length > 0) {
        break;
      }
      line = candidate;
      idx += 1;
    }
    if (isLastLine && idx < chars.length) {
      while (ctx.measureText(`${line}…`).width > maxWidth && line.length > 1) {
        line = line.slice(0, -1);
      }
      line = `${line}…`;
    }
    lines.push(line);
  }
  return lines;
}

function renderShareCardCanvas(
  canvas: HTMLCanvasElement,
  data: ShareCardData,
  footerHint: string,
): void {
  const width = 760;
  const highlights = data.highlights.slice(0, 4);
  const highlightHeight =
    highlights.length > 0 ? 44 + highlights.length * 42 : 0;
  const height = 430 + highlightHeight;
  const dpr = 2;

  canvas.width = width * dpr;
  canvas.height = height * dpr;
  canvas.style.width = `${width}px`;
  canvas.style.height = `${height}px`;

  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.scale(dpr, dpr);

  const sans =
    '-apple-system, BlinkMacSystemFont, "PingFang SC", "SF Pro Text", "Segoe UI", system-ui, sans-serif';
  const mono =
    "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace";

  // Canvas outer frame
  ctx.fillStyle = "#f4f5f7";
  ctx.fillRect(0, 0, width, height);

  // Main card surface
  drawRoundedRect(ctx, 24, 24, width - 48, height - 48, 22);
  ctx.fillStyle = "#ffffff";
  ctx.fill();
  ctx.strokeStyle = "#e4e6eb";
  ctx.lineWidth = 1.5;
  ctx.stroke();

  // Header brand + badge
  drawRoundedRect(ctx, 52, 52, 34, 34, 10);
  ctx.fillStyle = "#111318";
  ctx.fill();
  ctx.fillStyle = "#ffffff";
  ctx.font = `700 16px ${sans}`;
  ctx.textAlign = "center";
  ctx.fillText("L", 69, 75);

  ctx.textAlign = "left";
  ctx.fillStyle = "#111318";
  ctx.font = `700 18px ${sans}`;
  ctx.fillText("LLMCheck", 98, 69);
  ctx.fillStyle = "#6b7280";
  ctx.font = `500 12px ${sans}`;
  ctx.fillText(data.badge, 98, 86);

  // Verdict pill (top-right)
  const tone = TONE_COLORS[data.verdictTone];
  ctx.font = `600 13px ${sans}`;
  const pillW = Math.max(106, ctx.measureText(data.verdictLabel).width + 36);
  const pillX = width - 52 - pillW;
  drawRoundedRect(ctx, pillX, 52, pillW, 32, 16);
  ctx.fillStyle = tone.bg;
  ctx.fill();
  ctx.strokeStyle = tone.border;
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(pillX + 16, 68, 4, 0, Math.PI * 2);
  ctx.fillStyle = tone.dot;
  ctx.fill();

  ctx.fillStyle = tone.fg;
  ctx.fillText(data.verdictLabel, pillX + 26, 73);

  // Divider
  ctx.strokeStyle = "#edf0f4";
  ctx.beginPath();
  ctx.moveTo(52, 106);
  ctx.lineTo(width - 52, 106);
  ctx.stroke();

  // Title + Score hero block
  ctx.fillStyle = "#111318";
  ctx.font = `700 24px ${sans}`;
  const titleLines = wrapTextLines(ctx, data.title, 440, 2);
  titleLines.forEach((line, i) => {
    ctx.fillText(line, 52, 146 + i * 30);
  });

  ctx.fillStyle = "#6b7280";
  ctx.font = `500 13px ${mono}`;
  const subLines = wrapTextLines(ctx, data.subtitle, 440, 1);
  ctx.fillText(subLines[0] ?? "", 52, 146 + titleLines.length * 30 + 6);

  // Score Box on top-right
  const scoreBoxW = 190;
  const scoreBoxX = width - 52 - scoreBoxW;
  drawRoundedRect(ctx, scoreBoxX, 122, scoreBoxW, 90, 16);
  ctx.fillStyle = "#f8f9fb";
  ctx.fill();
  ctx.strokeStyle = "#e4e6eb";
  ctx.stroke();

  ctx.textAlign = "center";
  ctx.fillStyle = "#111318";
  ctx.font = `800 34px ${sans}`;
  ctx.fillText(data.scoreText, scoreBoxX + scoreBoxW / 2, 168);
  ctx.fillStyle = "#6b7280";
  ctx.font = `500 12px ${sans}`;
  ctx.fillText(data.scoreSub, scoreBoxX + scoreBoxW / 2, 194);
  ctx.textAlign = "left";

  // 4-Metric Grid
  const metrics = data.metrics.slice(0, 4);
  const gap = 12;
  const cardW =
    (width - 104 - gap * (metrics.length - 1)) / Math.max(1, metrics.length);
  const gridY = 236;
  metrics.forEach((m, i) => {
    const x = 52 + i * (cardW + gap);
    drawRoundedRect(ctx, x, gridY, cardW, 82, 14);
    ctx.fillStyle = "#f4f6f9";
    ctx.fill();

    ctx.fillStyle = "#6b7280";
    ctx.font = `600 11px ${sans}`;
    ctx.fillText(m.label, x + 14, gridY + 26);

    const mTone = m.tone ? TONE_COLORS[m.tone] : null;
    ctx.fillStyle = mTone && m.tone !== "neutral" ? mTone.fg : "#111318";
    ctx.font = `700 18px ${mono}`;
    const valText = wrapTextLines(ctx, m.value, cardW - 28, 1)[0] ?? m.value;
    ctx.fillText(valText, x + 14, gridY + 58);
  });

  // Highlights list
  let cursorY = 344;
  if (highlights.length > 0) {
    ctx.fillStyle = "#6b7280";
    ctx.font = `600 12px ${sans}`;
    ctx.fillText("KEY FINDINGS", 52, cursorY);
    cursorY += 14;
    for (const h of highlights) {
      const hTone = TONE_COLORS[h.tone];
      drawRoundedRect(ctx, 52, cursorY, width - 104, 34, 10);
      ctx.fillStyle = hTone.bg;
      ctx.fill();
      ctx.strokeStyle = hTone.border;
      ctx.lineWidth = 1;
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(68, cursorY + 17, 4, 0, Math.PI * 2);
      ctx.fillStyle = hTone.dot;
      ctx.fill();

      ctx.fillStyle = hTone.fg;
      ctx.font = `500 13px ${sans}`;
      const line = wrapTextLines(ctx, h.text, width - 148, 1)[0] ?? h.text;
      ctx.fillText(line, 82, cursorY + 22);
      cursorY += 42;
    }
  }

  // Footer
  ctx.fillStyle = "#9ca3af";
  ctx.font = `500 11.5px ${mono}`;
  ctx.fillText(data.timestamp, 52, height - 48);
  ctx.textAlign = "right";
  ctx.fillText(footerHint, width - 52, height - 48);
  ctx.textAlign = "left";
}

export interface ShareCardModalProps {
  data: ShareCardData | null;
  onClose: () => void;
}

export function ShareCardModal({ data, onClose }: ShareCardModalProps) {
  const { t } = useI18n();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!data || !canvasRef.current) return;
    renderShareCardCanvas(
      canvasRef.current,
      data,
      t("已脱敏密钥 · LLMCheck 本地验货卡", "Redacted · LLMCheck Report Card"),
    );
  }, [data, t]);

  useEffect(() => {
    if (!data) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [data, onClose]);

  if (!data) return null;

  const handleDownloadPng = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const url = canvas.toDataURL("image/png");
    const a = document.createElement("a");
    a.href = url;
    a.download = data.filename.endsWith(".png")
      ? data.filename
      : `${data.filename}.png`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  const handleCopySummary = async () => {
    const lines = [
      `【LLMCheck ${data.badge}】${data.title}`,
      `${t("结论", "Verdict")}: ${data.verdictLabel} (${data.scoreText})`,
      ...data.metrics.map((m) => `- ${m.label}: ${m.value}`),
      ...data.highlights.map((h) => `• ${h.text}`),
    ];
    try {
      await navigator.clipboard.writeText(lines.join("\n"));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore clipboard restriction
    }
  };

  return (
    <div
      className="report-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t("分享验货长图", "Share Report Card")}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="share-card-modal">
        <div className="report-modal-bar">
          <div className="report-modal-head">
            <span className="report-modal-icon">
              <Icons.Share size={15} />
            </span>
            <div className="min-w-0">
              <h2 className="report-modal-title">
                {t("一键生成验货长图", "Shareable Audit Card")}
              </h2>
              <p className="report-modal-sub">
                {t(
                  "自动隐藏 API Key，适合发群晒单、渠道对比或售后举证。",
                  "Credentials automatically redacted — ready to share.",
                )}
              </p>
            </div>
          </div>
          <div className="report-modal-actions">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => void handleCopySummary()}
            >
              <Icons.Copy size={13} />
              <span>
                {copied
                  ? t("已复制文字", "Copied")
                  : t("复制摘要文字", "Copy Summary")}
              </span>
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={handleDownloadPng}
            >
              <Icons.Download size={13} />
              <span>{t("下载 PNG 图片", "Download PNG")}</span>
            </button>
            <button
              type="button"
              className="icon-btn"
              aria-label={t("关闭", "Close")}
              onClick={onClose}
            >
              <Icons.X size={15} />
            </button>
          </div>
        </div>
        <div className="share-card-preview-body">
          <canvas ref={canvasRef} className="share-card-canvas" />
        </div>
      </div>
    </div>
  );
}

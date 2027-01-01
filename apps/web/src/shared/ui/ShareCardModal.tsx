import React, { useEffect, useRef, useState } from "react";
import { useI18n } from "../i18n/index.tsx";
import { Icons } from "./Icons.tsx";

export type ShareCardStyle = "light" | "dark" | "poster";

export interface ShareCardMetric {
  label: string;
  value: string;
  tone?: "ok" | "warn" | "err" | "neutral";
}

export interface ShareCardDimension {
  label: string;
  score: number;
  tested: boolean;
}

export interface ShareCardData {
  kind: "audit" | "authenticity";
  badge: string;
  title: string;
  subtitle: string;
  anonymousTitle?: string;
  anonymousSubtitle?: string;
  verdictLabel: string;
  verdictTone: "ok" | "warn" | "err" | "neutral";
  scoreText: string;
  scoreSub: string;
  numericScore?: number;
  dimensions?: readonly ShareCardDimension[];
  caseBreakdown?: {
    passed: number;
    warned: number;
    flaky: number;
    failed: number;
    total: number;
  };
  metrics: readonly ShareCardMetric[];
  highlights: readonly {
    text: string;
    tone: "ok" | "warn" | "err" | "neutral";
  }[];
  timestamp: string;
  filename: string;
}

interface ThemePalette {
  outerBg: string;
  cardBg: string;
  cardBorder: string;
  tileBg: string;
  divider: string;
  ink: string;
  inkSub: string;
  muted: string;
  brandBg: string;
  brandFg: string;
  trackBg: string;
  tones: Record<
    "ok" | "warn" | "err" | "neutral",
    { bg: string; border: string; fg: string; dot: string }
  >;
}

const LIGHT_THEME: ThemePalette = {
  outerBg: "#f1f3f6",
  cardBg: "#ffffff",
  cardBorder: "#e2e6ec",
  tileBg: "#f4f6f9",
  divider: "#edf0f4",
  ink: "#111318",
  inkSub: "#4b5563",
  muted: "#6b7280",
  brandBg: "#111318",
  brandFg: "#ffffff",
  trackBg: "#e5e7eb",
  tones: {
    ok: { bg: "#ecfdf5", border: "#a7f3d0", fg: "#047857", dot: "#10b981" },
    warn: { bg: "#fffbeb", border: "#fde68a", fg: "#b45309", dot: "#f59e0b" },
    err: { bg: "#fef2f2", border: "#fecaca", fg: "#b91c1c", dot: "#ef4444" },
    neutral: {
      bg: "#f3f4f6",
      border: "#d1d5db",
      fg: "#374151",
      dot: "#6b7280",
    },
  },
};

const DARK_THEME: ThemePalette = {
  outerBg: "#090d14",
  cardBg: "#111827",
  cardBorder: "#1f2937",
  tileBg: "#1a2233",
  divider: "#1f2937",
  ink: "#f8fafc",
  inkSub: "#cbd5e1",
  muted: "#94a3b8",
  brandBg: "#f8fafc",
  brandFg: "#0f172a",
  trackBg: "#283548",
  tones: {
    ok: {
      bg: "rgba(16,185,129,0.14)",
      border: "rgba(52,211,153,0.35)",
      fg: "#34d399",
      dot: "#10b981",
    },
    warn: {
      bg: "rgba(245,158,11,0.14)",
      border: "rgba(251,191,36,0.35)",
      fg: "#fbbf24",
      dot: "#f59e0b",
    },
    err: {
      bg: "rgba(239,68,68,0.15)",
      border: "rgba(248,113,113,0.35)",
      fg: "#f87171",
      dot: "#ef4444",
    },
    neutral: {
      bg: "rgba(148,163,184,0.14)",
      border: "rgba(148,163,184,0.3)",
      fg: "#cbd5e1",
      dot: "#94a3b8",
    },
  },
};

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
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

function drawScoreArc(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  r: number,
  score: number | undefined,
  tone: { dot: string; fg: string },
  palette: ThemePalette,
  scoreText: string,
  sans: string,
) {
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.strokeStyle = palette.trackBg;
  ctx.lineWidth = 8;
  ctx.stroke();

  if (score !== undefined && Number.isFinite(score)) {
    const pct = Math.max(0, Math.min(100, score)) / 100;
    const start = -Math.PI / 2;
    const end = start + pct * Math.PI * 2;
    ctx.beginPath();
    ctx.arc(cx, cy, r, start, end);
    ctx.strokeStyle = tone.dot;
    ctx.lineWidth = 8;
    ctx.lineCap = "round";
    ctx.stroke();
  }

  ctx.textAlign = "center";
  ctx.fillStyle = palette.ink;
  ctx.font = `800 ${scoreText.length > 4 ? 19 : 24}px ${sans}`;
  ctx.fillText(scoreText, cx, cy + 8);
  ctx.textAlign = "left";
}

export function renderShareCardCanvas(
  canvas: HTMLCanvasElement,
  data: ShareCardData,
  options: {
    style: ShareCardStyle;
    anonymize: boolean;
    footerHint: string;
    dimHeading: string;
    findingsHeading: string;
    caseBarLabel: string;
  },
): void {
  const palette = options.style === "dark" ? DARK_THEME : LIGHT_THEME;
  const isPoster = options.style === "poster";
  const width = 780;

  const displayTitle = options.anonymize
    ? (data.anonymousTitle ?? data.title)
    : data.title;
  const displaySub = options.anonymize
    ? (data.anonymousSubtitle ?? data.subtitle)
    : data.subtitle;

  const dims = isPoster && data.dimensions ? data.dimensions : [];
  const hasCaseBar =
    isPoster && Boolean(data.caseBreakdown && data.caseBreakdown.total > 0);
  const highlights = data.highlights.slice(0, isPoster ? 4 : 3);

  const dimRows = Math.ceil(dims.length / 2);
  const dimSectionH = dimRows > 0 ? 36 + dimRows * 46 + 12 : 0;
  const caseBarH = hasCaseBar ? 54 : 0;
  const highlightH =
    highlights.length > 0 ? 34 + highlights.length * 42 + 8 : 0;
  const height = 392 + dimSectionH + caseBarH + highlightH;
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

  // Outer canvas background
  ctx.fillStyle = palette.outerBg;
  ctx.fillRect(0, 0, width, height);

  // Main card surface
  drawRoundedRect(ctx, 24, 24, width - 48, height - 48, 22);
  ctx.fillStyle = palette.cardBg;
  ctx.fill();
  ctx.strokeStyle = palette.cardBorder;
  ctx.lineWidth = 1.5;
  ctx.stroke();

  // Top accent bar inside poster mode
  const tone = palette.tones[data.verdictTone];
  if (isPoster) {
    ctx.save();
    drawRoundedRect(ctx, 24, 24, width - 48, height - 48, 22);
    ctx.clip();
    ctx.fillStyle = tone.dot;
    ctx.fillRect(24, 24, width - 48, 6);
    ctx.restore();
  }

  // Brand mark + subtitle
  drawRoundedRect(ctx, 52, 50, 34, 34, 10);
  ctx.fillStyle = palette.brandBg;
  ctx.fill();
  ctx.fillStyle = palette.brandFg;
  ctx.font = `700 16px ${sans}`;
  ctx.textAlign = "center";
  ctx.fillText("L", 69, 73);

  ctx.textAlign = "left";
  ctx.fillStyle = palette.ink;
  ctx.font = `700 18px ${sans}`;
  ctx.fillText("LLMCheck", 98, 67);
  ctx.fillStyle = palette.muted;
  ctx.font = `500 12px ${sans}`;
  ctx.fillText(data.badge, 98, 84);

  // Verdict pill (top right)
  ctx.font = `600 13px ${sans}`;
  const pillW = Math.max(108, ctx.measureText(data.verdictLabel).width + 36);
  const pillX = width - 52 - pillW;
  drawRoundedRect(ctx, pillX, 50, pillW, 32, 16);
  ctx.fillStyle = tone.bg;
  ctx.fill();
  ctx.strokeStyle = tone.border;
  ctx.lineWidth = 1;
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(pillX + 16, 66, 4, 0, Math.PI * 2);
  ctx.fillStyle = tone.dot;
  ctx.fill();

  ctx.fillStyle = tone.fg;
  ctx.fillText(data.verdictLabel, pillX + 26, 71);

  // Divider
  ctx.strokeStyle = palette.divider;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(52, 104);
  ctx.lineTo(width - 52, 104);
  ctx.stroke();

  // Title + Subtitle on left; Radial Score Gauge on right
  ctx.fillStyle = palette.ink;
  ctx.font = `700 23px ${sans}`;
  const titleLines = wrapTextLines(ctx, displayTitle, 440, 2);
  titleLines.forEach((line, i) => {
    ctx.fillText(line, 52, 144 + i * 30);
  });

  ctx.fillStyle = palette.muted;
  ctx.font = `500 12.5px ${mono}`;
  const subLine = wrapTextLines(ctx, displaySub, 440, 1)[0] ?? "";
  ctx.fillText(subLine, 52, 144 + titleLines.length * 30 + 6);

  // Radial Gauge Box (top-right)
  const scoreBoxW = 204;
  const scoreBoxX = width - 52 - scoreBoxW;
  drawRoundedRect(ctx, scoreBoxX, 118, scoreBoxW, 96, 16);
  ctx.fillStyle = palette.tileBg;
  ctx.fill();
  ctx.strokeStyle = palette.cardBorder;
  ctx.stroke();

  drawScoreArc(
    ctx,
    scoreBoxX + 52,
    166,
    33,
    data.numericScore,
    tone,
    palette,
    data.scoreText,
    sans,
  );

  ctx.fillStyle = palette.muted;
  ctx.font = `600 11px ${sans}`;
  ctx.fillText("SCORE", scoreBoxX + 98, 154);
  ctx.fillStyle = palette.ink;
  ctx.font = `600 13px ${sans}`;
  const subScoreLine = wrapTextLines(ctx, data.scoreSub, 94, 2);
  subScoreLine.forEach((ln, i) => {
    ctx.fillText(ln, scoreBoxX + 98, 174 + i * 16);
  });

  // 4-Metric Grid
  let cursorY = 234;
  const metrics = data.metrics.slice(0, 4);
  const gap = 12;
  const cardW =
    (width - 104 - gap * (metrics.length - 1)) / Math.max(1, metrics.length);
  metrics.forEach((m, i) => {
    const x = 52 + i * (cardW + gap);
    drawRoundedRect(ctx, x, cursorY, cardW, 78, 14);
    ctx.fillStyle = palette.tileBg;
    ctx.fill();

    ctx.fillStyle = palette.muted;
    ctx.font = `600 11px ${sans}`;
    ctx.fillText(m.label, x + 14, cursorY + 25);

    const mTone = m.tone ? palette.tones[m.tone] : null;
    ctx.fillStyle = mTone && m.tone !== "neutral" ? mTone.fg : palette.ink;
    ctx.font = `700 18px ${mono}`;
    // Fit the complete number and unit, even when the tile is narrow.
    ctx.fillText(m.value, x + 14, cursorY + 55, cardW - 28);
  });
  cursorY += 96;

  // Optional Poster Section: Case Breakdown Stacked Bar
  if (hasCaseBar && data.caseBreakdown) {
    const cb = data.caseBreakdown;
    const denom = Math.max(1, cb.total);
    const skipped = Math.max(
      0,
      cb.total - cb.passed - cb.warned - cb.flaky - cb.failed,
    );
    const actionable = Math.max(0, cb.total - skipped);
    const passRatePct =
      actionable > 0
        ? Math.round(((cb.passed + cb.flaky) / actionable) * 100)
        : 0;
    ctx.fillStyle = palette.muted;
    ctx.font = `600 11.5px ${sans}`;
    ctx.fillText(options.caseBarLabel, 52, cursorY + 8);
    ctx.textAlign = "right";
    ctx.fillStyle = palette.ink;
    ctx.font = `700 12px ${mono}`;
    ctx.fillText(
      `${passRatePct}% (${cb.passed + cb.flaky}/${actionable > 0 ? actionable : cb.total})`,
      width - 52,
      cursorY + 8,
    );
    ctx.textAlign = "left";

    const barX = 52;
    const barY = cursorY + 18;
    const barW = width - 104;
    const barH = 12;
    drawRoundedRect(ctx, barX, barY, barW, barH, 6);
    ctx.fillStyle = palette.trackBg;
    ctx.fill();

    ctx.save();
    drawRoundedRect(ctx, barX, barY, barW, barH, 6);
    ctx.clip();
    let segX = barX;
    const segs: Array<[number, string]> = [
      [cb.passed, "#10b981"],
      [cb.warned, "#f59e0b"],
      [cb.flaky, "#8b5cf6"],
      [cb.failed, "#ef4444"],
    ];
    for (const [cnt, color] of segs) {
      if (cnt <= 0) continue;
      const w = (cnt / denom) * barW;
      ctx.fillStyle = color;
      ctx.fillRect(segX, barY, w, barH);
      segX += w;
    }
    ctx.restore();
    cursorY += caseBarH;
  }

  // Optional Poster Section: 6-Dimension Visual Score Bars
  if (dims.length > 0) {
    ctx.fillStyle = palette.muted;
    ctx.font = `600 11.5px ${sans}`;
    ctx.fillText(options.dimHeading, 52, cursorY + 10);
    cursorY += 24;

    const colW = (width - 104 - 16) / 2;
    dims.forEach((d, idx) => {
      const col = idx % 2;
      const row = Math.floor(idx / 2);
      const x = 52 + col * (colW + 16);
      const y = cursorY + row * 46;

      drawRoundedRect(ctx, x, y, colW, 38, 10);
      ctx.fillStyle = palette.tileBg;
      ctx.fill();

      ctx.fillStyle = d.tested ? palette.ink : palette.muted;
      ctx.font = `600 12px ${sans}`;
      ctx.fillText(d.label, x + 12, y + 17);

      ctx.textAlign = "right";
      ctx.font = `700 12px ${mono}`;
      ctx.fillText(d.tested ? `${d.score}/100` : "—", x + colW - 12, y + 17);
      ctx.textAlign = "left";

      drawRoundedRect(ctx, x + 12, y + 25, colW - 24, 6, 3);
      ctx.fillStyle = palette.trackBg;
      ctx.fill();
      if (d.tested) {
        const fw = Math.max(8, ((colW - 24) * Math.min(100, d.score)) / 100);
        const fc =
          d.score >= 85 ? "#10b981" : d.score >= 65 ? "#f59e0b" : "#ef4444";
        drawRoundedRect(ctx, x + 12, y + 25, fw, 6, 3);
        ctx.fillStyle = fc;
        ctx.fill();
      }
    });
    cursorY += dimRows * 46 + 16;
  }

  // Highlights list
  if (highlights.length > 0) {
    ctx.fillStyle = palette.muted;
    ctx.font = `600 11.5px ${sans}`;
    ctx.fillText(options.findingsHeading, 52, cursorY + 8);
    cursorY += 20;
    for (const h of highlights) {
      const hTone = palette.tones[h.tone];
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
      ctx.font = `500 12.5px ${sans}`;
      const line = wrapTextLines(ctx, h.text, width - 152, 1)[0] ?? h.text;
      ctx.fillText(line, 82, cursorY + 22);
      cursorY += 42;
    }
  }

  // Footer
  ctx.fillStyle = palette.muted;
  ctx.font = `500 11.5px ${mono}`;
  ctx.fillText(data.timestamp, 52, height - 46);
  ctx.textAlign = "right";
  ctx.fillText(options.footerHint, width - 52, height - 46);
  ctx.textAlign = "left";
}

export interface ShareCardModalProps {
  data: ShareCardData | null;
  onClose: () => void;
}

export function ShareCardModal({ data, onClose }: ShareCardModalProps) {
  const { t } = useI18n();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [style, setStyle] = useState<ShareCardStyle>("light");
  const [anonymize, setAnonymize] = useState(false);
  const [copiedKind, setCopiedKind] = useState<"text" | "image" | null>(null);

  useEffect(() => {
    if (!data || !canvasRef.current) return;
    renderShareCardCanvas(canvasRef.current, data, {
      style,
      anonymize,
      footerHint: anonymize
        ? t(
            "已匿名渠道与密钥 · LLMCheck 验货卡",
            "Anonymized · LLMCheck Audit Card",
          )
        : t(
            "已脱敏密钥 · LLMCheck 本地验货卡",
            "Redacted · LLMCheck Report Card",
          ),
      dimHeading: t("6 维健康评分", "6-DIMENSION HEALTH"),
      findingsHeading: t("核心诊断结论", "KEY FINDINGS"),
      caseBarLabel: t("用例通过率分布", "CASE OUTCOME BREAKDOWN"),
    });
  }, [data, style, anonymize, t]);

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
    const base = data.filename.replace(/\.png$/i, "");
    a.download = `${base}-${style}${anonymize ? "-anon" : ""}.png`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  const handleCopyImage = async () => {
    const canvas = canvasRef.current;
    if (!canvas || typeof ClipboardItem === "undefined") {
      handleDownloadPng();
      return;
    }
    try {
      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, "image/png"),
      );
      if (!blob) return;
      await navigator.clipboard.write([
        new ClipboardItem({ "image/png": blob }),
      ]);
      setCopiedKind("image");
      window.setTimeout(() => setCopiedKind(null), 1800);
    } catch {
      handleDownloadPng();
    }
  };

  const handleCopySummary = async () => {
    const title = anonymize ? (data.anonymousTitle ?? data.title) : data.title;
    const lines = [
      `【LLMCheck ${data.badge}】${title}`,
      `${t("结论", "Verdict")}: ${data.verdictLabel} (${data.scoreText})`,
      ...data.metrics.map((m) => `- ${m.label}: ${m.value}`),
      ...data.highlights.map((h) => `• ${h.text}`),
    ];
    try {
      await navigator.clipboard.writeText(lines.join("\n"));
      setCopiedKind("text");
      window.setTimeout(() => setCopiedKind(null), 1800);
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
                {t("验货长图生成器", "Audit Poster & Share Card")}
              </h2>
              <p className="report-modal-sub">
                {t(
                  "支持切换明暗/完整长报风格、隐私打码隐藏站名，一键复制 PNG 贴进群聊。",
                  "Switch themes, mask vendor name for privacy, and copy PNG directly to clipboard.",
                )}
              </p>
            </div>
          </div>
          <div className="report-modal-actions">
            <div
              className="segmented segmented-compact"
              role="group"
              aria-label={t("长图模板", "Poster style")}
            >
              <button
                type="button"
                className={`segmented-btn ${style === "light" ? "active" : ""}`}
                onClick={() => setStyle("light")}
              >
                {t("极简白昼", "Light")}
              </button>
              <button
                type="button"
                className={`segmented-btn ${style === "dark" ? "active" : ""}`}
                onClick={() => setStyle("dark")}
              >
                {t("曜石暗黑", "Dark")}
              </button>
              <button
                type="button"
                className={`segmented-btn ${style === "poster" ? "active" : ""}`}
                onClick={() => setStyle("poster")}
              >
                {t("完整长报", "Full Poster")}
              </button>
            </div>

            {data.anonymousTitle && (
              <button
                type="button"
                className={`chip ${anonymize ? "selected" : ""}`}
                aria-pressed={anonymize}
                onClick={() => setAnonymize((v) => !v)}
              >
                <span>{t("隐私打码", "Mask Vendor")}</span>
              </button>
            )}

            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => void handleCopyImage()}
            >
              <Icons.Copy size={13} />
              <span>
                {copiedKind === "image"
                  ? t("已复制图片 ✓", "Copied PNG ✓")
                  : t("复制图片", "Copy PNG")}
              </span>
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void handleCopySummary()}
            >
              <span>
                {copiedKind === "text"
                  ? t("已复制文字", "Copied Text")
                  : t("复制文字", "Text")}
              </span>
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={handleDownloadPng}
            >
              <Icons.Download size={13} />
              <span>{t("下载 PNG", "Download")}</span>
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

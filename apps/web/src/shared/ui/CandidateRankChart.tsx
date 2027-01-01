import React from "react";
import { buildUniqueCandidateLabels } from "../../features/detector/detectorHelpers.ts";

export interface CandidateRankItem {
  modelId: string;
  displayName?: string;
  family?: string;
  value: number;
  title?: string;
  isClaimed?: boolean;
  isMismatch?: boolean;
}

export interface CandidateRankChartProps {
  items: readonly CandidateRankItem[];
  title?: string;
  hint?: string;
  maxItems?: number;
  maxLabelLength?: number;
}

const RANK_SHADES = [
  "var(--accent)",
  "var(--bar-4)",
  "var(--bar-3)",
  "var(--bar-2)",
  "var(--bar-1)",
] as const;

export function CandidateRankChart({
  items,
  title,
  hint,
  maxItems = 5,
  maxLabelLength = 28,
}: CandidateRankChartProps) {
  const top = items.slice(0, maxItems);
  if (top.length === 0) return null;

  const maxVal = Math.max(0.01, ...top.map((item) => item.value));
  const labels = buildUniqueCandidateLabels(
    top.map((item) => item.modelId),
    maxLabelLength,
  );

  return (
    <div>
      {(title || hint) && (
        <div className="section-label mt-0">
          {title && <span>{title}</span>}
          {hint && <span className="section-hint">{hint}</span>}
        </div>
      )}
      <div className="rank-list">
        {top.map((item, idx) => {
          const widthPct = Math.max(
            4,
            Math.min(100, (item.value / maxVal) * 100),
          );
          const barColor =
            idx === 0 && item.isMismatch
              ? "var(--viz-err)"
              : idx === 0 && item.isClaimed
                ? "var(--viz-cache)"
                : RANK_SHADES[Math.min(idx, RANK_SHADES.length - 1)];
          return (
            <div
              key={item.modelId}
              className={`rank-row${idx === 0 ? " rank-row-top" : ""}`}
              title={
                item.title ??
                `${item.displayName ?? item.modelId}${item.family ? ` (${item.family})` : ""}: ${(item.value * 100).toFixed(1)}%`
              }
            >
              <span className="rank-idx">{idx + 1}</span>
              <div className="rank-main">
                <div className="rank-head">
                  <span className="rank-model">{labels[idx]}</span>
                  {item.family && (
                    <span className="rank-family">{item.family}</span>
                  )}
                </div>
                <div className="rank-bar-track">
                  <div
                    className="rank-bar-fill"
                    style={{
                      width: `${widthPct}%`,
                      background: barColor,
                    }}
                  />
                </div>
              </div>
              <div className="rank-metrics">
                <span className="rank-pct">
                  {(item.value * 100).toFixed(1)}%
                </span>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

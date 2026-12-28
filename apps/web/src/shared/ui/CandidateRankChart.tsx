import React from "react";
import { buildUniqueCandidateLabels } from "../../features/detector/detectorHelpers.ts";
import { MonochromeBars } from "./Charts.tsx";

export interface CandidateRankItem {
  modelId: string;
  displayName?: string;
  family?: string;
  value: number;
  title?: string;
}

export interface CandidateRankChartProps {
  items: readonly CandidateRankItem[];
  title?: string;
  hint?: string;
  maxItems?: number;
  maxLabelLength?: number;
}

export function CandidateRankChart({
  items,
  title,
  hint,
  maxItems = 5,
  maxLabelLength = 12,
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
      <MonochromeBars
        items={top.map((item, idx) => ({
          key: item.modelId,
          label: labels[idx]!,
          valueLabel: `${(item.value * 100).toFixed(1)}%`,
          valuePct: (item.value / maxVal) * 95,
          highlight: idx === 0,
          title:
            item.title ??
            `${item.displayName ?? item.modelId}${item.family ? ` (${item.family})` : ""}: ${(item.value * 100).toFixed(1)}%`,
        }))}
      />
    </div>
  );
}

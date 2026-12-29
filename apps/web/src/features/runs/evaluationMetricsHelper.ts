import {
  getMetricCatalogEntry,
  METRIC_CATALOG,
  type MetricCatalogEntry,
  type MetricDirection,
} from "@llmcheck/spec";
import {
  formatDurationCompact,
  type Locale,
} from "../../shared/i18n/index.tsx";
import {
  METRIC_CATEGORY_LABELS,
  METRIC_CATEGORY_ORDER,
} from "../testsets/testSetHelpers.ts";

export type MetricSnapshotCategory = MetricCatalogEntry["category"] | "other";

export interface FormattedMetricValue {
  readonly display: string;
  readonly subtext?: string;
  readonly rawText: string;
}

export interface ObservedMetricRow {
  readonly key: string;
  readonly category: MetricSnapshotCategory;
  readonly categoryLabel: string;
  readonly label: string;
  readonly value: FormattedMetricValue;
  readonly direction: MetricDirection;
  readonly directionLabel: string;
  readonly note: string;
}

export interface ObservedMetricGroup {
  readonly category: MetricSnapshotCategory;
  readonly label: string;
  readonly rows: readonly ObservedMetricRow[];
}

const CATALOG_INDEX = new Map<string, number>(
  METRIC_CATALOG.map((entry, idx) => [entry.key, idx]),
);

const CATEGORY_ORDER: readonly MetricSnapshotCategory[] = [
  ...METRIC_CATEGORY_ORDER,
  "other",
];

function formatNumber(n: number, maxFractionDigits = 2): string {
  return n.toLocaleString("en-US", {
    maximumFractionDigits: maxFractionDigits,
  });
}

function formatUsd(n: number): string {
  const abs = Math.abs(n);
  if (abs === 0) return "$0.00";
  if (abs < 0.01) return `$${n.toFixed(5)}`;
  if (abs < 1) return `$${n.toFixed(4)}`;
  return `$${n.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 4,
  })}`;
}

export function formatMetricDirection(
  direction: MetricDirection,
  locale: Locale,
): string {
  if (direction === "lower_is_better") {
    return locale === "zh" ? "↓ 越低越好" : "↓ Lower";
  }
  if (direction === "higher_is_better") {
    return locale === "zh" ? "↑ 越高越好" : "↑ Higher";
  }
  return locale === "zh" ? "参考值" : "Info";
}

export function formatMetricCategoryLabel(
  category: MetricSnapshotCategory,
  locale: Locale,
): string {
  if (category === "other") {
    return locale === "zh" ? "其他观测指标" : "Other Metrics";
  }
  const pair = METRIC_CATEGORY_LABELS[category];
  return locale === "zh" ? pair[0] : pair[1];
}

export function formatObservedMetricValue(
  raw: number | string | boolean | null,
  unit: string | undefined,
  locale: Locale,
): FormattedMetricValue {
  if (raw === null || raw === undefined) {
    return { display: "—", rawText: "null" };
  }
  const rawText = String(raw);
  if (typeof raw === "boolean") {
    return {
      display: raw
        ? locale === "zh"
          ? "是"
          : "Yes"
        : locale === "zh"
          ? "否"
          : "No",
      rawText,
    };
  }
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return { display: rawText, rawText };
  }

  switch (unit) {
    case "ms":
      return {
        display: `${formatNumber(raw, 2)} ms`,
        subtext: raw >= 1000 ? `≈ ${formatDurationCompact(raw)}` : undefined,
        rawText: `${raw} ms`,
      };
    case "ms/tok":
      return { display: `${formatNumber(raw, 2)} ms/tok`, rawText };
    case "tok/s":
      return { display: `${formatNumber(raw, 2)} tok/s`, rawText };
    case "tok/s/$":
      return { display: `${formatNumber(raw, 2)} tok/s/$`, rawText };
    case "%":
      return { display: `${formatNumber(raw, 2)}%`, rawText: `${raw}%` };
    case "tokens":
      return {
        display: `${Math.round(raw).toLocaleString("en-US")} tok`,
        rawText: `${raw} tokens`,
      };
    case "x":
      return { display: `${formatNumber(raw, 2)}x`, rawText: `${raw}x` };
    case "steps":
      return {
        display:
          locale === "zh"
            ? `${formatNumber(raw, 2)} 步`
            : `${formatNumber(raw, 2)} steps`,
        rawText,
      };
    case "pts":
      return { display: `${formatNumber(raw, 2)} / 100`, rawText };
    case "ratio":
      return {
        display: `${formatNumber(raw * 100, 1)}%`,
        subtext: `ratio ${raw}`,
        rawText,
      };
    case "USD":
      return { display: formatUsd(raw), rawText: `$${raw}` };
    case "USD/1M":
      return {
        display: `$${formatNumber(raw, 2)} / 1M`,
        rawText: `$${raw} / 1M`,
      };
    case "count":
      return { display: formatNumber(raw, 2), rawText };
    case "chars":
      return {
        display:
          locale === "zh"
            ? `${Math.round(raw).toLocaleString("en-US")} 字`
            : `${Math.round(raw).toLocaleString("en-US")} chars`,
        rawText,
      };
    default:
      return {
        display: unit
          ? `${formatNumber(raw, 4)} ${unit}`
          : formatNumber(raw, 4),
        rawText,
      };
  }
}

export function buildObservedMetricGroups(
  metrics: Readonly<Record<string, number | string | boolean | null>>,
  locale: Locale,
): ObservedMetricGroup[] {
  const buckets = new Map<MetricSnapshotCategory, ObservedMetricRow[]>();

  for (const [key, raw] of Object.entries(metrics)) {
    const entry = getMetricCatalogEntry(key);
    const category: MetricSnapshotCategory = entry?.category ?? "other";
    const categoryLabel = formatMetricCategoryLabel(category, locale);
    const direction: MetricDirection = entry?.direction ?? "neutral";
    const row: ObservedMetricRow = {
      key,
      category,
      categoryLabel,
      label: entry ? (locale === "zh" ? entry.labelZh : entry.label) : key,
      value: formatObservedMetricValue(raw, entry?.unit, locale),
      direction,
      directionLabel: formatMetricDirection(direction, locale),
      note: entry
        ? locale === "zh"
          ? entry.descriptionZh
          : entry.description
        : locale === "zh"
          ? "自定义或扩展观测指标。"
          : "Custom or extended observed metric.",
    };
    const list = buckets.get(category);
    if (list) {
      list.push(row);
    } else {
      buckets.set(category, [row]);
    }
  }

  const groups: ObservedMetricGroup[] = [];
  for (const category of CATEGORY_ORDER) {
    const rows = buckets.get(category);
    if (!rows || rows.length === 0) continue;
    rows.sort((a, b) => {
      const idxA = CATALOG_INDEX.get(a.key);
      const idxB = CATALOG_INDEX.get(b.key);
      if (idxA !== undefined && idxB !== undefined) return idxA - idxB;
      if (idxA !== undefined) return -1;
      if (idxB !== undefined) return 1;
      return a.key.localeCompare(b.key);
    });
    groups.push({
      category,
      label: formatMetricCategoryLabel(category, locale),
      rows,
    });
  }
  return groups;
}

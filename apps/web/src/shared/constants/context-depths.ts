import type { ContextProfile } from "@llmcheck/spec";
import type { Locale } from "../i18n/formatters.ts";

export const CONTEXT_DEPTHS: Readonly<
  Record<ContextProfile, readonly number[]>
> = {
  standard: [2048, 8192, 16384],
  extended: [16384, 32768, 65536],
  ultra: [65536, 131072, 200000],
  extreme: [131072, 262144, 524288, 1_000_000],
};

export const CONTEXT_PROFILE_LABELS: Readonly<Record<ContextProfile, string>> =
  {
    standard: "standard (2K / 8K / 16K)",
    extended: "extended (16K / 32K / 64K)",
    ultra: "ultra (64K / 128K / 200K)",
    extreme: "extreme (128K / 256K / 512K / 1M)",
  };

const CONTEXT_PROFILE_LABELS_ZH: Readonly<Record<ContextProfile, string>> = {
  standard: "标准档 (2K / 8K / 16K)",
  extended: "扩展档 (16K / 32K / 64K)",
  ultra: "超长档 (64K / 128K / 200K)",
  extreme: "极限档 (128K / 256K / 512K / 1M)",
};

export function formatContextProfileLabel(
  profile: ContextProfile,
  locale: Locale,
): string {
  return locale === "zh"
    ? CONTEXT_PROFILE_LABELS_ZH[profile]
    : CONTEXT_PROFILE_LABELS[profile];
}

export function getContextDepths(profile: ContextProfile): number[] {
  return [...CONTEXT_DEPTHS[profile]];
}

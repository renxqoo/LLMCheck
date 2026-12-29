import type { ModelFingerprintProfile, ProtocolId } from "@llmcheck/spec";
import type { CalibrationStageId } from "../../api/detector.ts";
import type { Locale } from "../../shared/i18n/index.tsx";

export interface CalibrationStageSummary {
  readonly stage: CalibrationStageId;
  readonly status: "pending" | "running" | "completed" | "skipped";
  readonly message: string;
}

export interface CalibrationHistoryItem {
  readonly id: string;
  readonly createdAt: string;
  readonly modelId: string;
  readonly family: string;
  readonly protocol: ProtocolId;
  readonly endpointLabel: string;
  readonly status: "completed" | "cancelled" | "failed";
  readonly durationMs: number;
  readonly totalProbes: number;
  readonly completedProbes: number;
  readonly okProbes: number;
  readonly failedProbes: number;
  readonly signals: readonly string[];
  readonly stages: readonly CalibrationStageSummary[];
  readonly errorMessage?: string;
}

export const CALIBRATION_STAGE_META: ReadonlyArray<{
  readonly id: CalibrationStageId;
  readonly zh: string;
  readonly en: string;
}> = [
  { id: "single_token", zh: "单 token 分布采样", en: "Single-Token Cells" },
  { id: "tokenizer", zh: "12 维分词器边界", en: "12D Tokenizer Delta" },
  { id: "logprobs", zh: "Logprob 精确先验", en: "Logprob Priors" },
  { id: "behavioral", zh: "行为与风格特征", en: "Behavioral Vector" },
  { id: "quantization", zh: "温度=0 量化稳定性", en: "Quantization Stability" },
  {
    id: "crypto_signature",
    zh: "加密思维链签名",
    en: "Crypto Thinking Signature",
  },
];

export function formatCalibrationStageLabel(
  stage: CalibrationStageId,
  locale: Locale,
): string {
  const hit = CALIBRATION_STAGE_META.find((m) => m.id === stage);
  if (!hit) return stage;
  return locale === "zh" ? hit.zh : hit.en;
}

export function createInitialCalibrationStages(): CalibrationStageSummary[] {
  return CALIBRATION_STAGE_META.map((m) => ({
    stage: m.id,
    status: "pending",
    message: "",
  }));
}

export function extractProfileSignals(
  profile: ModelFingerprintProfile,
): string[] {
  const signals: string[] = [];
  if (
    profile.singleTokenCells &&
    Object.keys(profile.singleTokenCells).length > 0
  ) {
    signals.push("1TOK");
  }
  if (profile.logprobPriors) signals.push("LP");
  if (profile.tokenizerDeltaVector) signals.push("12D");
  else if (profile.tokenizerVector) signals.push("3D");
  if (profile.behavioralFeatures) signals.push("BHV");
  if (profile.quantizationBaseline) signals.push("QNT");
  if (profile.supportsCryptoSignature) signals.push("SIG");
  return signals;
}

export function redactCalibrationEndpoint(
  targetName: string,
  baseUrl: string,
): string {
  if (targetName.trim()) return targetName.trim();
  try {
    const parsed = new URL(baseUrl.trim());
    return `${parsed.origin}${parsed.pathname === "/" ? "" : parsed.pathname}`;
  } catch {
    return baseUrl.trim().split("?")[0] || "direct";
  }
}

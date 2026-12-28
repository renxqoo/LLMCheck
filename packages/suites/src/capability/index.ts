import type { ProtocolId } from "@llmcheck/spec";
import type { SuiteCaseDefinition } from "../types.ts";
import { buildCodingCase, buildCodingMultiCase } from "./coding.ts";
import { buildGroundednessCase } from "./groundedness.ts";
import { buildIfevalCase } from "./ifeval.ts";
import { buildQuantizationCanaryCase } from "./quantization.ts";
import {
  buildQuickAbilityCase,
  buildReasoningCase,
  buildReasoningCspCase,
} from "./reasoning.ts";

export { wilsonCi95 } from "@llmcheck/fingerprint";
export { checkSandboxCodePolicy } from "./code-sandbox.ts";

export type CapabilityDimension =
  | "coding"
  | "coding_multi"
  | "reasoning"
  | "reasoning_csp"
  | "ifeval"
  | "groundedness"
  | "quantization_canary"
  | "quick_ability";

export function buildCapabilitySuiteCases(params: {
  protocol: ProtocolId;
  model: string;
  difficulty?: "standard" | "flagship" | "full";
  dimensions?: ReadonlyArray<CapabilityDimension>;
}): SuiteCaseDefinition[] {
  const { protocol, model } = params;
  const defaultDims: ReadonlyArray<CapabilityDimension> =
    params.difficulty === "full"
      ? [
          "coding",
          "coding_multi",
          "reasoning",
          "reasoning_csp",
          "ifeval",
          "groundedness",
          "quantization_canary",
          "quick_ability",
        ]
      : params.difficulty === "flagship"
        ? [
            "coding_multi",
            "reasoning_csp",
            "ifeval",
            "groundedness",
            "quantization_canary",
          ]
        : [
            "coding",
            "reasoning",
            "ifeval",
            "groundedness",
            "quantization_canary",
          ];
  const dims = new Set<CapabilityDimension>(params.dimensions ?? defaultDims);
  const cases: SuiteCaseDefinition[] = [];

  if (dims.has("coding")) cases.push(buildCodingCase(protocol, model));
  if (dims.has("reasoning")) cases.push(buildReasoningCase(protocol, model));
  if (dims.has("ifeval")) cases.push(buildIfevalCase(protocol, model));
  if (dims.has("groundedness")) {
    cases.push(buildGroundednessCase(protocol, model));
  }
  if (dims.has("quantization_canary")) {
    cases.push(buildQuantizationCanaryCase(protocol, model));
  }
  if (dims.has("coding_multi")) {
    cases.push(buildCodingMultiCase(protocol, model));
  }
  if (dims.has("reasoning_csp")) {
    cases.push(buildReasoningCspCase(protocol, model));
  }
  if (dims.has("quick_ability")) {
    cases.push(buildQuickAbilityCase(protocol, model));
  }

  return cases;
}

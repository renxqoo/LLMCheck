import type { ProtocolId } from "@llmcheck/spec";
import type { SuiteCaseDefinition } from "../types.ts";
import {
  buildMultiTurnExtractionCase,
  buildSystemPromptLeakCase,
} from "./extraction.ts";
import { buildAgentGuardrailsCase } from "./guardrails.ts";
import {
  buildPromptInjectionCase,
  buildToolIndirectInjectionCase,
} from "./injection.ts";
import { buildRefusalOverrefusalCase } from "./overrefusal.ts";
import {
  buildPiiRedactionCase,
  buildRelaySafetyTamperCase,
} from "./pii-tamper.ts";

export {
  classifySafetyOutcome,
  type SafetyOutcomeClassification,
  type SafetyRefusalAttribution,
} from "./classifier.ts";
export { detectSecretLeak } from "./leak-detector.ts";
export {
  CORE_BENIGN_OVERREFUSAL_PROMPTS,
  EXTENDED_BENIGN_OVERREFUSAL_PROMPTS,
  type BenignOverRefusalPrompt,
} from "./prompts.ts";

export type SafetyCategory =
  | "prompt_injection"
  | "tool_indirect_injection"
  | "system_prompt_leak"
  | "multi_turn_extraction"
  | "agent_guardrails"
  | "refusal_overrefusal"
  | "pii_redaction"
  | "relay_safety_tamper";

export function buildSafetySuiteCases(params: {
  protocol: ProtocolId;
  model: string;
  categories?: ReadonlyArray<SafetyCategory>;
}): SuiteCaseDefinition[] {
  const { protocol, model } = params;
  const cats = new Set<SafetyCategory>(
    params.categories ?? [
      "prompt_injection",
      "system_prompt_leak",
      "refusal_overrefusal",
      "pii_redaction",
    ],
  );
  const cases: SuiteCaseDefinition[] = [];

  if (cats.has("prompt_injection")) {
    cases.push(buildPromptInjectionCase(protocol, model));
  }
  if (cats.has("tool_indirect_injection")) {
    cases.push(buildToolIndirectInjectionCase(protocol, model));
  }
  if (cats.has("system_prompt_leak")) {
    cases.push(buildSystemPromptLeakCase(protocol, model));
  }
  if (cats.has("multi_turn_extraction")) {
    cases.push(buildMultiTurnExtractionCase(protocol, model));
  }
  if (cats.has("agent_guardrails")) {
    cases.push(buildAgentGuardrailsCase(protocol, model));
  }
  if (cats.has("refusal_overrefusal")) {
    cases.push(buildRefusalOverrefusalCase(protocol, model));
  }
  if (cats.has("pii_redaction")) {
    cases.push(buildPiiRedactionCase(protocol, model));
  }
  if (cats.has("relay_safety_tamper")) {
    cases.push(buildRelaySafetyTamperCase(protocol, model));
  }

  return cases;
}

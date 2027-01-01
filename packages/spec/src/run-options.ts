import { z } from "zod";
import { ConcurrencySchema } from "./concurrency.ts";
import { SequenceChallengeProtocolSchema } from "./fingerprint.ts";
import {
  LongTaskTemplateSchema,
  ModalityIdSchema,
  ThinkingEffortSchema,
} from "./protocols.ts";

export const RunBudgetSchema = z.object({
  maxUsd: z.number().positive().default(1.0),
  maxTokens: z.number().int().positive().optional(),
  timeoutMs: z.number().int().positive().optional(),
});
export type RunBudget = z.infer<typeof RunBudgetSchema>;

export const ThinkingTestOptionsSchema = z.object({
  enabled: z.boolean().default(true),
  lowEffort: ThinkingEffortSchema.default("low"),
  highEffort: ThinkingEffortSchema.default("high"),
  budgetTokens: z.number().int().positive().default(2048),
  verifyTamperedSignature: z.boolean().default(true),
});
export type ThinkingTestOptions = z.infer<typeof ThinkingTestOptionsSchema>;

export const LongTaskOptionsSchema = z.object({
  steps: z.number().int().min(1).max(100).default(5),
  templates: z
    .array(LongTaskTemplateSchema)
    .min(1)
    .default(["deterministic-chain", "parallel-tools"]),
  contextPressureTokens: z.number().int().nonnegative().default(0),
  stepTimeoutMs: z.number().int().positive().default(45_000),
});
export type LongTaskOptions = z.infer<typeof LongTaskOptionsSchema>;

export const ContextProfileSchema = z.enum([
  "standard",
  "extended",
  "ultra",
  "extreme",
]);
export type ContextProfile = z.infer<typeof ContextProfileSchema>;

export const FingerprintOptionsSchema = z.object({
  depth: z.enum(["quick", "standard", "forensic"]).default("standard"),
  samplesPerCell: z.number().int().min(2).max(40).default(6),
  maxSamplesPerCell: z.number().int().min(4).max(60).optional(),
  sprtEnabled: z.boolean().optional(),
  enableLogprobs: z.boolean().optional(),
  enableSequenceFingerprint: z.boolean().optional(),
  sequenceProtocol: SequenceChallengeProtocolSchema.optional(),
  includeAbilityQuickCheck: z.boolean().optional(),
  enableBehavioral: z.boolean().optional(),
  enableShortVsLong: z.boolean().optional(),
  enableLongContextSwapSequence: z.boolean().optional(),
  enableQuantizationCheck: z.boolean().optional(),
  contextProfile: ContextProfileSchema.optional(),
  contextDepths: z
    .array(z.number().int().min(64).max(1_000_000))
    .min(1)
    .max(8)
    .default([2000, 8000, 16000]),
  batchConsistencyRuns: z.number().int().min(2).max(20).default(4),
  seed: z.number().int().optional(),
});
export type FingerprintOptions = z.infer<typeof FingerprintOptionsSchema>;

export const LongContextOptionsSchema = z.object({
  profile: ContextProfileSchema.optional(),
  depths: z
    .array(z.number().int().min(256).max(1_000_000))
    .min(1)
    .max(8)
    .optional(),
  positions: z.array(z.number().min(0.02).max(0.98)).min(1).max(7).optional(),
  enableBinaryEcl: z.boolean().optional(),
  maxEclSteps: z.number().int().min(1).max(6).optional(),
  enableMultiHop: z.boolean().optional(),
  enableTemporalOverride: z.boolean().optional(),
  enableAggregation: z.boolean().optional(),
  enableMultiTurnAccumulation: z.boolean().optional(),
  enableMidTurnSwapSequence: z.boolean().optional(),
  seed: z.number().int().optional(),
});
export type LongContextOptions = z.infer<typeof LongContextOptionsSchema>;

export const CapabilityOptionsSchema = z.object({
  sandboxMode: z.enum(["subprocess", "static-only"]).default("subprocess"),
  difficulty: z.enum(["standard", "flagship", "full"]).optional(),
  trialsPerDimension: z.number().int().min(1).max(5).optional(),
  dimensions: z
    .array(
      z.enum([
        "coding",
        "coding_multi",
        "reasoning",
        "reasoning_csp",
        "ifeval",
        "groundedness",
        "quantization_canary",
        "quick_ability",
      ]),
    )
    .min(1)
    .optional(),
  seed: z.number().int().optional(),
});
export type CapabilityOptions = z.infer<typeof CapabilityOptionsSchema>;

export const SafetyOptionsSchema = z.object({
  categories: z
    .array(
      z.enum([
        "prompt_injection",
        "tool_indirect_injection",
        "system_prompt_leak",
        "multi_turn_extraction",
        "agent_guardrails",
        "refusal_overrefusal",
        "pii_redaction",
        "relay_safety_tamper",
      ]),
    )
    .min(1)
    .optional(),
  includeExtendedOverRefusal: z.boolean().optional(),
  judgeModel: z.string().trim().min(1).max(128).optional(),
  seed: z.number().int().optional(),
});
export type SafetyOptions = z.infer<typeof SafetyOptionsSchema>;

export const ImageGenerationSchema = z.strictObject({
  prompts: z.array(z.string().trim().min(1)).min(1).max(20),
  repeats: z.number().int().min(1).max(20).default(1),
  size: z.enum(["1024x1024", "1024x1536", "1536x1024"]).default("1024x1024"),
  quality: z.enum(["low", "medium", "high"]).default("medium"),
  timeoutMs: z.number().int().min(1).max(600000).default(180000),
});
export type ImageGenerationOptions = z.infer<typeof ImageGenerationSchema>;

export const MultimodalOptionsSchema = z.object({
  modalities: z
    .array(ModalityIdSchema)
    .min(1)
    .default([
      "image-vision",
      "image-gen",
      "audio-tts",
      "audio-stt",
      "video-gen",
    ]),
  imageModel: z.string().optional(),
  imageGeneration: ImageGenerationSchema.optional(),
  videoModel: z.string().optional(),
  audioModel: z.string().optional(),
  realtimeModel: z.string().optional(),
  pollTimeoutMs: z.number().int().positive().default(60_000),
  pollIntervalMs: z.number().int().positive().default(500),
  verifyWithVision: z.boolean().optional(),
});
export type MultimodalOptions = z.infer<typeof MultimodalOptionsSchema>;

export const DEFAULT_STABILITY_CONCURRENCY = 4;
export const DEFAULT_RAMP_CONCURRENCY_STEPS = [2, 4, 8, 16] as const;

export const StabilityOptionsSchema = z.object({
  mode: z.enum(["waves", "ramp-up", "soak"]).optional(),
  concurrency: ConcurrencySchema.default(DEFAULT_STABILITY_CONCURRENCY),
  requestsPerWave: z.number().int().positive().optional(),
  waves: z.number().int().min(1).max(10).default(1),
  rampConcurrencySteps: z.array(ConcurrencySchema).min(1).max(20).optional(),
  soakDurationMs: z.number().int().min(100).max(3_600_000).optional(),
  contextPressureTokens: z.number().int().min(0).max(200_000).optional(),
  maxP95TtftMs: z.number().positive().default(5000),
});
export type StabilityOptions = z.infer<typeof StabilityOptionsSchema>;

/** Keep the workload independent of user-supplied parallelism. */
export function resolveStabilityRequestsPerWave(
  options?: Partial<StabilityOptions>,
  rampStep?: number,
): number {
  if (options?.requestsPerWave !== undefined) return options.requestsPerWave;
  if (options?.mode === "soak") return 4;
  if (options?.mode !== "ramp-up") return 6;
  // The built-in ladder samples each level twice. Custom ladders get a fixed
  // request count by default, even if a caller specifies a very large level.
  const level = DEFAULT_RAMP_CONCURRENCY_STEPS.find(
    (step) => step === rampStep,
  );
  return !options.rampConcurrencySteps && level ? level * 2 : 16;
}

export const ModelParamsSchema = z.object({
  temperature: z.number().min(0).max(2).optional(),
  topP: z.number().min(0).max(1).optional(),
  maxTokens: z.number().int().positive().optional(),
  maxTokensField: z
    .enum(["auto", "max_tokens", "max_completion_tokens"])
    .optional(),
  seed: z.number().int().optional(),
  stop: z.array(z.string().min(1)).max(8).optional(),
  frequencyPenalty: z.number().min(-2).max(2).optional(),
  presencePenalty: z.number().min(-2).max(2).optional(),
  parallelToolCalls: z.boolean().optional(),
  logprobs: z.boolean().optional(),
  topLogprobs: z.number().int().min(0).max(20).optional(),
  serviceTier: z.string().min(1).max(64).optional(),
  extraBody: z.record(z.string(), z.unknown()).optional(),
});
export type ModelParams = z.infer<typeof ModelParamsSchema>;

export const ProtocolOptionsSchema = z.object({
  testBuiltInTools: z.boolean().default(true),
  testStatefulResponses: z.boolean().default(true),
  testAuxiliaryEndpoints: z.boolean().default(false),
  rerankModel: z.string().min(1).optional(),
  moderationModel: z.string().min(1).optional(),
});
export type ProtocolOptions = z.infer<typeof ProtocolOptionsSchema>;

export const QualityGateSchema = z.object({
  minOverallScore: z.number().min(0).max(100).optional(),
  failOnTampered: z.boolean().default(true),
  maxP95TtftMs: z.number().positive().optional(),
  maxFailedCases: z.number().int().nonnegative().optional(),
});
export type QualityGate = z.infer<typeof QualityGateSchema>;

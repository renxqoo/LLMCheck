import { z } from "zod";
import { ConcurrencySchema } from "./concurrency.ts";
import { HttpUrlSchema, ProtocolIdSchema } from "./protocols.ts";
import { TargetConnectionSchema } from "./target.ts";

export const FingerprintVerdictLevelSchema = z.enum([
  "verified_genuine",
  "likely_genuine",
  "inconclusive",
  "suspicious",
  "confirmed_tampered_or_substituted",
]);
export type FingerprintVerdictLevel = z.infer<
  typeof FingerprintVerdictLevelSchema
>;

export const FingerprintLayerIdSchema = z.enum([
  "L0_logprob_distribution",
  "L1_crypto_signature",
  "L2_tokenizer_metadata",
  "L3_single_token_jsd",
  "L3s_sequence_fingerprint",
  "L4_dynamic_anti_fraud",
  "L4b_behavioral_quantization",
  "L5_dynamic_capability",
]);
export type FingerprintLayerId = z.infer<typeof FingerprintLayerIdSchema>;

export const FingerprintLayerEvidenceSchema = z.object({
  layer: FingerprintLayerIdSchema,
  status: z.enum(["pass", "warn", "fail", "skipped"]),
  weight: z.number().min(0).max(1),
  confidence: z.number().min(0).max(1),
  summary: z.string(),
  details: z.record(z.string(), z.unknown()).default({}),
  wireIds: z.array(z.string()).default([]),
});
export type FingerprintLayerEvidence = z.infer<
  typeof FingerprintLayerEvidenceSchema
>;

export const ModelMatchCandidateSchema = z.object({
  modelId: z.string(),
  family: z.string(),
  jsdDistance: z.number().nonnegative(),
  similarity: z.number().min(0).max(1),
  posteriorProbability: z.number().min(0).max(1).optional(),
  engineScores: z
    .object({
      logprob: z.number().min(0).max(1).optional(),
      singleToken: z.number().min(0).max(1).optional(),
      sequence: z.number().min(0).max(1).optional(),
      tokenizer: z.number().min(0).max(1).optional(),
      behavioral: z.number().min(0).max(1).optional(),
    })
    .optional(),
});
export type ModelMatchCandidate = z.infer<typeof ModelMatchCandidateSchema>;

export const FingerprintStatisticalSummarySchema = z.object({
  meanRawJsd: z.number().min(0).max(1).optional(),
  meanSmoothedJsd: z.number().min(0).max(1).optional(),
  bootstrapCi95: z.tuple([z.number(), z.number()]).optional(),
  permutationPValue: z.number().min(0).max(1).optional(),
  sprtDecision: z
    .enum(["accept_same", "reject_different", "continue"])
    .optional(),
  logprobKl: z.number().nonnegative().optional(),
  logprobJsd: z.number().min(0).max(1).optional(),
  tokenizerCosine: z.number().min(-1).max(1).optional(),
  behavioralSimilarity: z.number().min(0).max(1).optional(),
  shortVsLongJsd: z.number().min(0).max(1).optional(),
  splitBatchJsd: z.number().min(0).max(1).optional(),
  quantizationConsistency: z.number().min(0).max(1).optional(),
  sequenceTopMargin: z.number().optional(),
  sequenceDecision: z.string().optional(),
  sequenceModelLike: z.boolean().optional(),
  sequenceBankSource: z.string().optional(),
});
export type FingerprintStatisticalSummary = z.infer<
  typeof FingerprintStatisticalSummarySchema
>;

export const FingerprintReportSchema = z.object({
  claimedModel: z.string(),
  protocol: ProtocolIdSchema,
  verdict: FingerprintVerdictLevelSchema,
  confidence: z.number().min(0).max(1),
  authenticityScore: z.number().min(0).max(100),
  fullBloodScore: z.number().min(0).max(100).optional(),
  statisticalSummary: FingerprintStatisticalSummarySchema.optional(),
  topCandidates: z.array(ModelMatchCandidateSchema).default([]),
  layers: z.array(FingerprintLayerEvidenceSchema).default([]),
  flags: z.array(z.string()).default([]),
});
export type FingerprintReport = z.infer<typeof FingerprintReportSchema>;

export const CellDistributionSchema = z
  .record(z.string().max(64), z.number().finite().nonnegative())
  .refine((r) => Object.keys(r).length <= 128, {
    message: "Cell distribution cannot exceed 128 distinct tokens",
  });
export type CellDistribution = z.infer<typeof CellDistributionSchema>;

export const QuantizationBaselineSchema = z.object({
  determinismRate: z.number().min(0).max(1),
  meanTopMargin: z.number().nonnegative().optional(),
  meanEntropy: z.number().nonnegative().optional(),
  canaryPassRate: z.number().min(0).max(1).optional(),
});
export type QuantizationBaseline = z.infer<typeof QuantizationBaselineSchema>;

export const ModelFingerprintProfileSchema = z.object({
  schemaVersion: z.number().int().min(1).max(10).optional(),
  modelId: z.string().trim().min(1).max(128),
  family: z.string().trim().min(1).max(64),
  aliases: z.array(z.string().trim().min(1).max(128)).max(32).default([]),
  source: z.enum(["builtin-open", "calibrated-official", "community"]),
  version: z.string().max(32).default("1.0.0"),
  tokenizerVector: z.array(z.number().int().positive()).max(32).optional(),
  tokenizerDeltaVector: z.array(z.number().int()).max(32).optional(),
  expectedIdPrefix: z.string().max(32).optional(),
  supportsCryptoSignature: z.boolean().default(false),
  singleTokenCells: z
    .record(z.string().max(64), CellDistributionSchema)
    .refine((r) => Object.keys(r).length <= 64, {
      message: "singleTokenCells cannot exceed 64 cells",
    }),
  logprobPriors: z
    .record(z.string().max(64), CellDistributionSchema)
    .refine((r) => Object.keys(r).length <= 64, {
      message: "logprobPriors cannot exceed 64 probes",
    })
    .optional(),
  behavioralFeatures: z
    .record(z.string().max(64), z.number().finite())
    .refine((r) => Object.keys(r).length <= 64, {
      message: "behavioralFeatures cannot exceed 64 features",
    })
    .optional(),
  quantizationBaseline: QuantizationBaselineSchema.optional(),
  capabilityBaseline: z
    .record(z.string().max(64), z.number().min(0).max(1))
    .optional(),
  updatedAt: z.string().max(64),
});
export type ModelFingerprintProfile = z.infer<
  typeof ModelFingerprintProfileSchema
>;

export const ProfileBundleSchema = z.object({
  bundleVersion: z.literal("2.0.0").default("2.0.0"),
  exportedAt: z.string().max(64),
  profiles: z.array(ModelFingerprintProfileSchema).max(100),
});
export type ProfileBundle = z.infer<typeof ProfileBundleSchema>;

export const CalibrateInputSchema = TargetConnectionSchema.safeExtend({
  protocol: ProtocolIdSchema,
  modelId: z.string().min(1),
  family: z.string().min(1),
  samplesPerCell: z.number().int().min(3).max(50).default(10),
  cells: z.array(z.string().min(1)).optional(),
  includeLogprobs: z.boolean().optional(),
  includeBehavioral: z.boolean().optional(),
  includeQuantization: z.boolean().optional(),
});
export type CalibrateInput = z.infer<typeof CalibrateInputSchema>;

export const BlindTestProbeSchema = z.object({
  id: z.string().min(1),
  category: z.enum([
    "single_token",
    "formatting",
    "token_trap",
    "lexical_prior",
    "reasoning_style",
  ]),
  prompt: z.string().min(1),
});
export type BlindTestProbe = z.infer<typeof BlindTestProbeSchema>;

export const BlindTestPacketSchema = z.object({
  sessionId: z.string().min(1),
  createdAt: z.string(),
  instructions: z.string(),
  combinedPrompt: z.string(),
  probes: z.array(BlindTestProbeSchema).min(1),
});
export type BlindTestPacket = z.infer<typeof BlindTestPacketSchema>;

export const BlindTestPacketRequestSchema = z.object({
  sessionId: z
    .string()
    .trim()
    .regex(
      /^[a-zA-Z0-9_-]{1,64}$/,
      "sessionId must be 1-64 alphanumeric, '_' or '-' chars",
    )
    .optional(),
});
export type BlindTestPacketRequest = z.infer<
  typeof BlindTestPacketRequestSchema
>;

export const BlindTestSubmitSchema = z.object({
  sessionId: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9_-]{1,64}$/)
    .optional(),
  claimedModel: z.string().trim().max(128).optional(),
  /** Either raw combined pasted text with [P1]..[Pn] markers or explicit probeId -> response map */
  rawResponse: z.string().max(64_000).optional(),
  responses: z.record(z.string().max(16), z.string().max(16_000)).optional(),
});
export type BlindTestSubmit = z.infer<typeof BlindTestSubmitSchema>;

export const BlindTestAnalysisSchema = z.object({
  claimedModel: z.string().optional(),
  matchedCount: z.number().int().nonnegative(),
  totalProbes: z.number().int().positive(),
  extractedFeatures: z.record(z.string(), z.number()),
  topCandidates: z.array(ModelMatchCandidateSchema),
  verdict: FingerprintVerdictLevelSchema,
  confidence: z.number().min(0).max(1),
  confidenceCapReason: z.string(),
  evidence: z.array(z.string()),
});
export type BlindTestAnalysis = z.infer<typeof BlindTestAnalysisSchema>;

// -------------------- Detector v3 (Sequence Fingerprint + Companion Quick Check) --------------------

export const SequenceChallengeProtocolSchema = z.enum([
  "adaptive128-v2",
  "multilingual-random-v1",
]);
export type SequenceChallengeProtocol = z.infer<
  typeof SequenceChallengeProtocolSchema
>;

export const DetectorBankSourceSchema = z.enum([
  "synced-open",
  "custom-enrolled",
  "builtin-starter",
]);
export type DetectorBankSource = z.infer<typeof DetectorBankSourceSchema>;

export const LocalShellKindSchema = z.enum(["bash", "powershell"]);
export type LocalShellKind = z.infer<typeof LocalShellKindSchema>;

export const SequenceChallengeQuestionSchema = z.object({
  id: z.string().min(1),
  language: z.string().min(2).max(12),
  expectedCount: z.number().int().min(80).max(500),
  prompt: z.string().min(1),
});
export type SequenceChallengeQuestion = z.infer<
  typeof SequenceChallengeQuestionSchema
>;

export const SequenceChallengeSetSchema = z.object({
  schema: z.literal("llmcheck-seq-challenge-v1"),
  protocol: SequenceChallengeProtocolSchema,
  seed: z.string().regex(/^[a-f0-9]{64}$/),
  rulesVersion: z.string().min(1),
  challengeHash: z.string().regex(/^[a-f0-9]{64}$/),
  createdAt: z.string(),
  questions: z.array(SequenceChallengeQuestionSchema).min(2).max(3),
});
export type SequenceChallengeSet = z.infer<typeof SequenceChallengeSetSchema>;

export const SequenceOutputDiagnosticSchema = z.object({
  index: z.number().int().nonnegative(),
  parsedNumbers: z.number().int().nonnegative(),
  expectedCount: z.number().int().positive(),
  minimumNumbers: z.number().int().positive(),
  accepted: z.boolean(),
  usedNumbers: z.number().int().nonnegative(),
  extraNumbers: z.number().int().nonnegative(),
  rawOutOfRangeCount: z.number().int().nonnegative(),
  unwrappedFormat: z.enum(["plain", "json", "sse"]).optional(),
  extractedUsage: z
    .object({
      inputTokens: z.number().int().nonnegative().optional(),
      outputTokens: z.number().int().nonnegative().optional(),
      reasoningTokens: z.number().int().nonnegative().optional(),
      echoedModel: z.string().optional(),
      frameCount: z.number().int().nonnegative().optional(),
    })
    .optional(),
});
export type SequenceOutputDiagnostic = z.infer<
  typeof SequenceOutputDiagnosticSchema
>;

export const SequenceShapeMetricsSchema = z.object({
  autocorrelation: z.number(),
  smallStepShare: z.number().min(0).max(1),
  nearbyPairShare: z.number().min(0).max(1),
  modelLike: z.boolean(),
});
export type SequenceShapeMetrics = z.infer<typeof SequenceShapeMetricsSchema>;

export const SequenceCandidateSchema = z.object({
  modelId: z.string(),
  displayName: z.string(),
  family: z.string(),
  familyName: z.string(),
  score: z.number(),
  similarity: z.number().min(0).max(1),
  probability: z.number().min(0).max(1).nullable().optional(),
  mergedGroupId: z.string().optional(),
});
export type SequenceCandidate = z.infer<typeof SequenceCandidateSchema>;

export const AbilityQuickCheckItemSchema = z.object({
  id: z.string(),
  title: z.string(),
  passed: z.boolean(),
  score: z.number().min(0).max(1),
  summary: z.string(),
  latencyMs: z.number().nonnegative().optional(),
});
export type AbilityQuickCheckItem = z.infer<typeof AbilityQuickCheckItemSchema>;

export const AbilityQuickCheckSummarySchema = z.object({
  overallScore: z.number().min(0).max(1),
  passedCount: z.number().int().nonnegative(),
  totalCount: z.number().int().positive(),
  items: z.array(AbilityQuickCheckItemSchema),
});
export type AbilityQuickCheckSummary = z.infer<
  typeof AbilityQuickCheckSummarySchema
>;

export const SequenceDetectorAnalysisSchema = z.object({
  schema: z.literal("llmcheck-detector-v3"),
  protocol: SequenceChallengeProtocolSchema,
  claimedModel: z.string().optional(),
  challengeHash: z.string().optional(),
  decision: z.enum([
    "ranked",
    "partial",
    "not_model",
    "unscorable",
    "out_of_bank",
  ]),
  usedOutputs: z.number().int().nonnegative(),
  diagnostics: z.array(SequenceOutputDiagnosticSchema),
  sequenceShape: SequenceShapeMetricsSchema.nullable(),
  primaryCandidates: z.array(SequenceCandidateSchema),
  supplementalCandidates: z.array(SequenceCandidateSchema),
  topMargin: z.number().nullable(),
  mergedGroup: z
    .object({
      id: z.string(),
      members: z.array(z.string()),
      label: z.string(),
    })
    .nullable()
    .optional(),
  followup: z.object({
    recommended: z.boolean(),
    reasons: z.array(z.string()),
  }),
  coverage: z.object({
    status: z.enum([
      "enrolled",
      "shared-reference",
      "not-enrolled",
      "not-ranked",
    ]),
    bankSource: DetectorBankSourceSchema,
    bankVersion: z.string(),
    bankModelCount: z.number().int().nonnegative(),
    claimedEnrolled: z.boolean(),
  }),
  probabilityScope: z.enum(["reference-closed-set", "unavailable"]),
  verdict: FingerprintVerdictLevelSchema,
  confidence: z.number().min(0).max(1),
  evidence: z.array(z.string()),
  abilityQuickCheck: AbilityQuickCheckSummarySchema.optional(),
});
export type SequenceDetectorAnalysis = z.infer<
  typeof SequenceDetectorAnalysisSchema
>;

export const SequenceChallengeRequestSchema = z.object({
  protocol: SequenceChallengeProtocolSchema.default("adaptive128-v2"),
  seed: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});
export type SequenceChallengeRequest = z.infer<
  typeof SequenceChallengeRequestSchema
>;

export const SequenceAnalyzeInputSchema = z.object({
  protocol: SequenceChallengeProtocolSchema.default("adaptive128-v2"),
  claimedModel: z.string().trim().max(128).optional(),
  challenge: SequenceChallengeSetSchema.optional(),
  outputs: z
    .array(
      z.object({
        text: z.string().max(2_000_000),
        expectedCount: z.number().int().min(80).max(500).optional(),
      }),
    )
    .min(1)
    .max(3),
});
export type SequenceAnalyzeInput = z.infer<typeof SequenceAnalyzeInputSchema>;

export const LocalShellCommandInputSchema = z.object({
  shell: LocalShellKindSchema.default("bash"),
  protocol: ProtocolIdSchema.default("openai-chat"),
  baseUrl: HttpUrlSchema,
  model: z.string().trim().min(1).max(128),
  prompt: z.string().min(1).max(8000),
  stream: z.boolean().default(true),
  reasoningEffort: z
    .enum(["default", "none", "low", "medium", "high"])
    .default("default"),
});
export type LocalShellCommandInput = z.infer<
  typeof LocalShellCommandInputSchema
>;

export const LocalShellCommandOutputSchema = z.object({
  shell: LocalShellKindSchema,
  protocol: ProtocolIdSchema,
  command: z.string(),
  notes: z.string(),
});
export type LocalShellCommandOutput = z.infer<
  typeof LocalShellCommandOutputSchema
>;

export const DetectorBankStatusSchema = z.object({
  source: DetectorBankSourceSchema,
  version: z.string(),
  bankDir: z.string(),
  modelCount: z.number().int().nonnegative(),
  customEnrolledModels: z.array(z.string()),
  models: z.array(
    z.object({
      modelId: z.string(),
      displayName: z.string(),
      family: z.string(),
      familyName: z.string(),
      responseCount: z.number().int().nonnegative(),
      source: DetectorBankSourceSchema,
      mergedGroupId: z.string().optional(),
    }),
  ),
  notice: z.string(),
});
export type DetectorBankStatus = z.infer<typeof DetectorBankStatusSchema>;

const DetectorCheckSettings = TargetConnectionSchema.safeExtend({
  protocol: ProtocolIdSchema.default("openai-chat"),
  sequenceProtocol: SequenceChallengeProtocolSchema.optional(),
  mode: z.enum(["standard", "precision"]).default("standard"),
  includeAbilityQuickCheck: z.boolean().default(false),
  seed: z.number().int().optional(),
});
export const DetectorCheckInputSchema = DetectorCheckSettings.safeExtend({
  claimedModel: z.string().trim().min(1).max(128),
});
export type DetectorCheckInput = z.infer<typeof DetectorCheckInputSchema>;
// The engine requires a resolved protocol. Detection settings can use defaults.
export type DetectorCheckRequest = z.input<typeof DetectorCheckInputSchema> &
  Pick<DetectorCheckInput, "protocol">;

const DetectorEnrollSettings = TargetConnectionSchema.safeExtend({
  protocol: ProtocolIdSchema.default("openai-chat"),
  samples: z.number().int().min(3).max(40).default(12),
  sequenceProtocol: SequenceChallengeProtocolSchema.default("adaptive128-v2"),
});
export const DetectorEnrollInputSchema = DetectorEnrollSettings.safeExtend({
  modelId: z.string().trim().min(1).max(128),
  displayName: z.string().trim().min(1).max(128).optional(),
  family: z.string().trim().min(1).max(64),
  familyName: z.string().trim().min(1).max(64).optional(),
});
export type DetectorEnrollInput = z.infer<typeof DetectorEnrollInputSchema>;

// One HTTP stream per batch. Individual IDs are checked against the single-model
// schema at dispatch, so one unsupported ID does not reject its siblings.
const BatchModelId = z.string().trim().min(1);
export const DetectorBatchSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("check"),
    settings: DetectorCheckSettings,
    models: z.array(BatchModelId).min(1),
    concurrency: ConcurrencySchema,
  }),
  z.strictObject({
    kind: z.literal("enroll"),
    settings: DetectorEnrollSettings,
    models: z
      .array(
        z.object({
          modelId: BatchModelId,
          family: DetectorEnrollInputSchema.shape.family,
        }),
      )
      .min(1),
    concurrency: ConcurrencySchema,
  }),
]);
export type DetectorBatchRequest = z.input<typeof DetectorBatchSchema>;

export const DetectorSyncInputSchema = z.object({
  manifestUrl: HttpUrlSchema.optional(),
  allowOverwrite: z.boolean().default(true),
});
export type DetectorSyncInput = z.infer<typeof DetectorSyncInputSchema>;

export const TokenizerSyncInputSchema = z.object({
  slugs: z.array(z.string().min(1)).optional(),
  mirrorBaseUrl: HttpUrlSchema.optional(),
});
export type TokenizerSyncInput = z.infer<typeof TokenizerSyncInputSchema>;

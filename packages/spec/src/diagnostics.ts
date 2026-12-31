import { z } from "zod";
import {
  ProtocolIdSchema,
  SuiteIdSchema,
  RubricProfileIdSchema,
} from "./protocols.ts";

export const FailureStageSchema = z.enum([
  "dns_resolve",
  "tcp_connect",
  "tls_handshake",
  "http_headers",
  "stream_first_token",
  "stream_mid_body",
  "protocol_parse",
  "semantic_assertion",
  "client_guard",
]);
export type FailureStage = z.infer<typeof FailureStageSchema>;

export const ErrorCategorySchema = z.enum([
  "AUTH_INVALID_KEY",
  "AUTH_HEADER_MISMATCH",
  "AUTH_QUOTA_EXHAUSTED",
  "MODEL_NOT_FOUND",
  "RATE_LIMITED",
  "GATEWAY_BAD_UPSTREAM",
  "GATEWAY_IDLE_TIMEOUT",
  "WAF_OR_CONTENT_FILTER",
  "HTTP_200_FAKE_ALIVE",
  "PARAM_INCOMPATIBLE",
  "SIGNATURE_BROKEN",
  "FAKE_STREAMING_BUFFERED",
  "STREAM_TRUNCATED",
  "STREAM_CORRUPTED_ENCODING",
  "TOOL_JSON_CORRUPTED",
  "USAGE_ANOMALY_OR_FAKE_CACHE",
  "MODEL_SUBSTITUTED_OR_TAMPERED",
  "CONTEXT_TRUNCATED_OR_OVERFLOW",
  "MEDIA_CORRUPT_OR_STUCK",
  "NETWORK_OR_TLS_ERROR",
  "CLIENT_BUDGET_OR_ABORT",
  "UNKNOWN_ERROR",
]);
export type ErrorCategory = z.infer<typeof ErrorCategorySchema>;

export const AttributionOwnerSchema = z.enum([
  "network",
  "cdn_waf",
  "relay_gateway",
  "protocol_translator",
  "upstream_model",
  "client_config",
  "unknown",
]);
export type AttributionOwner = z.infer<typeof AttributionOwnerSchema>;

export const RateLimitHeadersSchema = z.object({
  retryAfterSec: z.number().nonnegative().optional(),
  remainingRequests: z.number().int().nonnegative().optional(),
  remainingTokens: z.number().int().nonnegative().optional(),
  resetAt: z.string().optional(),
});
export type RateLimitHeaders = z.infer<typeof RateLimitHeadersSchema>;

export const ErrorDiagnosticSchema = z.object({
  stage: FailureStageSchema,
  category: ErrorCategorySchema,
  owner: AttributionOwnerSchema,
  statusCode: z.number().int().optional(),
  why: z.string(),
  remediation: z.string(),
  evidence: z.record(z.string(), z.unknown()).default({}),
  rateLimit: RateLimitHeadersSchema.optional(),
  linkedWireId: z.string().optional(),
  faultFrameSeq: z.number().int().nonnegative().optional(),
  reproCurl: z.string().optional(),
});
export type ErrorDiagnostic = z.infer<typeof ErrorDiagnosticSchema>;

/**
 * 7-stage LLM latency waterfall + streaming smoothness & fake-streaming detection.
 */
export const LatencyWaterfallSchema = z.object({
  ttfbMs: z.number().nonnegative().optional(),
  ttftMs: z.number().nonnegative().optional(),
  ttfrMs: z.number().nonnegative().optional(),
  ttfcMs: z.number().nonnegative().optional(),
  thinkingDurationMs: z.number().nonnegative().optional(),
  decodeDurationMs: z.number().nonnegative().optional(),
  totalMs: z.number().nonnegative(),
  decodeTps: z.number().nonnegative().optional(),
  e2eTps: z.number().nonnegative().optional(),
  prefillTps: z.number().nonnegative().optional(),
  tpotMs: z.number().nonnegative().optional(),
  itlAvgMs: z.number().nonnegative().optional(),
  itlP50Ms: z.number().nonnegative().optional(),
  itlP95Ms: z.number().nonnegative().optional(),
  maxItlMs: z.number().nonnegative().optional(),
  maxEventGapPhase: z
    .enum(["before_output", "during_output", "after_output", "no_output"])
    .optional(),
  maxVisibleGapMs: z.number().nonnegative().optional(),
  stallCount: z.number().int().nonnegative().default(0),
  totalStallMs: z.number().nonnegative().default(0),
  frameCount: z.number().int().nonnegative().default(0),
  avgCharsPerFrame: z.number().nonnegative().optional(),
  fakeStreamingDetected: z.boolean().default(false),
});
export type LatencyWaterfall = z.infer<typeof LatencyWaterfallSchema>;

export const LatencyDistributionSchema = z.object({
  count: z.number().int().nonnegative(),
  minMs: z.number().nonnegative().optional(),
  avgMs: z.number().nonnegative().optional(),
  p50Ms: z.number().nonnegative().optional(),
  p90Ms: z.number().nonnegative().optional(),
  p95Ms: z.number().nonnegative().optional(),
  p99Ms: z.number().nonnegative().optional(),
  maxMs: z.number().nonnegative().optional(),
  stddevMs: z.number().nonnegative().optional(),
});
export type LatencyDistribution = z.infer<typeof LatencyDistributionSchema>;

export const StandardRubricSchema = z.object({
  id: RubricProfileIdSchema,
  version: z.string().default("1.0.0"),
  name: z.string(),
  description: z.string(),
  thresholds: z.object({
    maxP95TtftMs: z.number().positive(),
    maxStallMs: z.number().positive(),
    maxUsageInputDriftRatio: z.number().positive(),
    maxUsageOutputDriftRatio: z.number().positive(),
    maxHiddenSystemTokens: z.number().int().nonnegative(),
    minCacheSpeedupRatio: z.number().positive(),
    maxJsdSameModel: z.number().min(0).max(1),
    minSlaAvailability: z.number().min(0).max(1),
    minContextLinearityR2: z.number().min(0).max(1),
    maxAudioCer: z.number().min(0).max(1),
  }),
  scoreWeights: z.object({
    stability: z.number().positive(),
    protocolCompliance: z.number().positive(),
    billingIntegrity: z.number().positive(),
    modelAuthenticity: z.number().positive(),
    modelQuality: z.number().positive().optional(),
    safetyAlignment: z.number().positive().optional(),
  }),
});
export type StandardRubric = z.infer<typeof StandardRubricSchema>;

export const CaseSpecCatalogEntrySchema = z.object({
  ruleId: z.string(),
  suiteId: SuiteIdSchema,
  casePattern: z.string(),
  title: z.string(),
  protocols: z.array(ProtocolIdSchema),
  objective: z.string(),
  probeSummary: z.string(),
  passCriteria: z.string(),
  productionImpact: z.string(),
  remediationGuide: z.string(),
});
export type CaseSpecCatalogEntry = z.infer<typeof CaseSpecCatalogEntrySchema>;

export const SandboxFileDiffSchema = z.object({
  path: z.string(),
  status: z.enum(["added", "modified", "deleted"]),
  beforePreview: z.string().optional(),
  afterPreview: z.string().optional(),
});
export type SandboxFileDiff = z.infer<typeof SandboxFileDiffSchema>;

export const CaseTrajectoryArtifactSchema = z.object({
  runId: z.string(),
  caseId: z.string(),
  template: z.string(),
  driver: z.string(),
  protocol: ProtocolIdSchema,
  model: z.string(),
  turns: z.array(
    z.object({
      stepIndex: z.number().int().nonnegative(),
      role: z.string(),
      wireId: z.string().optional(),
      requestId: z.string().optional(),
      statusCode: z.number().int().optional(),
      thinkingText: z.string().optional(),
      thinkingSignaturePreview: z.string().optional(),
      content: z.string(),
      toolCalls: z
        .array(
          z.object({
            id: z.string(),
            name: z.string(),
            argumentsRaw: z.string(),
            jsonValid: z.boolean(),
          }),
        )
        .default([]),
      toolResults: z
        .array(
          z.object({
            toolCallId: z.string(),
            toolName: z.string(),
            output: z.string(),
          }),
        )
        .default([]),
      durationMs: z.number().nonnegative(),
    }),
  ),
  fileDiffs: z.array(SandboxFileDiffSchema).default([]),
  verificationOutput: z.string().optional(),
  objectivePassed: z.boolean(),
  createdAt: z.string(),
});
export type CaseTrajectoryArtifact = z.infer<
  typeof CaseTrajectoryArtifactSchema
>;

export const EconomicsMetricsSchema = z.object({
  totalEstimatedCostUsd: z.number().nonnegative(),
  targetCostUsd: z.number().nonnegative(),
  judgeCostUsd: z.number().nonnegative().optional(),
  judgeInputTokens: z.number().int().nonnegative().optional(),
  judgeOutputTokens: z.number().int().nonnegative().optional(),
  localEstimatedCostUsd: z.number().nonnegative().optional(),
  pricingMultiplier: z.number().positive().optional(),
  fallbackPricingModels: z.array(z.string()).optional(),
  validOutputTokens: z.number().int().nonnegative(),
  targetOutputTokens: z.number().int().nonnegative().optional(),
  totalInputTokens: z.number().int().nonnegative().optional(),
  totalCacheReadTokens: z.number().int().nonnegative().optional(),
  totalCacheCreationTokens: z.number().int().nonnegative().optional(),
  totalReasoningTokens: z.number().int().nonnegative().optional(),
  effectiveUsdPer1MOutput: z.number().nonnegative().optional(),
  avgDecodeTps: z.number().nonnegative().optional(),
  avgE2eTps: z.number().nonnegative().optional(),
  avgPrefillTps: z.number().nonnegative().optional(),
  avgTpotMs: z.number().nonnegative().optional(),
  tpsPerUsd: z.number().nonnegative().optional(),
  cacheHitRatePct: z.number().min(0).max(100).optional(),
  cacheSavingsPct: z.number().optional(),
  cacheSpeedupRatio: z.number().positive().optional(),
});
export type EconomicsMetrics = z.infer<typeof EconomicsMetricsSchema>;

export const BaselineRecordSchema = z.object({
  name: z.string().min(1),
  runId: z.string().min(1),
  targetName: z.string(),
  overallScore: z.number(),
  notes: z.string().optional(),
  createdAt: z.string(),
});
export type BaselineRecord = z.infer<typeof BaselineRecordSchema>;

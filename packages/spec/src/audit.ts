import { z } from "zod";
import {
  ErrorDiagnosticSchema,
  LatencyWaterfallSchema,
} from "./diagnostics.ts";
import {
  DriverIdSchema,
  ProtocolIdSchema,
  SuiteIdSchema,
} from "./protocols.ts";

export const UsageMetricsSchema = z.object({
  inputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
  toolInputTokens: z.number().int().nonnegative().optional(),
  reasoningTokens: z.number().int().nonnegative().optional(),
  cacheCreationInputTokens: z.number().int().nonnegative().optional(),
  cacheReadInputTokens: z.number().int().nonnegative().optional(),
  totalTokens: z.number().int().nonnegative().optional(),
  estimatedCostUsd: z.number().nonnegative().optional(),
});
export type UsageMetrics = z.infer<typeof UsageMetricsSchema>;

export const UsageAuditResultSchema = z.object({
  reported: UsageMetricsSchema,
  estimatedLocalInputTokens: z.number().int().nonnegative(),
  estimatedLocalOutputTokens: z.number().int().nonnegative(),
  tokenizerMethod: z
    .enum([
      "o200k_base",
      "cl100k_base",
      "hf_bpe",
      "hf_unigram",
      "native_api",
      "calibrated_anchor",
      "calibrated_heuristic",
    ])
    .optional(),
  tokenizerConfidence: z
    .enum(["exact", "native-api", "calibrated-anchor", "heuristic"])
    .optional(),
  billingRegression: z
    .object({
      slope: z.number(),
      intercept: z.number(),
      r2: z.number().min(0).max(1),
    })
    .optional(),
  inputDeltaRatio: z.number().optional(),
  outputDeltaRatio: z.number().optional(),
  cacheReadObserved: z.boolean().default(false),
  cacheSpeedupRatio: z.number().optional(),
  cacheSavingsPct: z.number().optional(),
  anomalies: z.array(z.string()).default([]),
});
export type UsageAuditResult = z.infer<typeof UsageAuditResultSchema>;

export const AssertionSeveritySchema = z.enum([
  "info",
  "warning",
  "error",
  "critical",
]);
export type AssertionSeverity = z.infer<typeof AssertionSeveritySchema>;

export const AssertionResultSchema = z.object({
  id: z.string().min(1),
  ruleId: z.string().optional(),
  name: z.string().min(1),
  passed: z.boolean(),
  severity: AssertionSeveritySchema.default("error"),
  formula: z.string().optional(),
  threshold: z.string().optional(),
  observedValue: z.union([z.string(), z.number()]).optional(),
  expected: z.string().optional(),
  actual: z.string().optional(),
  message: z.string(),
  linkedWireIds: z.array(z.string()).optional(),
  faultFrameSeq: z.number().int().nonnegative().optional(),
  reproCurl: z.string().optional(),
  diagnostic: ErrorDiagnosticSchema.optional(),
});
export type AssertionResult = z.infer<typeof AssertionResultSchema>;

export const CaseStatusSchema = z.enum([
  "passed",
  "flaky",
  "failed",
  "warning",
  "skipped",
  "error",
]);
export type CaseStatus = z.infer<typeof CaseStatusSchema>;

export const CaseResultSchema = z.object({
  id: z.string().min(1),
  runId: z.string().min(1),
  seq: z.number().int().nonnegative(),
  ruleId: z.string().optional(),
  suiteId: SuiteIdSchema,
  caseId: z.string().min(1),
  title: z.string().min(1),
  protocol: ProtocolIdSchema,
  driver: DriverIdSchema,
  model: z.string().min(1),
  status: CaseStatusSchema,
  attempts: z.number().int().positive().default(1),
  severity: AssertionSeveritySchema.default("info"),
  durationMs: z.number().nonnegative(),
  ttftMs: z.number().nonnegative().optional(),
  maxItlMs: z.number().nonnegative().optional(),
  tps: z.number().nonnegative().optional(),
  waterfall: LatencyWaterfallSchema.optional(),
  diagnostics: z.array(ErrorDiagnosticSchema).default([]),
  usage: UsageMetricsSchema.optional(),
  usageAudit: UsageAuditResultSchema.optional(),
  assertions: z.array(AssertionResultSchema).default([]),
  metrics: z.record(z.string(), z.unknown()).default({}),
  wireIds: z.array(z.string()).default([]),
  artifactId: z.string().optional(),
  reproCurl: z.string().optional(),
  error: z
    .object({
      code: z.string(),
      message: z.string(),
    })
    .optional(),
  createdAt: z.string(),
});
export type CaseResult = z.infer<typeof CaseResultSchema>;

export const DimensionScoreSchema = z.object({
  score: z.number().min(0).max(100),
  testedCount: z.number().int().nonnegative(),
  passedCount: z.number().int().nonnegative(),
  highlights: z.array(z.string()).default([]),
});
export type DimensionScore = z.infer<typeof DimensionScoreSchema>;

export const ScorecardSchema = z.object({
  overall: z.number().min(0).max(100),
  grade: z.enum(["A", "B", "C", "D", "F", "N/A"]),
  stability: DimensionScoreSchema,
  protocolCompliance: DimensionScoreSchema,
  billingIntegrity: DimensionScoreSchema,
  modelAuthenticity: DimensionScoreSchema,
  modelQuality: DimensionScoreSchema.optional(),
  safetyAlignment: DimensionScoreSchema.optional(),
});
export type Scorecard = z.infer<typeof ScorecardSchema>;

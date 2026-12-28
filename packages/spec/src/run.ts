import { ScenarioOptionsSchema } from "./scenarios.ts";
import { z } from "zod";
import { CaseResultSchema, ScorecardSchema } from "./audit.ts";
import {
  EconomicsMetricsSchema,
  LatencyDistributionSchema,
  StandardRubricSchema,
} from "./diagnostics.ts";
import {
  FingerprintReportSchema,
  SequenceChallengeProtocolSchema,
} from "./fingerprint.ts";
import {
  CURSOR_PROTOCOL,
  driverSupportsProtocol,
  isCursorTemplate,
  isCursorDriver,
  DriverIdSchema,
  DriverKindSchema,
  HttpUrlSchema,
  LongTaskTemplateSchema,
  ModalityIdSchema,
  PresetIdSchema,
  ProtocolIdSchema,
  RubricProfileIdSchema,
  SuiteIdSchema,
  ThinkingEffortSchema,
  usesAdaptiveThinking,
  TraceModeSchema,
} from "./protocols.ts";

export const RunBudgetSchema = z.object({
  maxUsd: z.number().positive().default(1.0),
  maxTokens: z.number().int().positive().default(500_000),
  timeoutMs: z.number().int().positive().default(300_000),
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

export const StabilityOptionsSchema = z.object({
  mode: z.enum(["waves", "ramp-up", "soak"]).optional(),
  concurrency: z.number().int().min(1).max(50).default(4),
  requestsPerWave: z.number().int().min(1).max(200).optional(),
  waves: z.number().int().min(1).max(10).default(1),
  rampConcurrencySteps: z
    .array(z.number().int().min(1).max(64))
    .min(1)
    .max(20)
    .optional(),
  soakDurationMs: z.number().int().min(100).max(3_600_000).optional(),
  contextPressureTokens: z.number().int().min(0).max(200_000).optional(),
  maxP95TtftMs: z.number().positive().default(5000),
});
export type StabilityOptions = z.infer<typeof StabilityOptionsSchema>;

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

const RunPlanFields = z.object({
  scenarios: ScenarioOptionsSchema.optional(),
  targetName: z.string().min(1).optional(),
  baseUrl: HttpUrlSchema.optional(),
  apiKey: z.string().min(1).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  queryParams: z.record(z.string(), z.string()).optional(),
  models: z.array(z.string().min(1)).min(1),
  protocols: z.array(ProtocolIdSchema).min(1).default(["openai-chat"]),
  crossProtocolMatrix: z.boolean().default(false),
  drivers: z.array(DriverIdSchema).min(1).default(["raw"]),
  preset: PresetIdSchema.default("standard"),
  suites: z.array(SuiteIdSchema).optional(),
  rubric: RubricProfileIdSchema.optional(),
  rubricOverrides: StandardRubricSchema.shape.thresholds.partial().optional(),
  traceMode: TraceModeSchema.optional(),
  flakeRetries: z.number().int().min(0).max(3).optional(),
  embeddingModel: z.string().min(1).optional(),
  concurrency: z.number().int().min(1).max(20).default(3),
  budget: RunBudgetSchema.optional(),
  modelParams: ModelParamsSchema.optional(),
  protocolOptions: ProtocolOptionsSchema.optional(),
  thinking: ThinkingTestOptionsSchema.optional(),
  longTask: LongTaskOptionsSchema.optional(),
  fingerprint: FingerprintOptionsSchema.optional(),
  longContext: LongContextOptionsSchema.optional(),
  capability: CapabilityOptionsSchema.optional(),
  safety: SafetyOptionsSchema.optional(),
  multimodal: MultimodalOptionsSchema.optional(),
  stability: StabilityOptionsSchema.optional(),
  qualityGate: QualityGateSchema.optional(),
  idempotencyKey: z.string().min(1).max(128).optional(),
});
export const RunPlanInputSchema = RunPlanFields.superRefine((plan, ctx) => {
  function invalid(message: string) {
    ctx.addIssue({ code: "custom", path: ["scenarios"], message });
  }
  if (plan.multimodal?.imageGeneration) {
    const mm = plan.multimodal;
    if (
      plan.suites?.length !== 1 ||
      plan.suites[0] !== "multimodal" ||
      mm.modalities.length !== 1 ||
      mm.modalities[0] !== "image-gen" ||
      mm.imageModel ||
      plan.drivers.length !== 1 ||
      plan.drivers[0] !== "openai-sdk" ||
      plan.crossProtocolMatrix ||
      plan.protocols.length !== 1 ||
      plan.protocols[0] !== "openai-chat" ||
      plan.scenarios ||
      new Set(plan.models).size !== plan.models.length
    )
      ctx.addIssue({
        code: "custom",
        path: ["multimodal", "imageGeneration"],
        message:
          "Use the multimodal suite with image-gen, openai-sdk and openai-chat only. Specify distinct image models in models instead of imageModel.",
      });
  }
  const cursor = plan.longTask?.templates.some(isCursorTemplate);
  if (cursor) {
    const agents = plan.drivers.filter(isCursorDriver);
    const protocols = new Set(agents.map((d) => CURSOR_PROTOCOL[d]));
    if (
      !plan.suites?.includes("long-task") ||
      !plan.longTask?.templates.every(isCursorTemplate) ||
      new Set(plan.longTask.templates).size !==
        plan.longTask.templates.length ||
      !agents.length ||
      agents.some((d) => !plan.protocols.includes(CURSOR_PROTOCOL[d])) ||
      plan.crossProtocolMatrix ||
      plan.longTask.contextPressureTokens ||
      (!plan.scenarios &&
        (agents.length !== plan.drivers.length ||
          protocols.size !== plan.protocols.length)) ||
      [plan.drivers, plan.protocols, plan.models].some(
        (values) => new Set<string>(values).size !== values.length,
      ) ||
      (plan.thinking?.enabled && plan.thinking.highEffort === "none")
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["longTask"],
        message:
          "Select distinct cursor-chain agents with their protocols: Pi and Codex use Responses, Claude uses Messages. Additional protocols and raw drivers require scenarios.",
      });
    }
  }
  if (!plan.scenarios) {
    if (plan.suites?.includes("scenario"))
      invalid("The scenario suite requires scenarios.cases");
    return;
  }
  if (plan.suites?.length && !plan.suites.includes("scenario"))
    invalid("Include scenario in suites or omit suites");
  if (plan.crossProtocolMatrix)
    invalid("Specify scenario protocols explicitly");
  const drivers = plan.drivers.filter((d) => !cursor || !isCursorDriver(d));
  const coreScenarioDrivers = new Set([
    "raw",
    "openai-sdk",
    "anthropic-sdk",
    "gemini-sdk",
  ]);
  if (!drivers.length || drivers.some((d) => !coreScenarioDrivers.has(d)))
    invalid(
      "Scenarios require raw or Core SDK drivers (openai-sdk, anthropic-sdk, gemini-sdk)",
    );
  for (const d of drivers) {
    if (!plan.protocols.some((p) => driverSupportsProtocol(d, p)))
      invalid(`Driver ${d} has no compatible protocol in plan.protocols`);
  }
  for (const p of plan.protocols) {
    if (!drivers.some((d) => driverSupportsProtocol(d, p)))
      invalid(`No selected scenario driver supports protocol ${p}`);
  }
  for (const c of plan.scenarios.cases) {
    const protocols = c.protocols ?? plan.protocols;
    if (protocols.some((p) => !plan.protocols.includes(p)))
      invalid("Case protocols must be selected by the plan");
    if (c.thinkingModes.includes("enabled")) {
      if (protocols.includes("anthropic-messages") && c.toolChoice === "named")
        invalid("Messages with thinking requires automatic tool choice");
      if (plan.thinking?.highEffort === "none")
        invalid("Enabled reasoning requires an effort above none");
      if (
        protocols.includes("anthropic-messages") &&
        plan.models.some((model) => !usesAdaptiveThinking(model)) &&
        (plan.modelParams?.maxTokens ?? Infinity) <=
          Math.max(1024, plan.thinking?.budgetTokens ?? 1024)
      )
        invalid("Messages output limit must exceed the thinking budget");
    }
  }
  if (
    new Set(plan.drivers).size !== plan.drivers.length ||
    new Set(plan.protocols).size !== plan.protocols.length ||
    new Set(plan.models).size !== plan.models.length
  )
    invalid("Duplicate scenario matrix entry");
  if (plan.modelParams?.extraBody)
    invalid("Scenario requests cannot use extraBody overrides");
});
export type RunPlanInput = z.infer<typeof RunPlanInputSchema>;

export const PlannedCaseSchema = z.object({
  suiteId: SuiteIdSchema,
  caseId: z.string(),
  title: z.string(),
  protocol: ProtocolIdSchema,
  driver: DriverIdSchema,
  model: z.string(),
  estimatedTokens: z.number().int().nonnegative(),
  estimatedUsd: z.number().nonnegative(),
});
export type PlannedCase = z.infer<typeof PlannedCaseSchema>;

export const PlannedRunSchema = z.object({
  targetLabel: z.string(),
  preset: PresetIdSchema,
  suites: z.array(SuiteIdSchema),
  caseCount: z.number().int().nonnegative(),
  estimatedTotalTokens: z.number().int().nonnegative(),
  estimatedTotalUsd: z.number().nonnegative(),
  budgetLimitUsd: z.number().positive(),
  cases: z.array(PlannedCaseSchema),
});
export type PlannedRun = z.infer<typeof PlannedRunSchema>;

export const RunStatusSchema = z.enum([
  "pending",
  "running",
  "completed",
  "failed",
  "cancelled",
  "budget_exceeded",
  "aborted_on_restart",
]);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const RunSummarySchema = z.object({
  id: z.string(),
  targetId: z.string().nullable().optional(),
  targetName: z.string(),
  preset: PresetIdSchema,
  models: z.array(z.string()),
  protocols: z.array(ProtocolIdSchema),
  suites: z.array(SuiteIdSchema),
  status: RunStatusSchema,
  budgetLimitUsd: z.number(),
  estimatedCostUsd: z.number(),
  totalInputTokens: z.number().int().nonnegative(),
  totalOutputTokens: z.number().int().nonnegative(),
  caseTotal: z.number().int().nonnegative(),
  casePassed: z.number().int().nonnegative(),
  caseFlaky: z.number().int().nonnegative().default(0),
  caseFailed: z.number().int().nonnegative(),
  caseWarned: z.number().int().nonnegative(),
  rubricId: RubricProfileIdSchema.default("relay-production"),
  rubricVersion: z.string().default("1.0.0"),
  traceMode: TraceModeSchema.default("compact"),
  ttftDistribution: LatencyDistributionSchema.optional(),
  ttfcDistribution: LatencyDistributionSchema.optional(),
  economics: EconomicsMetricsSchema.optional(),
  errorBreakdown: z
    .record(z.string(), z.number().int().nonnegative())
    .default({}),
  scorecard: ScorecardSchema,
  gatePassed: z.boolean().default(true),
  gateFailures: z.array(z.string()).default([]),
  gateFailureCodes: z.array(z.string()).optional(),
  errorMessage: z.string().optional(),
  startedAt: z.string(),
  finishedAt: z.string().optional(),
  createdAt: z.string(),
});
export type RunSummary = z.infer<typeof RunSummarySchema>;

export const RunDetailSchema = RunSummarySchema.extend({
  config: RunPlanFields.omit({ apiKey: true }),
  rubricApplied: StandardRubricSchema.optional(),
  cases: z.array(CaseResultSchema),
  fingerprintReports: z.array(FingerprintReportSchema).default([]),
});
export type RunDetail = z.infer<typeof RunDetailSchema>;

export const RunDiffItemSchema = z.object({
  key: z.string(),
  caseId: z.string(),
  protocol: ProtocolIdSchema,
  model: z.string(),
  statusA: z.string().optional(),
  statusB: z.string().optional(),
  ttftDeltaMs: z.number().optional(),
  durationDeltaMs: z.number().optional(),
  regression: z.boolean(),
});
export type RunDiffItem = z.infer<typeof RunDiffItemSchema>;

export const RunDiffReportSchema = z.object({
  runIdA: z.string(),
  runIdB: z.string(),
  targetA: z.string(),
  targetB: z.string(),
  overallDelta: z.number(),
  stabilityDelta: z.number(),
  protocolDelta: z.number(),
  billingDelta: z.number(),
  authenticityDelta: z.number(),
  regressions: z.array(RunDiffItemSchema),
  improvements: z.array(RunDiffItemSchema),
  items: z.array(RunDiffItemSchema),
});
export type RunDiffReport = z.infer<typeof RunDiffReportSchema>;

export const RunEventSchema = z.discriminatedUnion("type", [
  z.object({
    seq: z.number().int().nonnegative(),
    runId: z.string(),
    timestamp: z.string(),
    type: z.literal("run.started"),
    totalCases: z.number().int().nonnegative(),
    targetName: z.string(),
  }),
  z.object({
    seq: z.number().int().nonnegative(),
    runId: z.string(),
    timestamp: z.string(),
    type: z.literal("case.started"),
    caseId: z.string(),
    suiteId: SuiteIdSchema,
    protocol: ProtocolIdSchema,
    driver: DriverIdSchema,
    model: z.string(),
    title: z.string(),
  }),
  z.object({
    seq: z.number().int().nonnegative(),
    runId: z.string(),
    timestamp: z.string(),
    type: z.literal("step.completed"),
    caseId: z.string(),
    stepIndex: z.number().int().nonnegative(),
    totalSteps: z.number().int().positive(),
    summary: z.string(),
    durationMs: z.number().nonnegative(),
  }),
  z.object({
    seq: z.number().int().nonnegative(),
    runId: z.string(),
    timestamp: z.string(),
    type: z.literal("wire.captured"),
    caseId: z.string(),
    wireId: z.string(),
    statusCode: z.number().int().optional(),
    ttftMs: z.number().nonnegative().optional(),
    totalMs: z.number().nonnegative(),
  }),
  z.object({
    seq: z.number().int().nonnegative(),
    runId: z.string(),
    timestamp: z.string(),
    type: z.literal("budget.updated"),
    estimatedCostUsd: z.number().nonnegative(),
    budgetLimitUsd: z.number().positive(),
    totalTokens: z.number().int().nonnegative(),
  }),
  z.object({
    seq: z.number().int().nonnegative(),
    runId: z.string(),
    timestamp: z.string(),
    type: z.literal("case.finished"),
    result: CaseResultSchema,
  }),
  z.object({
    seq: z.number().int().nonnegative(),
    runId: z.string(),
    timestamp: z.string(),
    type: z.literal("run.completed"),
    summary: RunSummarySchema,
  }),
]);
export type RunEvent = z.infer<typeof RunEventSchema>;

export const BaselineCreateInputSchema = z.object({
  name: z.string().trim().min(1),
  runId: z.string().trim().min(1),
  notes: z.string().optional(),
});
export type BaselineCreateInput = z.infer<typeof BaselineCreateInputSchema>;

export const ReportExportFormatSchema = z.enum(["md", "html", "junit", "json"]);
export type ReportExportFormat = z.infer<typeof ReportExportFormatSchema>;

export const DriverAvailabilitySchema = z.object({
  id: DriverIdSchema,
  kind: DriverKindSchema,
  available: z.boolean(),
  version: z.string().optional(),
  reason: z.string().optional(),
  installHint: z.string().optional(),
  supportedProtocols: z.array(ProtocolIdSchema),
});
export type DriverAvailability = z.infer<typeof DriverAvailabilitySchema>;

export const HealthResponseSchema = z.object({
  status: z.string(),
  version: z.string(),
  bunVersion: z.string(),
  authRequired: z.boolean().optional(),
  targets: z.number().int().nonnegative(),
  monitors: z.number().int().nonnegative(),
  fingerprintProfiles: z.number().int().nonnegative(),
  availableDrivers: z.array(DriverIdSchema),
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

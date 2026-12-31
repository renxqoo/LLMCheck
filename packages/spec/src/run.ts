import { ScenarioOptionsSchema } from "./scenarios.ts";
import { z } from "zod";
import { CaseResultSchema, ScorecardSchema } from "./audit.ts";
import {
  EconomicsMetricsSchema,
  LatencyDistributionSchema,
  StandardRubricSchema,
} from "./diagnostics.ts";
import { FingerprintReportSchema } from "./fingerprint.ts";
import { PricingConfigSchema, PricingSourceSchema } from "./pricing.ts";
import {
  CURSOR_PROTOCOL,
  driverSupportsProtocol,
  isCursorTemplate,
  isCursorDriver,
  DriverIdSchema,
  DriverKindSchema,
  HttpUrlSchema,
  PresetIdSchema,
  ProtocolIdSchema,
  RubricProfileIdSchema,
  SuiteIdSchema,
  usesAdaptiveThinking,
  TraceModeSchema,
} from "./protocols.ts";
import {
  CapabilityOptionsSchema,
  FingerprintOptionsSchema,
  LongContextOptionsSchema,
  LongTaskOptionsSchema,
  ModelParamsSchema,
  MultimodalOptionsSchema,
  ProtocolOptionsSchema,
  QualityGateSchema,
  RunBudgetSchema,
  SafetyOptionsSchema,
  StabilityOptionsSchema,
  ThinkingTestOptionsSchema,
} from "./run-options.ts";
import {
  EvaluationReportSchema,
  TestSetDefinitionSchema,
  TestSetSnapshotSchema,
} from "./test-sets.ts";

export {
  CapabilityOptionsSchema,
  ContextProfileSchema,
  FingerprintOptionsSchema,
  ImageGenerationSchema,
  LongContextOptionsSchema,
  LongTaskOptionsSchema,
  ModelParamsSchema,
  MultimodalOptionsSchema,
  ProtocolOptionsSchema,
  QualityGateSchema,
  RunBudgetSchema,
  SafetyOptionsSchema,
  StabilityOptionsSchema,
  ThinkingTestOptionsSchema,
  type CapabilityOptions,
  type ContextProfile,
  type FingerprintOptions,
  type ImageGenerationOptions,
  type LongContextOptions,
  type LongTaskOptions,
  type ModelParams,
  type MultimodalOptions,
  type ProtocolOptions,
  type QualityGate,
  type RunBudget,
  type SafetyOptions,
  type StabilityOptions,
  type ThinkingTestOptions,
} from "./run-options.ts";

const RunPlanFields = z.object({
  testSetId: z.string().trim().min(1).max(64).optional(),
  testSetName: z.string().trim().min(1).max(64).optional(),
  testSet: TestSetDefinitionSchema.optional(),
  testSetSnapshot: TestSetSnapshotSchema.optional(),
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
  pricing: PricingConfigSchema.optional(),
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
  const hasTestSet = Boolean(
    plan.testSetId || plan.testSetName || plan.testSet || plan.testSetSnapshot,
  );
  if (!plan.scenarios) {
    if (plan.suites?.includes("scenario") && !hasTestSet)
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
  if (plan.modelParams?.extraBody && !hasTestSet)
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
  pricingBasis: z.enum(["tokens", "fixed"]),
  pricingSource: PricingSourceSchema,
});
export type PlannedCase = z.infer<typeof PlannedCaseSchema>;

export const PlannedRunSchema = z.object({
  targetLabel: z.string(),
  preset: PresetIdSchema,
  suites: z.array(SuiteIdSchema),
  caseCount: z.number().int().nonnegative(),
  estimatedTotalTokens: z.number().int().nonnegative(),
  estimatedTotalUsd: z.number().nonnegative(),
  estimatedJudgeUsd: z.number().nonnegative().optional(),
  pricingMultiplier: z.number().positive().optional(),
  fallbackPricingModels: z.array(z.string()).optional(),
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
  testSetId: z.string().optional(),
  testSetName: z.string().optional(),
  testSetVersion: z.number().int().positive().optional(),
  evaluation: EvaluationReportSchema.optional(),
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

export const PlannedRunCaseMetaSchema = z.object({
  caseId: z.string(),
  suiteId: SuiteIdSchema,
  protocol: ProtocolIdSchema,
  driver: DriverIdSchema,
  model: z.string(),
  title: z.string(),
  totalSteps: z.number().int().positive().optional(),
});
export type PlannedRunCaseMeta = z.infer<typeof PlannedRunCaseMetaSchema>;

export const RunEventSchema = z.discriminatedUnion("type", [
  z.object({
    seq: z.number().int().nonnegative(),
    runId: z.string(),
    timestamp: z.string(),
    type: z.literal("run.started"),
    totalCases: z.number().int().nonnegative(),
    targetName: z.string(),
    budgetLimitUsd: z.number().positive().optional(),
    testSetName: z.string().optional(),
    plannedCases: z.array(PlannedRunCaseMetaSchema).optional(),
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
    totalSteps: z.number().int().positive().optional(),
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
    protocol: ProtocolIdSchema.optional(),
    method: z.string().optional(),
    endpoint: z.string().optional(),
    stream: z.boolean().optional(),
    statusCode: z.number().int().optional(),
    ttftMs: z.number().nonnegative().optional(),
    totalMs: z.number().nonnegative(),
    inputTokens: z.number().int().nonnegative().optional(),
    outputTokens: z.number().int().nonnegative().optional(),
    reasoningTokens: z.number().int().nonnegative().optional(),
    cacheReadTokens: z.number().int().nonnegative().optional(),
    errorMessage: z.string().optional(),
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
  customSandboxEnabled: z.boolean().optional(),
  targets: z.number().int().nonnegative(),
  monitors: z.number().int().nonnegative(),
  testSets: z.number().int().nonnegative().optional(),
  fingerprintProfiles: z.number().int().nonnegative(),
  availableDrivers: z.array(DriverIdSchema),
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

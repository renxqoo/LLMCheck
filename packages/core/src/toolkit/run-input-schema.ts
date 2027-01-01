import { z } from "zod";
import {
  ConcurrencySchema,
  DriverIdSchema,
  HttpUrlSchema,
  LongTaskTemplateSchema,
  ModalityIdSchema,
  ModelParamsSchema,
  PresetIdSchema,
  ProtocolIdSchema,
  RubricProfileIdSchema,
  ScenarioOptionsSchema,
  SuiteIdSchema,
  ThinkingEffortSchema,
  TraceModeSchema,
  type RunRequest,
} from "@llmcheck/spec";
import { splitCsv } from "./shared.ts";

export const runInputSchema = z.object({
  target: z.string().optional().describe("Saved target name"),
  testSet: z
    .string()
    .optional()
    .describe("Saved custom TestSet ID or name (or built-in template)"),
  baseUrl: HttpUrlSchema.optional().describe("Direct relay base URL"),
  apiKey: z.string().optional().describe("Direct API key override"),
  models: z.string().min(1).describe("Comma-separated model IDs"),
  protocols: z
    .string()
    .optional()
    .describe(
      "Comma-separated protocols (openai-chat,openai-responses,anthropic-messages,gemini-generate)",
    ),
  crossProtocol: z
    .boolean()
    .optional()
    .describe("Test every model across all 4 protocols"),
  drivers: z
    .string()
    .optional()
    .describe(
      "Comma-separated drivers (raw,openai-sdk,anthropic-sdk,gemini-sdk,pi-agent,claude-agent-sdk,codex-sdk,codebuddy-sdk)",
    ),
  preset: PresetIdSchema.optional(),
  rubric: RubricProfileIdSchema.optional().describe(
    "Standard rubric profile (strict-official, relay-production, dev-relaxed)",
  ),
  traceMode: TraceModeSchema.optional().describe(
    "Wire capture mode: compact (truncated) or full (uncapped)",
  ),
  flakeRetries: z
    .number()
    .int()
    .min(0)
    .max(3)
    .optional()
    .describe("Retry failed cases up to N times to classify flaky relays"),
  embeddingModel: z
    .string()
    .optional()
    .describe("Embedding model ID for the embeddings suite"),
  scenarios: ScenarioOptionsSchema.optional().describe(
    "Scenario tools and cases for plan and run",
  ),
  suites: z.string().optional().describe("Comma-separated suites override"),
  concurrency: ConcurrencySchema.optional(),
  maxBudgetUsd: z.number().positive().optional(),
  priceMultiplier: z
    .number()
    .positive()
    .max(1000)
    .optional()
    .describe("Pricing multiplier override for this run (e.g. 0.5 or 1.5)"),
  maxTokens: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Total token budget across the run"),
  maxOutputTokens: ModelParamsSchema.shape.maxTokens.describe(
    "Output token limit per model request, including each raw long-task step",
  ),
  steps: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe("Execution step count for long-task suite"),
  tasks: z.string().optional().describe("Comma-separated long-task templates"),
  contextPressure: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe("Extra context padding tokens for long-task"),
  thinkingEffort: ThinkingEffortSchema.optional(),
  thinkingBudget: z.number().int().positive().optional(),
  modalities: z
    .string()
    .optional()
    .describe("Comma-separated modalities for multimodal suite"),
  temperature: z.number().min(0).max(2).optional(),
  minScore: z
    .number()
    .min(0)
    .max(100)
    .optional()
    .describe("Quality gate minimum overall score"),
  failOnTampered: z
    .boolean()
    .optional()
    .default(true)
    .describe("Fail quality gate if model tampering/substitution is confirmed"),
  maxFailedCases: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe("Quality gate maximum failed cases"),
  maxP95TtftMs: z
    .number()
    .positive()
    .optional()
    .describe("Quality gate maximum P95 TTFT in ms"),
});

export function toRunRequest(
  input: z.output<typeof runInputSchema>,
): RunRequest {
  const models = splitCsv<string>(input.models) ?? [];
  const protocols = splitCsv<string>(input.protocols)?.map((p) =>
    ProtocolIdSchema.parse(p),
  );
  const drivers = splitCsv<string>(input.drivers)?.map((d) =>
    DriverIdSchema.parse(d),
  );
  const suites = splitCsv<string>(input.suites)?.map((s) =>
    SuiteIdSchema.parse(s),
  );
  const templates = splitCsv<string>(input.tasks)?.map((t) =>
    LongTaskTemplateSchema.parse(t),
  );
  const modalities = splitCsv<string>(input.modalities)?.map((m) =>
    ModalityIdSchema.parse(m),
  );

  return {
    ...(input.testSet ? { testSetName: input.testSet } : {}),
    targetName: input.target,
    baseUrl: input.baseUrl,
    apiKey: input.apiKey,
    models,
    protocols,
    crossProtocolMatrix: input.crossProtocol,
    drivers,
    preset: input.preset ?? "standard",
    rubric: input.rubric,
    traceMode: input.traceMode,
    flakeRetries: input.flakeRetries,
    embeddingModel: input.embeddingModel,
    suites,
    scenarios: input.scenarios,
    concurrency: input.concurrency,
    budget:
      input.maxBudgetUsd !== undefined ||
      input.maxTokens !== undefined ||
      !input.testSet
        ? {
            maxUsd: input.maxBudgetUsd,
            ...(input.maxTokens !== undefined
              ? { maxTokens: input.maxTokens }
              : {}),
          }
        : undefined,
    ...(input.priceMultiplier !== undefined
      ? { pricing: { multiplier: input.priceMultiplier } }
      : {}),
    modelParams:
      input.temperature !== undefined || input.maxOutputTokens !== undefined
        ? { temperature: input.temperature, maxTokens: input.maxOutputTokens }
        : undefined,
    thinking:
      input.thinkingEffort || input.thinkingBudget
        ? {
            ...(input.thinkingEffort
              ? {
                  enabled: input.thinkingEffort !== "none",
                  highEffort: input.thinkingEffort,
                }
              : {}),
            budgetTokens: input.thinkingBudget,
          }
        : undefined,
    longTask:
      input.steps || templates || input.contextPressure
        ? {
            steps: input.steps ?? 5,
            templates: templates ?? ["deterministic-chain", "parallel-tools"],
            contextPressureTokens: input.contextPressure ?? 0,
            stepTimeoutMs: 45_000,
          }
        : undefined,
    multimodal: modalities
      ? { modalities, pollIntervalMs: 300, pollTimeoutMs: 60_000 }
      : undefined,
    qualityGate:
      input.minScore !== undefined ||
      input.maxFailedCases !== undefined ||
      input.maxP95TtftMs !== undefined ||
      input.failOnTampered === true
        ? {
            minOverallScore: input.minScore,
            failOnTampered: input.failOnTampered ?? true,
            maxFailedCases: input.maxFailedCases,
            maxP95TtftMs: input.maxP95TtftMs,
          }
        : undefined,
  };
}

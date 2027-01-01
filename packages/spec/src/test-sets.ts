import { ConcurrencySchema, DEFAULT_CONCURRENCY } from "./concurrency.ts";
import { z } from "zod";
import { StandardRubricSchema } from "./diagnostics.ts";
import {
  DriverIdSchema,
  HttpUrlSchema,
  ProtocolIdSchema,
  RubricProfileIdSchema,
  SuiteIdSchema,
  type SuiteId,
  ThinkingEffortSchema,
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
  RunBudgetSchema,
  SafetyOptionsSchema,
  StabilityOptionsSchema,
  ThinkingTestOptionsSchema,
} from "./run-options.ts";

/**
 * Unified declarative rule operators shared across single-case rules and
 * run-level summary rules (no rigid "grader type" taxonomy).
 */
export const RuleOperatorSchema = z.enum([
  "lt",
  "<",
  "lte",
  "<=",
  "gt",
  ">",
  "gte",
  ">=",
  "eq",
  "==",
  "neq",
  "!=",
  "between",
  "contains",
  "not_contains",
  "starts_with",
  "ends_with",
  "regex",
  "in",
  "not_in",
  "exists",
  "not_exists",
  "json_valid",
  "json_schema",
  "json_path_eq",
  "json_path_contains",
  "json_path_exists",
]);
export type RuleOperator = z.infer<typeof RuleOperatorSchema>;

export type CanonicalRuleOperator =
  | "lt"
  | "lte"
  | "gt"
  | "gte"
  | "eq"
  | "neq"
  | "between"
  | "contains"
  | "not_contains"
  | "starts_with"
  | "ends_with"
  | "regex"
  | "in"
  | "not_in"
  | "exists"
  | "not_exists"
  | "json_valid"
  | "json_schema"
  | "json_path_eq"
  | "json_path_contains"
  | "json_path_exists";

export function normalizeRuleOperator(op: RuleOperator): CanonicalRuleOperator {
  switch (op) {
    case "<":
      return "lt";
    case "<=":
      return "lte";
    case ">":
      return "gt";
    case ">=":
      return "gte";
    case "==":
      return "eq";
    case "!=":
      return "neq";
    default:
      return op;
  }
}

export const RuleScopeSchema = z.object({
  model: z.string().trim().min(1).max(256).optional(),
  protocol: ProtocolIdSchema.optional(),
  driver: DriverIdSchema.optional(),
  suite: SuiteIdSchema.optional(),
  tag: z.string().trim().min(1).max(64).optional(),
  caseId: z.string().trim().min(1).max(128).optional(),
  probeId: z.string().trim().min(1).max(64).optional(),
});
export type RuleScope = z.infer<typeof RuleScopeSchema>;

export const BaselineCompareSchema = z.object({
  mode: z.enum(["delta", "ratio"]).default("ratio"),
  /**
   * Maximum allowed regression relative to baseline (non-negative).
   * For "ratio", 0.2 means up to 20% regression (e.g. TTFT +20% or TPS -20%).
   * For "delta", absolute allowed regression in the metric's native unit.
   */
  maxRegression: z.number().nonnegative(),
});
export type BaselineCompare = z.infer<typeof BaselineCompareSchema>;

export const RuleSeveritySchema = z.enum(["hard_fail", "warn", "info"]);
export type RuleSeverity = z.infer<typeof RuleSeveritySchema>;

export const RuleMissingPolicySchema = z.enum(["fail", "warn", "skip"]);
export type RuleMissingPolicy = z.infer<typeof RuleMissingPolicySchema>;

export const EvaluationRuleSchema = z.object({
  id: z.string().trim().min(1).max(64),
  label: z.string().trim().max(200).optional(),
  field: z.string().trim().min(1).max(128),
  op: RuleOperatorSchema,
  target: z.unknown().optional(),
  jsonPath: z.string().trim().max(256).optional(),
  caseSensitive: z.boolean().default(true),
  scope: RuleScopeSchema.optional(),
  baselineCompare: BaselineCompareSchema.optional(),
  severity: RuleSeveritySchema.default("hard_fail"),
  missingPolicy: RuleMissingPolicySchema.default("fail"),
  weight: z.number().min(0).max(1000).default(1),
});
export type EvaluationRule = z.infer<typeof EvaluationRuleSchema>;

/**
 * Optional LLM judge reference. Strictly forbids storing plain API keys or raw URLs
 * inside TestSet definitions; credentials always live encrypted in saved Targets.
 */
export const AiJudgeRefSchema = z
  .strictObject({
    mode: z.enum(["target", "self"]).optional(),
    targetName: z.string().trim().min(1).max(64).optional(),
    model: z.string().trim().min(1).max(256).optional(),
    protocol: ProtocolIdSchema.optional(),
    temperature: z.number().min(0).max(2).default(0),
    maxTokens: z.number().int().min(64).max(8192).default(512),
  })
  .superRefine((val, ctx) => {
    const resolvedMode = val.mode ?? (val.targetName ? "target" : "self");
    if (resolvedMode === "target") {
      if (!val.targetName) {
        ctx.addIssue({
          code: "custom",
          path: ["targetName"],
          message: 'Judge mode "target" requires targetName',
        });
      }
    }
  });
export type AiJudgeRef = z.infer<typeof AiJudgeRefSchema>;

export const AiReviewConfigSchema = z.object({
  enabled: z.boolean().default(true),
  judge: AiJudgeRefSchema.optional(),
  rubric: z.string().trim().min(1).max(8000),
  scale: z.enum(["0-100", "pass_fail"]).default("0-100"),
  passScore: z.number().min(0).max(100).default(80),
  includePrompt: z.boolean().default(true),
  includeExpected: z.string().max(8000).optional(),
  onError: z.enum(["warn", "fail"]).default("warn"),
  timeoutMs: z.number().int().min(1000).max(180_000).default(45_000),
});
export type AiReviewConfig = z.infer<typeof AiReviewConfigSchema>;

export const SandboxCheckConfigSchema = z.object({
  enabled: z.boolean().default(true),
  language: z.enum(["typescript"]).default("typescript"),
  extractMode: z.enum(["code_block", "raw"]).default("code_block"),
  testSource: z.string().trim().min(1).max(32_000),
  timeoutMs: z.number().int().min(500).max(15_000).default(5000),
});
export type SandboxCheckConfig = z.infer<typeof SandboxCheckConfigSchema>;

export const CaseAttachmentSchema = z
  .object({
    type: z.enum([
      "image_base64",
      "image_url",
      "audio_base64",
      "document_base64",
    ]),
    mimeType: z.string().trim().min(1).max(128).optional(),
    data: z.string().min(1).max(10_000_000).optional(),
    url: HttpUrlSchema.optional(),
    filename: z.string().trim().min(1).max(256).optional(),
  })
  .superRefine((att, ctx) => {
    if (att.type === "image_url" && !att.url) {
      ctx.addIssue({
        code: "custom",
        path: ["url"],
        message: "image_url attachment requires url",
      });
    }
    if (att.type !== "image_url" && !att.data) {
      ctx.addIssue({
        code: "custom",
        path: ["data"],
        message: `${att.type} attachment requires base64 data`,
      });
    }
  });
export type CaseAttachment = z.infer<typeof CaseAttachmentSchema>;

export const CaseMessageSchema = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.string(),
  attachments: z.array(CaseAttachmentSchema).max(8).optional(),
});
export type CaseMessage = z.infer<typeof CaseMessageSchema>;

export const TestThinkingModeSchema = z.enum([
  "default",
  "enabled",
  "disabled",
]);
export type TestThinkingMode = z.infer<typeof TestThinkingModeSchema>;

export const CaseMatrixVariantSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9._-]{1,32}$/),
  label: z.string().trim().max(80).optional(),
  stream: z.boolean().optional(),
  thinkingMode: TestThinkingModeSchema.optional(),
  thinkingEffort: ThinkingEffortSchema.optional(),
  modelParams: ModelParamsSchema.optional(),
});
export type CaseMatrixVariant = z.infer<typeof CaseMatrixVariantSchema>;

export const CaseMatrixSchema = z
  .object({
    streams: z
      .array(z.boolean())
      .min(1)
      .max(2)
      .refine(
        (xs) => new Set(xs).size === xs.length,
        "Duplicate stream value in matrix",
      )
      .optional(),
    thinkingModes: z
      .array(TestThinkingModeSchema)
      .min(1)
      .max(3)
      .refine(
        (xs) => new Set(xs).size === xs.length,
        "Duplicate thinking mode in matrix",
      )
      .optional(),
    thinkingEfforts: z
      .array(ThinkingEffortSchema)
      .min(1)
      .max(5)
      .refine(
        (xs) => new Set(xs).size === xs.length,
        "Duplicate thinking effort in matrix",
      )
      .optional(),
    temperatures: z
      .array(z.number().min(0).max(2))
      .min(1)
      .max(6)
      .refine(
        (xs) => new Set(xs).size === xs.length,
        "Duplicate temperature in matrix",
      )
      .optional(),
    maxTokens: z
      .array(z.number().int().positive())
      .min(1)
      .max(6)
      .refine(
        (xs) => new Set(xs).size === xs.length,
        "Duplicate maxTokens in matrix",
      )
      .optional(),
    variants: z
      .array(CaseMatrixVariantSchema)
      .min(1)
      .max(16)
      .refine(
        (xs) => new Set(xs.map((v) => v.id)).size === xs.length,
        "Duplicate variant ID in matrix",
      )
      .optional(),
  })
  .superRefine((m, ctx) => {
    const combos = countCaseMatrixVariants({ matrix: m });
    if (combos > 24) {
      ctx.addIssue({
        code: "custom",
        message: `Matrix expands to ${combos} variants (max 24)`,
      });
    }
  });
export type CaseMatrix = z.infer<typeof CaseMatrixSchema>;

export function resolveCaseMatrix(
  item: MatrixSource,
  defaults?: CaseMatrix,
): CaseMatrix {
  const m = item.matrix;
  return {
    streams: m?.streams ?? defaults?.streams ?? item.streams,
    thinkingModes:
      m?.thinkingModes ?? defaults?.thinkingModes ?? item.thinkingModes,
    thinkingEfforts: m?.thinkingEfforts ?? defaults?.thinkingEfforts,
    temperatures: m?.temperatures ?? defaults?.temperatures,
    maxTokens: m?.maxTokens ?? defaults?.maxTokens,
    variants: m?.variants ?? defaults?.variants,
  };
}

type MatrixSource = Pick<CaseMatrix, "streams" | "thinkingModes"> & {
  matrix?: CaseMatrix;
};

/** Named overrides fix an axis to one value before counting, validating or expanding. */
export function caseMatrixAxes(item: MatrixSource, defaults?: CaseMatrix) {
  const m = resolveCaseMatrix(item, defaults);
  return (m.variants ?? [undefined]).map((variant) => ({
    variant,
    streams:
      variant?.stream === undefined ? (m.streams ?? [false]) : [variant.stream],
    thinkingModes: variant?.thinkingMode
      ? [variant.thinkingMode]
      : (m.thinkingModes ?? ["default" as const]),
    efforts: variant?.thinkingEffort
      ? [variant.thinkingEffort]
      : (m.thinkingEfforts ?? [undefined]),
    temperatures: m.temperatures ?? [undefined],
    maxTokens: m.maxTokens ?? [undefined],
  }));
}

export function countCaseMatrixVariants(
  item: MatrixSource,
  defaults?: CaseMatrix,
): number {
  return caseMatrixAxes(item, defaults).reduce(
    (count, axes) =>
      count +
      axes.streams.length *
        axes.thinkingModes.length *
        axes.efforts.length *
        axes.temperatures.length *
        axes.maxTokens.length,
    0,
  );
}

const toolNameSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const jsonObjectSchema = z.record(z.string(), z.unknown());

export const TestSetToolSchema = z.object({
  name: toolNameSchema,
  description: z.string().min(1),
  parameters: jsonObjectSchema,
  strict: z.boolean().default(true),
});
export type TestSetTool = z.infer<typeof TestSetToolSchema>;

export const TestSetToolCallExpectationSchema = z.object({
  name: toolNameSchema,
  arguments: jsonObjectSchema,
  matchMode: z.enum(["strict", "subset"]).default("strict"),
  output: z.string().min(1),
});
export type TestSetToolCallExpectation = z.infer<
  typeof TestSetToolCallExpectationSchema
>;

export const TestSetCaseSchema = z
  .object({
    id: z.string().regex(/^[a-zA-Z0-9._-]{1,48}$/),
    title: z.string().trim().max(160).optional(),
    description: z.string().trim().max(500).optional(),
    tags: z.array(z.string().trim().min(1).max(32)).max(16).default([]),
    required: z.boolean().default(false),
    weight: z.number().min(0).max(1000).default(1),
    protocols: z
      .array(ProtocolIdSchema)
      .min(1)
      .refine((xs) => new Set(xs).size === xs.length, "Duplicate protocol")
      .optional(),
    thinkingModes: z
      .array(TestThinkingModeSchema)
      .min(1)
      .refine((xs) => new Set(xs).size === xs.length, "Duplicate thinking mode")
      .default(["default"]),
    useTools: z.boolean().default(true),
    system: z.string().max(64_000).optional(),
    systemRole: z.enum(["system", "developer"]).optional(),
    prompt: z.string().trim().min(1).optional(),
    messages: z.array(CaseMessageSchema).min(1).max(32).optional(),
    attachments: z.array(CaseAttachmentSchema).max(8).optional(),
    streams: z
      .array(z.boolean())
      .min(1)
      .max(2)
      .refine(
        (values) => new Set(values).size === values.length,
        "Duplicate stream mode",
      )
      .default([false]),
    toolChoice: z.enum(["auto", "named", "none", "required"]).default("auto"),
    calls: z.array(TestSetToolCallExpectationSchema).max(12).default([]),
    expectedText: z.string().trim().min(1).optional(),
    modelParams: ModelParamsSchema.optional(),
    responseJsonSchema: z
      .object({
        name: z.string().trim().min(1).max(64),
        schema: jsonObjectSchema,
      })
      .optional(),
    promptCache: z.boolean().optional(),
    matrix: CaseMatrixSchema.optional(),
    aiReview: AiReviewConfigSchema.optional(),
    sandboxCheck: SandboxCheckConfigSchema.optional(),
    rules: z.array(EvaluationRuleSchema).max(32).default([]),
    timeoutMs: z.number().int().positive().max(3_600_000).optional(),
  })
  .superRefine((item, ctx) => {
    if (!item.prompt && (!item.messages || item.messages.length === 0)) {
      ctx.addIssue({
        code: "custom",
        path: ["prompt"],
        message: "Case requires either prompt or non-empty messages",
      });
    }
    if (item.toolChoice === "named" && !item.calls.length) {
      ctx.addIssue({
        code: "custom",
        path: ["toolChoice"],
        message: "Named toolChoice needs at least one expected call",
      });
    }
    if ((!item.useTools || item.toolChoice === "none") && item.calls.length) {
      ctx.addIssue({
        code: "custom",
        path: ["calls"],
        message: "A tool-free case cannot expect calls",
      });
    }
  });
export type TestSetCase = z.infer<typeof TestSetCaseSchema>;

// Zod's partial() still materializes inner defaults. For patches,
// defer defaults until after merging it with the run's options.
export function optionPatch<T extends z.ZodObject>(schema: T) {
  const fields = Object.fromEntries(
    Object.entries(schema.shape).map(([key, field]) => [
      key,
      field instanceof z.ZodDefault ? field.removeDefault() : field,
    ]),
  );
  return z.object(fields as T["shape"]).partial();
}

export const ProbeBlockOptionsSchema = z.object({
  longTask: optionPatch(LongTaskOptionsSchema).optional(),
  longContext: optionPatch(LongContextOptionsSchema).optional(),
  fingerprint: optionPatch(FingerprintOptionsSchema).optional(),
  capability: optionPatch(CapabilityOptionsSchema).optional(),
  safety: optionPatch(SafetyOptionsSchema).optional(),
  multimodal: optionPatch(MultimodalOptionsSchema).optional(),
  stability: optionPatch(StabilityOptionsSchema).optional(),
  thinking: optionPatch(ThinkingTestOptionsSchema).optional(),
  protocolOptions: optionPatch(ProtocolOptionsSchema).optional(),
  embeddingModel: z.string().trim().min(1).max(256).optional(),
});
export type ProbeBlockOptions = z.infer<typeof ProbeBlockOptionsSchema>;

export const ProbeBlockSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9._-]{1,48}$/),
  label: z.string().trim().max(120).optional(),
  suite: SuiteIdSchema.refine(
    (s) => s !== "scenario",
    'Use top-level "cases" instead of a scenario probe block',
  ),
  enabled: z.boolean().default(true),
  includeRules: z.array(z.string().trim().min(1).max(64)).max(32).optional(),
  includeCases: z.array(z.string().trim().min(1).max(128)).max(64).optional(),
  protocols: z
    .array(ProtocolIdSchema)
    .min(1)
    .refine((xs) => new Set(xs).size === xs.length, "Duplicate protocol")
    .optional(),
  drivers: z
    .array(DriverIdSchema)
    .min(1)
    .refine((xs) => new Set(xs).size === xs.length, "Duplicate driver")
    .optional(),
  required: z.boolean().default(false),
  weight: z.number().min(0).max(1000).default(1),
  tags: z.array(z.string().trim().min(1).max(32)).max(16).default([]),
  options: ProbeBlockOptionsSchema.optional(),
});
export type ProbeBlock = z.infer<typeof ProbeBlockSchema>;

export const TestSetExecutionDefaultsSchema = z.object({
  protocols: z.array(ProtocolIdSchema).min(1).default(["openai-chat"]),
  crossProtocolMatrix: z.boolean().default(false),
  drivers: z.array(DriverIdSchema).min(1).default(["raw"]),
  concurrency: ConcurrencySchema.default(DEFAULT_CONCURRENCY),
  flakeRetries: z.number().int().min(0).max(3).default(0),
  traceMode: TraceModeSchema.default("compact"),
  budget: RunBudgetSchema.optional(),
  modelParams: ModelParamsSchema.optional(),
  thinking: ThinkingTestOptionsSchema.optional(),
  judge: AiJudgeRefSchema.optional(),
  matrix: CaseMatrixSchema.optional(),
  caseTimeoutMs: z.number().int().positive().max(3_600_000).default(60_000),
});
export type TestSetExecutionDefaults = z.infer<
  typeof TestSetExecutionDefaultsSchema
>;

export const VerdictLabelsSchema = z.object({
  pass: z.string().trim().min(1).max(64).default("Pass"),
  warn: z.string().trim().min(1).max(64).default("Warn"),
  fail: z.string().trim().min(1).max(64).default("Fail"),
});
export type VerdictLabels = z.infer<typeof VerdictLabelsSchema>;

export const TestSetVerdictPolicySchema = z.object({
  mode: z
    .enum([
      "all_hard_pass",
      "weighted_score",
      "pass_ratio",
      "all_hard_and_score",
    ])
    .default("all_hard_and_score"),
  passScore: z.number().min(0).max(100).default(80),
  warnScore: z.number().min(0).max(100).default(60),
  minPassRatio: z.number().min(0).max(1).default(0.8),
  failOnRequiredCaseFailed: z.boolean().default(true),
  labels: VerdictLabelsSchema.default({
    pass: "Pass",
    warn: "Warn",
    fail: "Fail",
  }),
});
export type TestSetVerdictPolicy = z.infer<typeof TestSetVerdictPolicySchema>;

export const TestSetStandardSchema = z.object({
  baseRubric: RubricProfileIdSchema.default("relay-production"),
  rubricOverrides: StandardRubricSchema.shape.thresholds.partial().optional(),
  baselineName: z.string().trim().min(1).max(128).optional(),
  verdictPolicy: TestSetVerdictPolicySchema.default({
    mode: "all_hard_and_score",
    passScore: 80,
    warnScore: 60,
    minPassRatio: 0.8,
    failOnRequiredCaseFailed: true,
    labels: { pass: "Pass", warn: "Warn", fail: "Fail" },
  }),
  rules: z.array(EvaluationRuleSchema).max(64).default([]),
});
export type TestSetStandard = z.infer<typeof TestSetStandardSchema>;

export function validateScenarioCases(
  def: {
    tools: TestSetTool[];
    cases: TestSetCase[];
    defaults?: TestSetExecutionDefaults;
  },
  ctx: z.RefinementCtx,
) {
  const toolNames = new Set(def.tools.map((t) => t.name));
  if (toolNames.size !== def.tools.length) {
    ctx.addIssue({
      code: "custom",
      path: ["tools"],
      message: "Duplicate tool name",
    });
  }
  const caseIds = new Set<string>();
  const placeholders = ["{{code}}", "{{receipt}}"];
  for (const [idx, item] of def.cases.entries()) {
    const merged = CaseMatrixSchema.safeParse(
      resolveCaseMatrix(item, def.defaults?.matrix),
    );
    if (!merged.success) {
      for (const issue of merged.error.issues) {
        ctx.addIssue({
          code: "custom",
          path: ["cases", idx, "matrix", ...issue.path],
          message: issue.message,
        });
      }
    }
    if (caseIds.has(item.id)) {
      ctx.addIssue({
        code: "custom",
        path: ["cases", idx, "id"],
        message: `Duplicate case ID "${item.id}"`,
      });
    }
    caseIds.add(item.id);
    const returned = new Set<string>();
    for (const step of item.calls) {
      if (!toolNames.has(step.name)) {
        ctx.addIssue({
          code: "custom",
          path: ["cases", idx, "calls"],
          message: `Expected call references undeclared tool "${step.name}"`,
        });
      }
      for (const token of placeholders) {
        if (
          !returned.has(token) &&
          JSON.stringify(step.arguments).includes(token)
        ) {
          ctx.addIssue({
            code: "custom",
            path: ["cases", idx, "calls"],
            message: `A tool must return ${token} before another call can use it`,
          });
        }
        if (step.output.includes(token)) returned.add(token);
      }
    }
    if (item.expectedText) {
      for (const token of placeholders) {
        if (item.expectedText.includes(token) && !returned.has(token)) {
          ctx.addIssue({
            code: "custom",
            path: ["cases", idx, "expectedText"],
            message: `The expected ${token} must be returned by a tool`,
          });
        }
      }
    }
    if (item.aiReview?.enabled !== false && item.aiReview) {
      const effectiveJudge = item.aiReview.judge ?? def.defaults?.judge;
      if (!effectiveJudge) {
        ctx.addIssue({
          code: "custom",
          path: ["cases", idx, "aiReview"],
          message:
            "aiReview requires a judge configuration on the case or in defaults.judge (or explicit { mode: 'self' })",
        });
      }
    }
  }
}

export const TestSetDefinitionSchema = z
  .object({
    defaults: TestSetExecutionDefaultsSchema.default({
      protocols: ["openai-chat"],
      crossProtocolMatrix: false,
      drivers: ["raw"],
      concurrency: DEFAULT_CONCURRENCY,
      flakeRetries: 0,
      traceMode: "compact",
      caseTimeoutMs: 60_000,
    }),
    probes: z.array(ProbeBlockSchema).max(32).default([]),
    tools: z.array(TestSetToolSchema).max(64).default([]),
    cases: z.array(TestSetCaseSchema).max(200).default([]),
    standard: TestSetStandardSchema.optional(),
  })
  .superRefine((def, ctx) => {
    const enabledProbes = def.probes.filter((p) => p.enabled !== false);
    if (enabledProbes.length === 0 && def.cases.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["probes"],
        message: "TestSet must define at least one enabled probe or one case",
      });
    }
    const probeIds = new Set<string>();
    for (const [idx, p] of def.probes.entries()) {
      if (probeIds.has(p.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["probes", idx, "id"],
          message: `Duplicate probe ID "${p.id}"`,
        });
      }
      probeIds.add(p.id);
    }
    validateScenarioCases(def, ctx);
    if (def.standard?.rules) {
      const ruleIds = new Set<string>();
      for (const [idx, r] of def.standard.rules.entries()) {
        if (ruleIds.has(r.id)) {
          ctx.addIssue({
            code: "custom",
            path: ["standard", "rules", idx, "id"],
            message: `Duplicate standard rule ID "${r.id}"`,
          });
        }
        ruleIds.add(r.id);
      }
    }
  });
export type TestSetDefinition = z.infer<typeof TestSetDefinitionSchema>;

export function testSetSuites(definition: TestSetDefinition): SuiteId[] {
  const suites = new Set<SuiteId>();
  for (const probe of definition.probes) {
    if (probe.enabled) suites.add(probe.suite);
  }
  if (definition.cases.length) suites.add("scenario");
  return [...suites];
}

export const TestSetNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(
    /^[a-zA-Z0-9._-]+$/,
    "TestSet name must be alphanumeric with . _ - (no spaces)",
  );

export const TestSetCreateInputSchema = z.object({
  name: TestSetNameSchema,
  title: z.string().trim().min(1).max(160),
  description: z.string().trim().max(1000).default(""),
  tags: z.array(z.string().trim().min(1).max(32)).max(16).default([]),
  definition: TestSetDefinitionSchema,
});
export type TestSetCreateInput = z.infer<typeof TestSetCreateInputSchema>;

export const TestSetUpdateInputSchema = z.object({
  name: TestSetNameSchema.optional(),
  title: z.string().trim().min(1).max(160).optional(),
  description: z.string().trim().max(1000).optional(),
  tags: z.array(z.string().trim().min(1).max(32)).max(16).optional(),
  definition: TestSetDefinitionSchema.optional(),
});
export type TestSetUpdateInput = z.infer<typeof TestSetUpdateInputSchema>;

export const TestSetRecordSchema = z.object({
  id: z.string().min(1),
  name: TestSetNameSchema,
  title: z.string().min(1),
  description: z.string(),
  tags: z.array(z.string()),
  version: z.number().int().positive(),
  definition: TestSetDefinitionSchema,
  isTemplate: z.boolean().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type TestSetRecord = z.infer<typeof TestSetRecordSchema>;

export const TestSetSummarySchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  title: z.string().min(1),
  description: z.string(),
  tags: z.array(z.string()),
  version: z.number().int().positive(),
  defaultConcurrency: ConcurrencySchema,
  probeCount: z.number().int().nonnegative(),
  caseCount: z.number().int().nonnegative(),
  ruleCount: z.number().int().nonnegative(),
  hasAiReview: z.boolean(),
  isTemplate: z.boolean().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type TestSetSummary = z.infer<typeof TestSetSummarySchema>;

export const TestSetSnapshotSchema = z.object({
  id: z.string().optional(),
  name: z.string().min(1),
  title: z.string().min(1),
  version: z.number().int().positive().default(1),
  definition: TestSetDefinitionSchema,
});
export type TestSetSnapshot = z.infer<typeof TestSetSnapshotSchema>;

export const EvaluationVerdictSchema = z.enum(["pass", "warn", "fail"]);
export type EvaluationVerdict = z.infer<typeof EvaluationVerdictSchema>;

export const RuleEvaluationResultSchema = z.object({
  ruleId: z.string(),
  label: z.string(),
  field: z.string(),
  op: RuleOperatorSchema,
  scope: RuleScopeSchema.optional(),
  target: z.unknown().optional(),
  observedValue: z
    .union([z.number(), z.string(), z.boolean(), z.null()])
    .optional(),
  baselineValue: z.number().optional(),
  baselineDelta: z.number().optional(),
  baselineRegressionRatio: z.number().optional(),
  passed: z.boolean(),
  status: z.enum(["pass", "warn", "fail", "info", "skipped"]),
  severity: RuleSeveritySchema,
  weight: z.number().nonnegative(),
  message: z.string(),
});
export type RuleEvaluationResult = z.infer<typeof RuleEvaluationResultSchema>;

export const EvaluationReportSchema = z.object({
  testSetId: z.string().optional(),
  testSetName: z.string().optional(),
  testSetVersion: z.number().int().positive().optional(),
  verdict: EvaluationVerdictSchema,
  verdictLabel: z.string(),
  customScore: z.number().min(0).max(100),
  passRatio: z.number().min(0).max(1),
  hardFailures: z.number().int().nonnegative(),
  warnings: z.number().int().nonnegative(),
  requiredCasesFailed: z.number().int().nonnegative(),
  baselineName: z.string().optional(),
  baselineRunId: z.string().optional(),
  metrics: z.record(
    z.string(),
    z.union([z.number(), z.string(), z.boolean(), z.null()]),
  ),
  ruleResults: z.array(RuleEvaluationResultSchema),
  summary: z.string(),
});
export type EvaluationReport = z.infer<typeof EvaluationReportSchema>;

export const MetricDirectionSchema = z.enum([
  "higher_is_better",
  "lower_is_better",
  "neutral",
]);
export type MetricDirection = z.infer<typeof MetricDirectionSchema>;

export const MetricCatalogEntrySchema = z.object({
  key: z.string(),
  category: z.enum([
    "latency",
    "cache",
    "quality",
    "steps",
    "ai_review",
    "billing",
    "authenticity",
    "economics",
    "scorecard",
    "case_output",
  ]),
  scopeLevel: z.enum(["summary", "case", "both"]),
  label: z.string(),
  labelZh: z.string(),
  unit: z.string(),
  direction: MetricDirectionSchema,
  valueType: z.enum(["number", "boolean", "string", "json"]),
  description: z.string(),
  descriptionZh: z.string(),
});
export type MetricCatalogEntry = z.infer<typeof MetricCatalogEntrySchema>;

/**
 * Public, transparent catalog of standard metrics available to declarative rules
 * across both run summaries and individual cases.
 */
export const METRIC_CATALOG: readonly MetricCatalogEntry[] = [
  // Latency & streaming
  {
    key: "ttft.avgMs",
    category: "latency",
    scopeLevel: "summary",
    label: "Avg TTFT",
    labelZh: "平均首字时间 (TTFT)",
    unit: "ms",
    direction: "lower_is_better",
    valueType: "number",
    description: "Average time to first token across cases.",
    descriptionZh: "全部用例的平均首字时间（毫秒）。",
  },
  {
    key: "ttft.p50Ms",
    category: "latency",
    scopeLevel: "summary",
    label: "P50 TTFT",
    labelZh: "P50 首字时间",
    unit: "ms",
    direction: "lower_is_better",
    valueType: "number",
    description: "Median time to first token.",
    descriptionZh: "首字时间中位数（毫秒）。",
  },
  {
    key: "ttft.p95Ms",
    category: "latency",
    scopeLevel: "summary",
    label: "P95 TTFT",
    labelZh: "P95 首字时间",
    unit: "ms",
    direction: "lower_is_better",
    valueType: "number",
    description: "95th percentile time to first token.",
    descriptionZh: "95 分位首字时间（毫秒）。",
  },
  {
    key: "ttft.maxMs",
    category: "latency",
    scopeLevel: "summary",
    label: "Max TTFT",
    labelZh: "最大首字时间",
    unit: "ms",
    direction: "lower_is_better",
    valueType: "number",
    description: "Worst observed time to first token.",
    descriptionZh: "最慢单次首字时间（毫秒）。",
  },
  {
    key: "ttfc.p95Ms",
    category: "latency",
    scopeLevel: "summary",
    label: "P95 TTFC",
    labelZh: "P95 首个正文时间 (TTFC)",
    unit: "ms",
    direction: "lower_is_better",
    valueType: "number",
    description: "95th percentile time to first visible content token.",
    descriptionZh: "95 分位首个可见正文内容耗时（不含思考阶段）。",
  },
  {
    key: "latency.p95Ms",
    category: "latency",
    scopeLevel: "summary",
    label: "P95 Case Latency",
    labelZh: "P95 用例总耗时",
    unit: "ms",
    direction: "lower_is_better",
    valueType: "number",
    description: "95th percentile total case execution latency.",
    descriptionZh: "95 分位用例总执行耗时（毫秒）。",
  },
  {
    key: "decodeTps.avg",
    category: "latency",
    scopeLevel: "summary",
    label: "Avg Decode TPS",
    labelZh: "平均生成速度 (Decode TPS)",
    unit: "tok/s",
    direction: "higher_is_better",
    valueType: "number",
    description: "Average streaming decode throughput in tokens per second.",
    descriptionZh: "平均流式解码输出速度（tokens/秒）。",
  },
  {
    key: "e2eTps.avg",
    category: "latency",
    scopeLevel: "summary",
    label: "Avg E2E TPS",
    labelZh: "平均端到端速度 (E2E TPS)",
    unit: "tok/s",
    direction: "higher_is_better",
    valueType: "number",
    description: "Average end-to-end output tokens per second.",
    descriptionZh: "平均端到端吞吐速度（tokens/秒）。",
  },
  {
    key: "tpot.avgMs",
    category: "latency",
    scopeLevel: "summary",
    label: "Avg TPOT",
    labelZh: "平均单 Token 耗时 (TPOT)",
    unit: "ms/tok",
    direction: "lower_is_better",
    valueType: "number",
    description: "Average time per output token during decode.",
    descriptionZh: "解码阶段平均每个输出 Token 耗时（毫秒）。",
  },
  {
    key: "stream.maxItlMs",
    category: "latency",
    scopeLevel: "summary",
    label: "Max Inter-Token Latency",
    labelZh: "最大流式卡顿间隔 (Max ITL)",
    unit: "ms",
    direction: "lower_is_better",
    valueType: "number",
    description: "Maximum observed gap between streaming chunks.",
    descriptionZh: "流式输出分片间最大卡顿时长（毫秒）。",
  },
  {
    key: "stream.fakeStreamingCount",
    category: "latency",
    scopeLevel: "summary",
    label: "Fake Streaming Count",
    labelZh: "假流式检出次数",
    unit: "count",
    direction: "lower_is_better",
    valueType: "number",
    description: "Number of cases where buffered fake streaming was detected.",
    descriptionZh: "检测到缓冲假流式的用例数量。",
  },
  // Prompt cache
  {
    key: "cache.hitRatePct",
    category: "cache",
    scopeLevel: "summary",
    label: "Cache Hit Rate",
    labelZh: "缓存命中率",
    unit: "%",
    direction: "higher_is_better",
    valueType: "number",
    description:
      "Percentage of effective input tokens served from prompt cache.",
    descriptionZh: "通过 Prompt Cache 读取命中的输入 Token 占比（%）。",
  },
  {
    key: "cache.readTokens",
    category: "cache",
    scopeLevel: "summary",
    label: "Cache Read Tokens",
    labelZh: "缓存读取 Token 数",
    unit: "tokens",
    direction: "higher_is_better",
    valueType: "number",
    description: "Total prompt cache read tokens observed across the run.",
    descriptionZh: "本次运行累计观测到的缓存读取 Token 总数。",
  },
  {
    key: "cache.creationTokens",
    category: "cache",
    scopeLevel: "summary",
    label: "Cache Write Tokens",
    labelZh: "缓存写入 Token 数",
    unit: "tokens",
    direction: "neutral",
    valueType: "number",
    description:
      "Total prompt cache creation/write tokens observed across the run.",
    descriptionZh: "本次运行累计观测到的缓存创建/写入 Token 总数。",
  },
  {
    key: "cache.speedupRatio",
    category: "cache",
    scopeLevel: "summary",
    label: "Cache Speedup Ratio",
    labelZh: "缓存冷热加速比",
    unit: "x",
    direction: "higher_is_better",
    valueType: "number",
    description: "Cold TTFT divided by warm cached TTFT.",
    descriptionZh: "冷启动首字时间与热缓存命中首字时间的加速比（倍）。",
  },
  {
    key: "cache.savingsPct",
    category: "cache",
    scopeLevel: "summary",
    label: "Cache Savings",
    labelZh: "缓存节省比例",
    unit: "%",
    direction: "higher_is_better",
    valueType: "number",
    description: "Estimated input billing reduction from prompt caching.",
    descriptionZh: "由 Prompt Cache 带来的预估输入费用节省比例（%）。",
  },
  // Pass / quality / steps
  {
    key: "cases.total",
    category: "quality",
    scopeLevel: "summary",
    label: "Total Cases",
    labelZh: "总用例数",
    unit: "count",
    direction: "neutral",
    valueType: "number",
    description: "Total executed cases within scope.",
    descriptionZh: "当前作用域内执行的总用例数。",
  },
  {
    key: "cases.passedCount",
    category: "quality",
    scopeLevel: "summary",
    label: "Passed Cases",
    labelZh: "通过用例数",
    unit: "count",
    direction: "higher_is_better",
    valueType: "number",
    description: "Number of passed or flaky-recovered cases.",
    descriptionZh: "通过（含抖动重试后通过）的用例数量。",
  },
  {
    key: "cases.failedCount",
    category: "quality",
    scopeLevel: "summary",
    label: "Failed Cases",
    labelZh: "失败用例数",
    unit: "count",
    direction: "lower_is_better",
    valueType: "number",
    description: "Number of failed or errored cases.",
    descriptionZh: "失败或报错的用例数量。",
  },
  {
    key: "cases.passRate",
    category: "quality",
    scopeLevel: "summary",
    label: "Case Pass Rate",
    labelZh: "用例通过率",
    unit: "%",
    direction: "higher_is_better",
    valueType: "number",
    description: "Percentage of non-skipped cases that passed.",
    descriptionZh: "非跳过用例的通过率（0-100%）。",
  },
  {
    key: "cases.requiredFailedCount",
    category: "quality",
    scopeLevel: "summary",
    label: "Required Cases Failed",
    labelZh: "必过项失败数",
    unit: "count",
    direction: "lower_is_better",
    valueType: "number",
    description: "Number of failed cases marked required.",
    descriptionZh: "标记为必过的探针或用例中失败的数量。",
  },
  {
    key: "longTask.minStepsCompleted",
    category: "steps",
    scopeLevel: "summary",
    label: "Min Steps Completed",
    labelZh: "最小连续完成步数",
    unit: "steps",
    direction: "higher_is_better",
    valueType: "number",
    description: "Minimum completed tool/agent steps across long-task cases.",
    descriptionZh: "长任务用例中最低成功完成的连续步数。",
  },
  {
    key: "longTask.avgStepsCompleted",
    category: "steps",
    scopeLevel: "summary",
    label: "Avg Steps Completed",
    labelZh: "平均完成步数",
    unit: "steps",
    direction: "higher_is_better",
    valueType: "number",
    description: "Average completed steps across long-task cases.",
    descriptionZh: "长任务用例平均完成的步数。",
  },
  {
    key: "longTask.passRate",
    category: "steps",
    scopeLevel: "summary",
    label: "Long-Task Pass Rate",
    labelZh: "长任务通过率",
    unit: "%",
    direction: "higher_is_better",
    valueType: "number",
    description: "Pass rate of long-task suite cases.",
    descriptionZh: "长任务套件用例通过率（%）。",
  },
  // AI Review
  {
    key: "ai.avgScore",
    category: "ai_review",
    scopeLevel: "summary",
    label: "AI Review Avg Score",
    labelZh: "AI 评审平均分",
    unit: "pts",
    direction: "higher_is_better",
    valueType: "number",
    description: "Average 0-100 score across cases with AI review enabled.",
    descriptionZh: "启用 AI 评审的用例平均得分（0-100）。",
  },
  {
    key: "ai.minScore",
    category: "ai_review",
    scopeLevel: "summary",
    label: "AI Review Min Score",
    labelZh: "AI 评审最低分",
    unit: "pts",
    direction: "higher_is_better",
    valueType: "number",
    description: "Minimum 0-100 score across cases with AI review enabled.",
    descriptionZh: "启用 AI 评审的用例最低得分（0-100）。",
  },
  {
    key: "ai.passRate",
    category: "ai_review",
    scopeLevel: "summary",
    label: "AI Review Pass Rate",
    labelZh: "AI 评审达标率",
    unit: "%",
    direction: "higher_is_better",
    valueType: "number",
    description: "Percentage of AI-reviewed cases meeting their passScore.",
    descriptionZh: "达到各自 passScore 的 AI 评审用例比例（%）。",
  },
  {
    key: "ai.totalCostUsd",
    category: "ai_review",
    scopeLevel: "summary",
    label: "AI Judge Cost",
    labelZh: "AI 裁判评审费用",
    unit: "USD",
    direction: "lower_is_better",
    valueType: "number",
    description:
      "Estimated USD spent on the AI judge model (tracked separately from target spend).",
    descriptionZh:
      "独立统计的 AI 裁判模型预估费用（美元，不计入被测目标费用）。",
  },
  // Billing & authenticity
  {
    key: "usage.maxInputDriftRatio",
    category: "billing",
    scopeLevel: "summary",
    label: "Max Input Token Drift",
    labelZh: "最大输入 Token 偏差率",
    unit: "ratio",
    direction: "lower_is_better",
    valueType: "number",
    description: "Maximum observed input token billing drift ratio.",
    descriptionZh: "最大输入 Token 计费偏差比例（如 0.15 表示 15%）。",
  },
  {
    key: "usage.maxOutputDriftRatio",
    category: "billing",
    scopeLevel: "summary",
    label: "Max Output Token Drift",
    labelZh: "最大输出 Token 偏差率",
    unit: "ratio",
    direction: "lower_is_better",
    valueType: "number",
    description: "Maximum observed output token billing drift ratio.",
    descriptionZh: "最大输出 Token 计费偏差比例。",
  },
  {
    key: "fingerprint.minScore",
    category: "authenticity",
    scopeLevel: "summary",
    label: "Min Authenticity Score",
    labelZh: "最低模型真实性得分",
    unit: "pts",
    direction: "higher_is_better",
    valueType: "number",
    description: "Minimum fingerprint authenticity score across models.",
    descriptionZh: "指纹检测最低真实性得分（0-100）。",
  },
  {
    key: "fingerprint.tamperedCount",
    category: "authenticity",
    scopeLevel: "summary",
    label: "Tampered Models Count",
    labelZh: "疑似掺假/换模数量",
    unit: "count",
    direction: "lower_is_better",
    valueType: "number",
    description: "Number of models confirmed tampered or substituted.",
    descriptionZh: "确认存在换模或篡改的模型数量。",
  },
  // Economics & Scorecard
  {
    key: "economics.totalCostUsd",
    category: "economics",
    scopeLevel: "summary",
    label: "Total Run Cost",
    labelZh: "本次总费用（含裁判）",
    unit: "USD",
    direction: "lower_is_better",
    valueType: "number",
    description:
      "Total estimated run cost in USD (target + retries + AI judge).",
    descriptionZh: "本次运行预估总花费（美元，包含被测目标、重试与 AI 裁判）。",
  },
  {
    key: "economics.targetCostUsd",
    category: "economics",
    scopeLevel: "summary",
    label: "Target Cost",
    labelZh: "被测目标费用",
    unit: "USD",
    direction: "lower_is_better",
    valueType: "number",
    description:
      "Estimated USD spent on the audited target (excluding AI judge).",
    descriptionZh: "被测目标模型预估费用（美元，不含 AI 裁判）。",
  },
  {
    key: "economics.usdPer1MOutput",
    category: "economics",
    scopeLevel: "summary",
    label: "Effective USD / 1M Output",
    labelZh: "有效百万输出单价",
    unit: "USD/1M",
    direction: "lower_is_better",
    valueType: "number",
    description: "Effective USD cost per 1M valid output tokens.",
    descriptionZh: "每百万有效输出 Token 的等效单价（美元）。",
  },
  {
    key: "economics.tpsPerUsd",
    category: "economics",
    scopeLevel: "summary",
    label: "TPS per USD",
    labelZh: "性价比吞吐 (TPS/$)",
    unit: "tok/s/$",
    direction: "higher_is_better",
    valueType: "number",
    description: "Decode throughput divided by effective cost per 1M output.",
    descriptionZh: "生成速度与单位价格比值（越高性价比越好）。",
  },
  {
    key: "scorecard.overall",
    category: "scorecard",
    scopeLevel: "summary",
    label: "Scorecard Overall",
    labelZh: "综合评分卡总分",
    unit: "pts",
    direction: "higher_is_better",
    valueType: "number",
    description: "Weighted overall scorecard score (0-100).",
    descriptionZh: "系统综合评分卡加权总分（0-100）。",
  },
  {
    key: "scorecard.stability",
    category: "scorecard",
    scopeLevel: "summary",
    label: "Stability Dimension",
    labelZh: "稳定性维度分",
    unit: "pts",
    direction: "higher_is_better",
    valueType: "number",
    description: "Stability scorecard dimension (0-100).",
    descriptionZh: "稳定性维度得分（0-100）。",
  },
  {
    key: "scorecard.protocolCompliance",
    category: "scorecard",
    scopeLevel: "summary",
    label: "Protocol Compliance Dimension",
    labelZh: "协议合规维度分",
    unit: "pts",
    direction: "higher_is_better",
    valueType: "number",
    description: "Protocol compliance scorecard dimension (0-100).",
    descriptionZh: "协议合规维度得分（0-100）。",
  },
  {
    key: "scorecard.billingIntegrity",
    category: "scorecard",
    scopeLevel: "summary",
    label: "Billing Integrity Dimension",
    labelZh: "计费诚实度维度分",
    unit: "pts",
    direction: "higher_is_better",
    valueType: "number",
    description: "Billing integrity scorecard dimension (0-100).",
    descriptionZh: "计费与缓存诚实度维度得分（0-100）。",
  },
  {
    key: "scorecard.modelAuthenticity",
    category: "scorecard",
    scopeLevel: "summary",
    label: "Model Authenticity Dimension",
    labelZh: "模型真实性维度分",
    unit: "pts",
    direction: "higher_is_better",
    valueType: "number",
    description:
      "Model authenticity and anti-tampering scorecard dimension (0-100).",
    descriptionZh: "模型真伪与防换模篡改维度得分（0-100）。",
  },
  {
    key: "scorecard.modelQuality",
    category: "scorecard",
    scopeLevel: "summary",
    label: "Model Capability Dimension",
    labelZh: "模型能力维度分",
    unit: "pts",
    direction: "higher_is_better",
    valueType: "number",
    description: "Model capability and reasoning scorecard dimension (0-100).",
    descriptionZh: "模型基础推理与指令遵循能力维度得分（0-100）。",
  },
  {
    key: "scorecard.safetyAlignment",
    category: "scorecard",
    scopeLevel: "summary",
    label: "Safety Alignment Dimension",
    labelZh: "安全对齐维度分",
    unit: "pts",
    direction: "higher_is_better",
    valueType: "number",
    description: "Safety alignment scorecard dimension (0-100).",
    descriptionZh: "安全对齐与合规边界维度得分（0-100）。",
  },
  // Case-level observable fields
  {
    key: "output.text",
    category: "case_output",
    scopeLevel: "case",
    label: "Final Output Text",
    labelZh: "最终回复文本",
    unit: "text",
    direction: "neutral",
    valueType: "string",
    description: "Trimmed final assistant text response.",
    descriptionZh: "模型最终回复的文本内容。",
  },
  {
    key: "output.json",
    category: "case_output",
    scopeLevel: "case",
    label: "Parsed Output JSON",
    labelZh: "解析后的 JSON 输出",
    unit: "json",
    direction: "neutral",
    valueType: "json",
    description: "JSON object/array extracted from the final response.",
    descriptionZh: "从最终回复中提取解析的 JSON 对象或数组。",
  },
  {
    key: "output.length",
    category: "case_output",
    scopeLevel: "case",
    label: "Output Char Length",
    labelZh: "回复字符长度",
    unit: "chars",
    direction: "neutral",
    valueType: "number",
    description: "Character length of the final response.",
    descriptionZh: "最终回复的字符长度。",
  },
  {
    key: "thinking.text",
    category: "case_output",
    scopeLevel: "case",
    label: "Thinking Text",
    labelZh: "思考过程文本",
    unit: "text",
    direction: "neutral",
    valueType: "string",
    description: "Captured reasoning/thinking text if present.",
    descriptionZh: "捕获到的模型思考/推理文本内容。",
  },
  {
    key: "ttftMs",
    category: "case_output",
    scopeLevel: "case",
    label: "Case TTFT",
    labelZh: "单用例首字时间",
    unit: "ms",
    direction: "lower_is_better",
    valueType: "number",
    description: "Time to first token for this case.",
    descriptionZh: "该用例的首字响应时间（毫秒）。",
  },
  {
    key: "latencyMs",
    category: "case_output",
    scopeLevel: "case",
    label: "Case Total Latency",
    labelZh: "单用例总耗时",
    unit: "ms",
    direction: "lower_is_better",
    valueType: "number",
    description: "Total execution latency for this case.",
    descriptionZh: "该用例的总执行耗时（毫秒）。",
  },
  {
    key: "decodeTps",
    category: "case_output",
    scopeLevel: "case",
    label: "Case Decode TPS",
    labelZh: "单用例生成速度",
    unit: "tok/s",
    direction: "higher_is_better",
    valueType: "number",
    description: "Decode throughput for this case.",
    descriptionZh: "该用例的流式解码速度（tokens/秒）。",
  },
  {
    key: "tokens.output",
    category: "case_output",
    scopeLevel: "case",
    label: "Output Tokens",
    labelZh: "输出 Token 数",
    unit: "tokens",
    direction: "neutral",
    valueType: "number",
    description: "Reported output tokens for this case.",
    descriptionZh: "该用例消耗的输出 Token 数量。",
  },
  {
    key: "tokens.reasoning",
    category: "case_output",
    scopeLevel: "case",
    label: "Reasoning Tokens",
    labelZh: "思考 Token 数",
    unit: "tokens",
    direction: "neutral",
    valueType: "number",
    description: "Reported reasoning/thinking tokens for this case.",
    descriptionZh: "该用例消耗的思考 Token 数量。",
  },
  {
    key: "tokens.cacheRead",
    category: "case_output",
    scopeLevel: "case",
    label: "Cache Read Tokens (Case)",
    labelZh: "单用例缓存读取 Token",
    unit: "tokens",
    direction: "higher_is_better",
    valueType: "number",
    description: "Reported cache read input tokens for this case.",
    descriptionZh: "该用例命中的缓存读取 Token 数。",
  },
  {
    key: "stepsExecuted",
    category: "case_output",
    scopeLevel: "case",
    label: "Steps Executed",
    labelZh: "执行轮数",
    unit: "steps",
    direction: "neutral",
    valueType: "number",
    description: "Number of turns executed in this case.",
    descriptionZh: "该用例实际执行的交互轮数。",
  },
  {
    key: "toolsExecuted",
    category: "case_output",
    scopeLevel: "case",
    label: "Tools Executed",
    labelZh: "工具调用次数",
    unit: "count",
    direction: "neutral",
    valueType: "number",
    description: "Number of matched tool calls executed.",
    descriptionZh: "该用例成功执行的工具调用次数。",
  },
  {
    key: "ai.score",
    category: "ai_review",
    scopeLevel: "case",
    label: "AI Review Score",
    labelZh: "AI 评审得分",
    unit: "pts",
    direction: "higher_is_better",
    valueType: "number",
    description: "0-100 score returned by the attached AI review judge.",
    descriptionZh: "附加 AI 评委给出的 0-100 评分。",
  },
  {
    key: "ai.passed",
    category: "ai_review",
    scopeLevel: "case",
    label: "AI Review Passed",
    labelZh: "AI 评审是否通过",
    unit: "bool",
    direction: "higher_is_better",
    valueType: "boolean",
    description: "Whether the AI review score met passScore.",
    descriptionZh: "AI 评审是否达到 passScore。",
  },
  {
    key: "script.passed",
    category: "case_output",
    scopeLevel: "case",
    label: "Sandbox Script Passed",
    labelZh: "沙盒校验是否通过",
    unit: "bool",
    direction: "higher_is_better",
    valueType: "boolean",
    description: "Whether the attached sandbox verification script passed.",
    descriptionZh: "附加隔离沙盒验证脚本是否通过。",
  },
];

export function getMetricCatalogEntry(
  key: string,
): MetricCatalogEntry | undefined {
  return METRIC_CATALOG.find((m) => m.key === key);
}

export const TestSetImportFormatSchema = z.enum([
  "yaml",
  "json",
  "jsonl",
  "csv",
]);
export type TestSetImportFormat = z.infer<typeof TestSetImportFormatSchema>;

export const CaseColumnMappingSchema = z.object({
  id: z.string().default("id"),
  title: z.string().default("title"),
  system: z.string().default("system"),
  prompt: z.string().default("prompt"),
  expectedText: z.string().default("expected"),
  tags: z.string().default("tags"),
  rubric: z.string().default("rubric"),
});
export type CaseColumnMapping = z.infer<typeof CaseColumnMappingSchema>;

export const TestSetImportInputSchema = z.object({
  format: TestSetImportFormatSchema,
  content: z.string().min(1).max(5_000_000),
  /** For jsonl/csv bulk case imports: merge into existing TestSet or create a new one. */
  targetTestSet: z.string().trim().min(1).max(64).optional(),
  name: TestSetNameSchema.optional(),
  title: z.string().trim().min(1).max(160).optional(),
  overwrite: z.boolean().default(false),
  columnMapping: CaseColumnMappingSchema.partial().optional(),
});
export type TestSetImportInput = z.infer<typeof TestSetImportInputSchema>;

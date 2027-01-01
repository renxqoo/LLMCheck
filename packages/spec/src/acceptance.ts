import { z } from "zod";
import { ConcurrencySchema, DEFAULT_CONCURRENCY } from "./concurrency.ts";
import {
  CURSOR_PROTOCOL,
  CursorTemplateSchema,
  HttpUrlSchema,
  ProtocolIdSchema,
  type CursorDriver,
} from "./protocols.ts";
import { TargetCreateInputSchema } from "./target.ts";
import { RunRequestSchema, RunStatusSchema } from "./run.ts";
import { EvaluationVerdictSchema } from "./test-sets.ts";

const CURSOR_DRIVERS = Object.keys(CURSOR_PROTOCOL) as [
  CursorDriver,
  ...CursorDriver[],
];

export const CursorDriverSchema = z.enum(CURSOR_DRIVERS);

export const ChannelCheckLevelSchema = z.enum([
  "quick",
  "standard",
  "thorough",
  "agent",
]);
export type ChannelCheckLevel = z.infer<typeof ChannelCheckLevelSchema>;

export const ConnectionSchema = z.union([
  z.strictObject({
    targetName: TargetCreateInputSchema.shape.name,
    expectedTarget: RunRequestSchema.shape.expectedTarget,
  }),
  z.strictObject({ baseUrl: HttpUrlSchema, apiKey: z.string().trim().min(1) }),
]);
export type ChannelConnection = z.infer<typeof ConnectionSchema>;
export const DiscoverySchema = z.strictObject({
  connection: ConnectionSchema,
  protocol: ProtocolIdSchema,
});
export const ChannelCheckSchema = z
  .strictObject({
    connections: z.array(ConnectionSchema).min(1).max(8),
    models: z.array(z.string().trim().min(1).max(256)).min(1).max(50),
    protocols: z.array(ProtocolIdSchema).max(4),
    level: ChannelCheckLevelSchema,
    agents: z.array(CursorDriverSchema).max(CURSOR_DRIVERS.length),
    tasks: z
      .array(CursorTemplateSchema)
      .min(1)
      .max(2)
      .default(["cursor-chain"]),
    steps: z.number().int().min(1).max(100),
    rounds: z.number().int().min(1).max(10),
    concurrency: ConcurrencySchema.default(DEFAULT_CONCURRENCY),
    maxUsd: z.number().min(0.01).max(1000),
    includePromptCache: z.boolean().optional(),
    testSetId: RunRequestSchema.shape.testSetId,
    testSetName: RunRequestSchema.shape.testSetName,
    expectedTestSet: RunRequestSchema.shape.expectedTestSet,
  })
  .superRefine((v, ctx) => {
    const problem = (message: string) =>
      ctx.addIssue({ code: "custom", message });
    const names = v.connections.map((c) =>
      "targetName" in c ? c.targetName : "",
    );
    if (
      [names, v.tasks, v.protocols, v.models, v.agents].some(
        (a) => new Set<string>(a).size !== a.length,
      )
    )
      problem("Duplicate channel, protocol, model or agent");
    const hasCustomTestSet = Boolean(v.testSetId || v.testSetName);
    if (v.expectedTestSet && !hasCustomTestSet)
      problem("A playbook revision requires a saved test set");
    if (
      !hasCustomTestSet &&
      (v.level === "agent" ? !v.agents.length : !v.protocols.length)
    )
      problem("Select the required agents and protocols");
    if (v.connections.length * v.models.length * v.rounds > 100)
      problem(
        "A check supports up to 100 channel/model runs including repetitions",
      );
  });
export type ChannelCheckInput = z.infer<typeof ChannelCheckSchema>;

export const CheckSampleAgentSchema = z.object({
  task: z.string(),
  driver: z.string(),
  steps: z.number().int().nonnegative(),
  target: z.number().int().nonnegative(),
  passed: z.boolean(),
});
export type CheckSampleAgent = z.infer<typeof CheckSampleAgentSchema>;

export const ProtocolCheckBreakdownSchema = z.object({
  protocol: ProtocolIdSchema,
  passed: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  ttftMs: z.number().nonnegative().optional(),
  tps: z.number().nonnegative().optional(),
  latencyMs: z.number().nonnegative().optional(),
  cacheReadTokens: z.number().int().nonnegative().optional(),
  verifiedCacheReadTokens: z.number().int().nonnegative().optional(),
  effectiveInputTokens: z.number().int().nonnegative().optional(),
  cacheHitRatePct: z.number().min(0).max(100).optional(),
});
export type ProtocolCheckBreakdown = z.infer<
  typeof ProtocolCheckBreakdownSchema
>;

export const CheckSampleSchema = z.object({
  channel: z.string(),
  model: z.string(),
  round: z.number().int().positive(),
  state: RunStatusSchema,
  runId: z.string().optional(),
  progress: z.string().optional(),
  passed: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  warnings: z.number().int().nonnegative(),
  failures: z.number().int().nonnegative(),
  usd: z.number().nonnegative(),
  latencyMs: z.number().nonnegative().optional(),
  ttftMs: z.number().nonnegative().optional(),
  tps: z.number().nonnegative().optional(),
  cacheReadTokens: z.number().int().nonnegative().optional(),
  verifiedCacheReadTokens: z.number().int().nonnegative().optional(),
  effectiveInputTokens: z.number().int().nonnegative().optional(),
  cacheCreationTokens: z.number().int().nonnegative().optional(),
  cacheHitRatePct: z.number().min(0).max(100).optional(),
  cacheSpeedupRatio: z.number().positive().optional(),
  protocolBreakdown: z.array(ProtocolCheckBreakdownSchema).optional(),
  reason: z.string().optional(),
  reasonCode: z.string().optional(),
  verdict: EvaluationVerdictSchema.optional(),
  verdictLabel: z.string().optional(),
  customScore: z.number().min(0).max(100).optional(),
  ruleFailures: z.array(z.string()).optional(),
  agents: z.array(CheckSampleAgentSchema),
});
export type CheckSample = z.infer<typeof CheckSampleSchema>;

export const ChannelRecommendationVerdictSchema = z.enum([
  "pending",
  "hold",
  "limited",
  "sample",
  "primary",
  "backup",
]);
export type ChannelRecommendationVerdict = z.infer<
  typeof ChannelRecommendationVerdictSchema
>;

export const ChannelRecommendationSchema = z.object({
  channel: z.string(),
  model: z.string(),
  verdict: ChannelRecommendationVerdictSchema,
  reason: z.string(),
  reasonCode: z.string().optional(),
  evaluationVerdict: EvaluationVerdictSchema.optional(),
  verdictLabel: z.string().optional(),
  customScore: z.number().min(0).max(100).optional(),
  ruleFailures: z.array(z.string()).optional(),
  passed: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  rounds: z.number().int().nonnegative(),
  ttftMs: z.number().nonnegative().optional(),
  tps: z.number().nonnegative().optional(),
  usd: z.number().nonnegative(),
  latencyMs: z.number().nonnegative().optional(),
  cacheReadTokens: z.number().int().nonnegative().optional(),
  verifiedCacheReadTokens: z.number().int().nonnegative().optional(),
  effectiveInputTokens: z.number().int().nonnegative().optional(),
  cacheCreationTokens: z.number().int().nonnegative().optional(),
  cacheHitRatePct: z.number().min(0).max(100).optional(),
  cacheSpeedupRatio: z.number().positive().optional(),
  protocolBreakdown: z.array(ProtocolCheckBreakdownSchema).optional(),
});
export type ChannelRecommendation = z.infer<typeof ChannelRecommendationSchema>;

export const ChannelReportStatusSchema = z.enum([
  "running",
  "completed",
  "cancelled",
]);
export type ChannelReportStatus = z.infer<typeof ChannelReportStatusSchema>;

export const ChannelReportSchema = z.object({
  id: z.string(),
  status: ChannelReportStatusSchema,
  createdAt: z.string(),
  level: ChannelCheckLevelSchema,
  testSetId: z.string().optional(),
  testSetName: z.string().optional(),
  rounds: z.number().int().positive(),
  samples: z.array(CheckSampleSchema),
  rankings: z.array(ChannelRecommendationSchema),
});
export type ChannelReport = z.infer<typeof ChannelReportSchema>;

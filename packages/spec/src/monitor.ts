import { z } from "zod";
import { ConcurrencySchema } from "./concurrency.ts";
import {
  HttpUrlSchema,
  PresetIdSchema,
  ProtocolIdSchema,
} from "./protocols.ts";

export const WebhookFormatSchema = z.enum([
  "generic",
  "feishu",
  "wecom",
  "dingtalk",
  "slack",
  "telegram",
]);
export type WebhookFormat = z.infer<typeof WebhookFormatSchema>;

export const MonitorModeSchema = z.enum(["availability", "full-blood-drift"]);
export type MonitorMode = z.infer<typeof MonitorModeSchema>;

export const AlertWebhookSchema = z.object({
  url: HttpUrlSchema,
  format: WebhookFormatSchema.default("generic"),
  secretHeader: z.string().optional(),
});
export type AlertWebhook = z.infer<typeof AlertWebhookSchema>;

export const MonitorCreateInputSchema = z.object({
  name: z.string().min(1).max(64),
  targetName: z.string().min(1),
  model: z.string().min(1),
  protocol: ProtocolIdSchema.default("openai-chat"),
  mode: MonitorModeSchema.optional(),
  intervalSec: z.number().int().min(15).max(86_400).default(300),
  concurrency: ConcurrencySchema.optional(),
  preset: PresetIdSchema.default("smoke"),
  testSetId: z.string().trim().min(1).max(64).optional(),
  testSetName: z.string().trim().min(1).max(64).optional(),
  enabled: z.boolean().default(true),
  webhooks: z.array(AlertWebhookSchema).default([]),
  consecutiveFailureThreshold: z.number().int().min(1).max(20).default(2),
  driftAlertThreshold: z.number().min(0).max(100).optional(),
});
export type MonitorCreateInput = z.infer<typeof MonitorCreateInputSchema>;

export const MonitorRecordSchema = MonitorCreateInputSchema.extend({
  id: z.string(),
  targetId: z.string().nullable(),
  baselineFullBloodMean: z.number().min(0).max(100).optional(),
  baselineSampleCount: z.number().int().nonnegative().optional(),
  lastRunAt: z.string().optional(),
  createdAt: z.string(),
});
export type MonitorRecord = z.infer<typeof MonitorRecordSchema>;

export const MonitorTickSchema = z.object({
  id: z.string(),
  monitorId: z.string(),
  runId: z.string().optional(),
  available: z.boolean(),
  ttftMs: z.number().nonnegative().optional(),
  latencyMs: z.number().nonnegative(),
  score: z.number().min(0).max(100).optional(),
  fullBloodScore: z.number().min(0).max(100).optional(),
  fingerprintJsd: z.number().min(0).max(1).optional(),
  capabilityPassRate: z.number().min(0).max(1).optional(),
  decodeTps: z.number().nonnegative().optional(),
  ewmaScore: z.number().min(0).max(100).optional(),
  cusumNeg: z.number().nonnegative().optional(),
  driftDetected: z.boolean().optional(),
  errorCode: z.string().optional(),
  checkedAt: z.string(),
});
export type MonitorTick = z.infer<typeof MonitorTickSchema>;

export const HeatmapBucketSchema = z.object({
  bucketStart: z.string(),
  totalChecks: z.number().int().nonnegative(),
  availableChecks: z.number().int().nonnegative(),
  availabilityRate: z.number().min(0).max(1),
  avgTtftMs: z.number().nonnegative().optional(),
  p95LatencyMs: z.number().nonnegative().optional(),
  avgFullBloodScore: z.number().min(0).max(100).optional(),
  avgDecodeTps: z.number().nonnegative().optional(),
  driftAlerts: z.number().int().nonnegative().optional(),
});
export type HeatmapBucket = z.infer<typeof HeatmapBucketSchema>;

export const MonitorHeatmapRangeSchema = z.enum(["24h", "7d", "30d"]);
export type MonitorHeatmapRange = z.infer<typeof MonitorHeatmapRangeSchema>;

export const MonitorHeatmapSchema = z.object({
  monitorId: z.string(),
  range: MonitorHeatmapRangeSchema,
  overallAvailability: z.number().min(0).max(1),
  overallFullBloodRate: z.number().min(0).max(100).optional(),
  driftStatus: z.enum(["stable", "degrading", "drifted"]).optional(),
  totalChecks: z.number().int().nonnegative(),
  buckets: z.array(HeatmapBucketSchema),
});
export type MonitorHeatmap = z.infer<typeof MonitorHeatmapSchema>;

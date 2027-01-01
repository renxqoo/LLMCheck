import { z } from "zod";
import { ProtocolIdSchema, TraceModeSchema } from "./protocols.ts";

const failureEvents = new Set([
  "error",
  "response.error",
  "response.failed",
  "response.cancelled",
  "response.canceled",
]);
const failedStatuses = new Set(["failed", "cancelled", "canceled"]);

/** Recognize model error envelopes before compact traces drop or truncate them. */
export function isProtocolError(payload: unknown, event?: string): boolean {
  if (event && failureEvents.has(event)) return true;
  if (!payload || typeof payload !== "object") return false;
  const { type, error, status, response } = payload as Record<string, unknown>;
  if (error || (typeof type === "string" && failureEvents.has(type)))
    return true;
  if (typeof status === "string" && failedStatuses.has(status)) return true;
  if (response && typeof response === "object") {
    const nested = response as Record<string, unknown>;
    return (
      Boolean(nested.error) ||
      (typeof nested.status === "string" && failedStatuses.has(nested.status))
    );
  }
  return false;
}

export const WireTimingsSchema = z.object({
  startedAtMs: z.number(),
  firstByteAtMs: z.number().optional(),
  firstTokenAtMs: z.number().optional(),
  completedAtMs: z.number(),
  totalMs: z.number().nonnegative(),
  ttfbMs: z.number().nonnegative().optional(),
  ttftMs: z.number().nonnegative().optional(),
  lastFrameAtMs: z.number().nonnegative().optional(),
  maxItlMs: z.number().nonnegative().optional(),
  avgItlMs: z.number().nonnegative().optional(),
  p50ItlMs: z.number().nonnegative().optional(),
  p95ItlMs: z.number().nonnegative().optional(),
  chunkCount: z.number().int().nonnegative(),
});
export type WireTimings = z.infer<typeof WireTimingsSchema>;

export const WireSseFrameSchema = z.object({
  seq: z.number().int().nonnegative(),
  receivedAtMs: z.number(),
  deltaMs: z.number().nonnegative(),
  event: z.string().optional(),
  id: z.string().optional(),
  data: z.string(),
  isComment: z.boolean().default(false),
  byteLength: z.number().int().nonnegative(),
});
export type WireSseFrame = z.infer<typeof WireSseFrameSchema>;

export const WireSseStatsSchema = z.object({
  isEventStream: z.boolean(),
  frameCount: z.number().int().nonnegative(),
  commentCount: z.number().int().nonnegative(),
  hasDoneSentinel: z.boolean(),
  utf8ReplacementCount: z.number().int().nonnegative(),
  invalidJsonFrames: z.number().int().nonnegative(),
  stallCount: z.number().int().nonnegative().default(0),
  totalStallMs: z.number().nonnegative().default(0),
  abortedByClient: z.boolean(),
  abortedMidStream: z.boolean(),
});
export type WireSseStats = z.infer<typeof WireSseStatsSchema>;

export const WireExchangeSchema = z.object({
  id: z.string().min(1),
  runId: z.string().min(1),
  caseId: z.string().min(1),
  protocol: ProtocolIdSchema.optional(),
  traceMode: TraceModeSchema.default("compact"),
  method: z.string(),
  urlRedacted: z.string(),
  requestHeaders: z.record(z.string(), z.string()),
  requestBodyPreview: z.string(),
  requestBodyTruncated: z.boolean().default(false),
  requestByteLength: z.number().int().nonnegative(),
  statusCode: z.number().int().optional(),
  responseHeaders: z.record(z.string(), z.string()).default({}),
  responseBodyPreview: z.string().default(""),
  responseBodyTruncated: z.boolean().default(false),
  responseByteLength: z.number().int().nonnegative().default(0),
  timings: WireTimingsSchema,
  sseStats: WireSseStatsSchema.optional(),
  sseFrames: z.array(WireSseFrameSchema).default([]),
  reproCurl: z.string().optional(),
  hasProtocolError: z.boolean().optional(),
  error: z.string().optional(),
  createdAt: z.string(),
});
export type WireExchange = z.infer<typeof WireExchangeSchema>;

import { isProtocolError } from "@llmcheck/spec";
import type {
  ProtocolId,
  TraceMode,
  WireExchange,
  WireSseFrame,
  WireSseStats,
  WireTimings,
} from "@llmcheck/spec";
import { redactSecretsInText } from "./redaction.ts";

export const MAX_PREVIEW_CHARS = 16_384;
export const FULL_TRACE_MAX_CHARS = 2_000_000;

const COMPACT_USAGE_NUMERIC_KEYS = new Set([
  "input_tokens",
  "output_tokens",
  "prompt_tokens",
  "completion_tokens",
  "total_tokens",
  "cache_creation_input_tokens",
  "cache_read_input_tokens",
  "cached_input_tokens",
  "cache_write_input_tokens",
  "reasoning_tokens",
  "reasoning_output_tokens",
  "promptTokenCount",
  "candidatesTokenCount",
  "thoughtsTokenCount",
  "toolUsePromptTokenCount",
  "thinking_tokens",
  "cachedContentTokenCount",
  "totalTokenCount",
]);

const COMPACT_USAGE_DETAIL_KEYS = new Set([
  "input_tokens_details",
  "output_tokens_details",
  "prompt_tokens_details",
  "completion_tokens_details",
  "cache_creation",
]);

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function slimNumericSubtree(
  record: Record<string, unknown>,
  depth: number,
): Record<string, unknown> {
  const slim: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (typeof value === "number" && Number.isFinite(value)) {
      slim[key] = value;
    } else if (depth > 0) {
      const nested = asPlainObject(value);
      if (nested) {
        const sub = slimNumericSubtree(nested, depth - 1);
        if (Object.keys(sub).length > 0) slim[key] = sub;
      }
    }
  }
  return slim;
}

function slimUsageRecord(
  usage: Record<string, unknown>,
): Record<string, unknown> {
  const slim: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(usage)) {
    if (
      COMPACT_USAGE_NUMERIC_KEYS.has(key) &&
      typeof value === "number" &&
      Number.isFinite(value)
    ) {
      slim[key] = value;
    } else if (COMPACT_USAGE_DETAIL_KEYS.has(key)) {
      const nested = asPlainObject(value);
      if (nested) {
        const sub = slimNumericSubtree(nested, 1);
        if (Object.keys(sub).length > 0) slim[key] = sub;
      }
    }
  }
  return slim;
}

function hasUsageTokenNumber(usage: Record<string, unknown>): boolean {
  for (const value of Object.values(usage)) {
    if (typeof value === "number" && Number.isFinite(value)) return true;
    const nested = asPlainObject(value);
    if (nested) {
      for (const subVal of Object.values(nested)) {
        if (typeof subVal === "number" && Number.isFinite(subVal)) return true;
      }
    }
  }
  return false;
}

export function extractCompactUsageJson(
  text: string,
  maxChars: number,
  options?: {
    readonly includeType?: boolean;
    readonly redact?: (raw: string) => string;
  },
): string | null {
  return compactUsage(parseObject(text), maxChars, options);
}

function parseObject(text: string) {
  try {
    return asPlainObject(JSON.parse(text));
  } catch {
    return undefined;
  }
}

function compactUsage(
  record: Record<string, unknown> | undefined,
  maxChars: number,
  options?: {
    readonly includeType?: boolean;
    readonly redact?: (raw: string) => string;
  },
): string | null {
  if (!record) return null;

  const typeField =
    options?.includeType && typeof record.type === "string"
      ? { type: record.type }
      : {};
  const respUsage = asPlainObject(asPlainObject(record.response)?.usage);
  const msgUsage = asPlainObject(asPlainObject(record.message)?.usage);
  const topUsage = asPlainObject(record.usage);
  const usageMetadata = asPlainObject(record.usageMetadata);

  const validResp =
    respUsage && hasUsageTokenNumber(respUsage) ? respUsage : undefined;
  const validMsg =
    msgUsage && hasUsageTokenNumber(msgUsage) ? msgUsage : undefined;
  const validTop =
    topUsage && hasUsageTokenNumber(topUsage) ? topUsage : undefined;
  const validMeta =
    usageMetadata && hasUsageTokenNumber(usageMetadata)
      ? usageMetadata
      : undefined;

  const build = (slim: boolean): Record<string, unknown> | null => {
    const pick = (u: Record<string, unknown>) =>
      slim ? slimUsageRecord(u) : u;
    if (validResp) {
      const u = pick(validResp);
      return hasUsageTokenNumber(u)
        ? { ...typeField, response: { usage: u } }
        : null;
    }
    if (validMsg) {
      const u = pick(validMsg);
      return hasUsageTokenNumber(u)
        ? { ...typeField, message: { usage: u } }
        : null;
    }
    if (validTop || validMeta) {
      const out: Record<string, unknown> = { ...typeField };
      let any = false;
      if (validTop) {
        const u = pick(validTop);
        if (hasUsageTokenNumber(u)) {
          out.usage = u;
          any = true;
        }
      }
      if (validMeta) {
        const u = pick(validMeta);
        if (hasUsageTokenNumber(u)) {
          out.usageMetadata = u;
          any = true;
        }
      }
      return any ? out : null;
    }
    return null;
  };

  const finalize = (
    candidate: Record<string, unknown> | null,
  ): string | null => {
    if (!candidate) return null;
    const raw = JSON.stringify(candidate);
    const out = options?.redact ? options.redact(raw) : raw;
    return out.length <= maxChars ? out : null;
  };

  return finalize(build(false)) ?? finalize(build(true));
}

export function isTextualContentType(contentType: string): boolean {
  const lower = contentType.toLowerCase();
  return (
    lower.includes("json") ||
    lower.includes("text/") ||
    lower.includes("event-stream") ||
    lower.includes("xml") ||
    lower.includes("form-urlencoded")
  );
}

export function redactAndSlice(
  text: string,
  knownSecrets: readonly string[],
  traceMode: TraceMode,
): { preview: string; truncated: boolean } {
  // Always redact BEFORE slicing so secrets straddling boundaries cannot leak
  const redacted = redactSecretsInText(text, knownSecrets);
  const limit = traceMode === "full" ? FULL_TRACE_MAX_CHARS : MAX_PREVIEW_CHARS;
  if (redacted.length > limit) {
    return {
      preview: `${redacted.slice(0, limit)}…[truncated]`,
      truncated: true,
    };
  }
  return { preview: redacted, truncated: false };
}

// Retain the meter when a large JSON response would otherwise end mid-payload.
// The preview stays marked as truncated and never replaces the forwarded bytes.
export function responsePreview(
  bytes: Uint8Array,
  knownSecrets: readonly string[],
  traceMode: TraceMode,
): { preview: string; truncated: boolean; hasProtocolError: boolean } {
  const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  const body = parseObject(text);
  const result = {
    ...redactAndSlice(text, knownSecrets, traceMode),
    hasProtocolError: isProtocolError(body),
  };
  if (!result.truncated) return result;
  const limit = traceMode === "full" ? FULL_TRACE_MAX_CHARS : MAX_PREVIEW_CHARS;
  const compact = compactUsage(body, limit, {
    redact: (raw) => redactSecretsInText(raw, knownSecrets),
  });
  if (compact !== null) {
    return { ...result, preview: compact };
  }
  return result;
}

export function requestBodyPreview(
  bytes: Uint8Array,
  contentType: string,
  knownSecrets: readonly string[],
  traceMode: TraceMode,
): { preview: string; truncated: boolean } {
  if (bytes.byteLength === 0) {
    return { preview: "", truncated: false };
  }
  if (isTextualContentType(contentType) || contentType === "") {
    return redactAndSlice(
      new TextDecoder("utf-8", { fatal: false }).decode(bytes),
      knownSecrets,
      traceMode,
    );
  }
  return {
    preview: `[binary ${contentType} ${bytes.byteLength} bytes]`,
    truncated: false,
  };
}

export interface WireExchangeRouteMeta {
  readonly runId: string;
  readonly caseId: string;
  readonly protocol?: ProtocolId;
  readonly traceMode?: TraceMode;
}

export interface WireExchangeTimingInput {
  readonly startedAtMs: number;
  readonly completedAtMs: number;
  readonly firstByteAtMs?: number;
  readonly firstTokenAtMs?: number;
  readonly ttftRefMs?: number;
  readonly lastFrameAtMs?: number;
  readonly maxItlMs?: number;
  readonly avgItlMs?: number;
  readonly p50ItlMs?: number;
  readonly p95ItlMs?: number;
  readonly chunkCount: number;
}

export interface BuildWireExchangeInput {
  readonly id: string;
  readonly route: WireExchangeRouteMeta;
  readonly traceMode?: TraceMode;
  readonly method: string;
  readonly urlRedacted: string;
  readonly requestHeaders: Record<string, string>;
  readonly requestBodyPreview: string;
  readonly requestBodyTruncated?: boolean;
  readonly requestByteLength: number;
  readonly statusCode?: number;
  readonly responseHeaders?: Record<string, string>;
  readonly responseBodyPreview?: string;
  readonly responseBodyTruncated?: boolean;
  readonly responseByteLength?: number;
  readonly timings: WireExchangeTimingInput;
  readonly sseStats?: WireSseStats;
  readonly sseFrames?: WireSseFrame[];
  readonly hasProtocolError?: boolean;
  readonly error?: string;
}

function buildWireTimings(input: WireExchangeTimingInput): WireTimings {
  const timings: WireTimings = {
    startedAtMs: input.startedAtMs,
    completedAtMs: input.completedAtMs,
    totalMs: Math.max(0, input.completedAtMs - input.startedAtMs),
    chunkCount: input.chunkCount,
  };
  if (input.firstByteAtMs !== undefined) {
    timings.firstByteAtMs = input.firstByteAtMs;
    timings.ttfbMs = Math.max(0, input.firstByteAtMs - input.startedAtMs);
  }
  if (input.firstTokenAtMs !== undefined) {
    timings.firstTokenAtMs = input.firstTokenAtMs;
    timings.ttftMs = Math.max(0, input.firstTokenAtMs - input.startedAtMs);
  } else if (input.ttftRefMs !== undefined) {
    timings.ttftMs = Math.max(0, input.ttftRefMs - input.startedAtMs);
  }
  if (input.lastFrameAtMs !== undefined) {
    timings.lastFrameAtMs = input.lastFrameAtMs;
  }
  if (input.maxItlMs !== undefined) timings.maxItlMs = input.maxItlMs;
  if (input.avgItlMs !== undefined) timings.avgItlMs = input.avgItlMs;
  if (input.p50ItlMs !== undefined) timings.p50ItlMs = input.p50ItlMs;
  if (input.p95ItlMs !== undefined) timings.p95ItlMs = input.p95ItlMs;
  return timings;
}

export function buildWireExchange(input: BuildWireExchangeInput): WireExchange {
  return {
    id: input.id,
    runId: input.route.runId,
    caseId: input.route.caseId,
    protocol: input.route.protocol,
    traceMode: input.traceMode ?? input.route.traceMode ?? "compact",
    method: input.method,
    urlRedacted: input.urlRedacted,
    requestHeaders: input.requestHeaders,
    requestBodyPreview: input.requestBodyPreview,
    requestBodyTruncated: input.requestBodyTruncated ?? false,
    requestByteLength: input.requestByteLength,
    statusCode: input.statusCode,
    responseHeaders: input.responseHeaders ?? {},
    responseBodyPreview: input.responseBodyPreview ?? "",
    responseBodyTruncated: input.responseBodyTruncated ?? false,
    responseByteLength: input.responseByteLength ?? 0,
    timings: buildWireTimings(input.timings),
    sseStats: input.sseStats,
    sseFrames: input.sseFrames ?? [],
    ...(input.hasProtocolError ? { hasProtocolError: true } : {}),
    error: input.error,
    createdAt: new Date().toISOString(),
  };
}

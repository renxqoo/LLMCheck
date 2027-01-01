import { joinRelayUrl, mergeQueryParams } from "@llmcheck/wire-proxy/url";
import type { AuthScheme, ProtocolId, UsageMetrics } from "@llmcheck/spec";
import type { NormalizedResponse, StreamValidationSummary } from "../types.ts";
import type {
  FramingTokenInput,
  MultimodalTokenBreakdown,
  MultimodalTokenInput,
  RawTimings,
  StreamFrameClassification,
} from "./adapter.ts";

export const EMPTY_STREAM_FRAME_CLASSIFICATION: StreamFrameClassification = {
  hasReasoning: false,
  hasVisible: false,
  outputChars: 0,
};

/**
 * Narrows an unknown JSON value to a plain non-array object record.
 */
export function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

export function withQueryKey(
  url: string,
  apiKey: string,
  scheme?: AuthScheme,
): string {
  return scheme === "query-key"
    ? mergeQueryParams(url, { key: apiKey }, true)
    : url;
}

export function probeUrl(
  params: { baseUrl: string; apiKey: string; authScheme?: AuthScheme },
  path: string,
  search = "",
): string {
  return withQueryKey(
    joinRelayUrl(params.baseUrl, path, search),
    params.apiKey,
    params.authScheme,
  );
}

/**
 * Builds protocol HTTP authentication headers preserving `x-api-key`, `api-key`,
 * `x-goog-api-key`, `query-key` (omits auth header), and `bearer` semantics.
 */
export function buildAuthHeaders(
  apiKey: string,
  authScheme: AuthScheme | undefined,
  defaultScheme: Exclude<AuthScheme, "query-key"> = "bearer",
  extra?: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = { ...(extra ?? {}) };
  const scheme = authScheme ?? defaultScheme;
  switch (scheme) {
    case "query-key":
      return headers;
    case "x-api-key":
      headers["x-api-key"] = apiKey;
      return headers;
    case "api-key":
      headers["api-key"] = apiKey;
      return headers;
    case "x-goog-api-key":
      headers["x-goog-api-key"] = apiKey;
      return headers;
    case "bearer":
      headers.authorization = `Bearer ${apiKey}`;
      return headers;
  }
}

/**
 * Constructs the canonical error `NormalizedResponse` skeleton shared across
 * JSON protocol parsers.
 */
export function buildErrorResponse(params: {
  readonly protocol: ProtocolId;
  readonly statusCode: number;
  readonly errorBody: unknown;
  readonly rawBodyText: string;
  readonly headers: Record<string, string>;
  readonly timings: RawTimings;
}): NormalizedResponse {
  return {
    protocol: params.protocol,
    statusCode: params.statusCode,
    ok: false,
    text: "",
    toolCalls: [],
    usage: {},
    errorBody: params.errorBody,
    rawBodyText: params.rawBodyText,
    headers: params.headers,
    ttftMs: undefined,
    totalMs: params.timings.totalMs,
    aborted: false,
  };
}

/**
 * Appends common UTF-8 / invalid-JSON / broken-tool-JSON violations and builds
 * the canonical `StreamValidationSummary`.
 */
export function finalizeSseViolations(params: {
  readonly violations: string[];
  readonly frameCount: number;
  readonly hasEndMarker: boolean;
  readonly utf8Corrupted: boolean;
  readonly invalidJsonFrames: number;
  readonly toolCallJsonBroken: boolean;
  readonly abortedEarly: boolean;
  readonly utf8Message?: string;
  readonly toolJsonMessage?: string;
}): StreamValidationSummary {
  const { violations } = params;
  if (params.utf8Corrupted) {
    violations.push(
      params.utf8Message ?? "Corrupted UTF-8 sequence in SSE stream",
    );
  }
  if (params.invalidJsonFrames > 0) {
    violations.push(
      `Encountered ${params.invalidJsonFrames} invalid JSON SSE frame(s)`,
    );
  }
  if (params.toolCallJsonBroken) {
    violations.push(
      params.toolJsonMessage ??
        "Assembled streaming tool call arguments contain invalid JSON",
    );
  }
  return {
    isEventStream: true,
    frameCount: params.frameCount,
    hasEndMarker: params.hasEndMarker,
    stateTransitionsValid: violations.length === 0,
    stateViolations: violations,
    utf8Corrupted: params.utf8Corrupted,
    invalidJsonFrames: params.invalidJsonFrames,
    toolCallJsonBroken: params.toolCallJsonBroken,
    abortedEarly: params.abortedEarly,
  };
}

export function isHttpSuccess(status: number): boolean {
  return status >= 200 && status < 300;
}

/** NormalizedResponse represents candidate zero, including when frames interleave. */
export function primaryCandidate(values: unknown) {
  if (!Array.isArray(values)) return undefined;
  return asRecord(
    values.find((value, position) => (value?.index ?? position) === 0),
  );
}

export function hasAnyUsageField(usage: UsageMetrics): boolean {
  return (
    usage.inputTokens !== undefined ||
    usage.outputTokens !== undefined ||
    usage.toolInputTokens !== undefined ||
    usage.reasoningTokens !== undefined ||
    usage.cacheCreationInputTokens !== undefined ||
    usage.cacheReadInputTokens !== undefined ||
    usage.totalTokens !== undefined
  );
}

export function computeCappedTokenLimit(
  existing: unknown,
  limit: number,
  minAllowed = 1,
): number | "conflict" {
  if (
    existing !== undefined &&
    (typeof existing !== "number" ||
      !Number.isSafeInteger(existing) ||
      existing <= 0)
  ) {
    return "conflict";
  }
  const cap = Math.min(existing ?? limit, limit);
  if (cap < minAllowed) return "conflict";
  return cap;
}

export function computeFramingTokens(
  input: FramingTokenInput,
  config: {
    readonly perMessageOverhead: number;
    readonly wrapperPerTool: number;
    readonly baseReplyPrimer?: number;
  },
): number {
  const countText =
    input.countTextTokens ?? ((text: string) => Math.ceil(text.length / 4));
  const baseReplyPrimer = config.baseReplyPrimer ?? 4;
  let total =
    baseReplyPrimer +
    Math.max(1, input.messageCount) * config.perMessageOverhead;
  if (input.system && input.system.trim().length > 0) {
    total += config.perMessageOverhead + countText(input.system, input.model);
  }
  if (input.tools && input.tools.length > 0) {
    const serialized = JSON.stringify(input.tools);
    total +=
      countText(serialized, input.model) +
      input.tools.length * config.wrapperPerTool;
  }
  return total;
}

export function computeOpenAiMultimodalTokens(
  input: MultimodalTokenInput,
): MultimodalTokenBreakdown {
  let imageTokens = 0;
  for (const img of input.images ?? []) {
    const w = Math.max(1, img.width);
    const h = Math.max(1, img.height);
    if (img.detail === "low") {
      imageTokens += 85;
    } else {
      let sw = w;
      let sh = h;
      const maxSide = Math.max(sw, sh);
      if (maxSide > 2048) {
        const r = 2048 / maxSide;
        sw *= r;
        sh *= r;
      }
      const minSide = Math.min(sw, sh);
      if (minSide > 768) {
        const r = 768 / minSide;
        sw *= r;
        sh *= r;
      }
      const tiles = Math.ceil(sw / 512) * Math.ceil(sh / 512);
      imageTokens += 85 + 170 * tiles;
    }
  }
  const pdfTokens = Math.max(0, input.pdfPages ?? 0) * 258;
  const audioTokens = Math.ceil(Math.max(0, input.audioDurationSec ?? 0) * 32);
  return {
    totalTokens: imageTokens + pdfTokens + audioTokens,
    breakdown: { images: imageTokens, pdf: pdfTokens, audio: audioTokens },
  };
}

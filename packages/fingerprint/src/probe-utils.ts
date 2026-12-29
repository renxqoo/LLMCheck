import type { AuthScheme, ProtocolId, UsageMetrics } from "@llmcheck/spec";
import {
  effectiveInputTokens,
  executeRawProtocolRequest,
  type NormalizedRequest,
  type NormalizedResponse,
} from "@llmcheck/protocols";
import { round4 } from "./stats.ts";

export const REASONING_SEQUENCE_RETRY_MAX_TOKENS = 16384;

/**
 * Detects responses where a reasoning-by-default model consumed the entire
 * `max_tokens` budget on internal thinking, returning HTTP 200 with empty visible text.
 */
export function isReasoningLengthTruncation(resp: NormalizedResponse): boolean {
  return (
    resp.ok &&
    !resp.text.trim() &&
    resp.finishReason === "length" &&
    ((resp.thinkingText?.length ?? 0) > 0 ||
      (resp.usage.reasoningTokens ?? 0) > 0)
  );
}

/**
 * Executes a probe request and retries once with a higher `maxTokens` ceiling when
 * a reasoning-by-default model exhausts the initial token cap on thinking tokens.
 */
export async function sendWithReasoningRetry(
  send: (req: NormalizedRequest) => Promise<NormalizedResponse>,
  req: NormalizedRequest,
  retryMaxTokens: number,
  signal?: AbortSignal,
): Promise<{ response: NormalizedResponse; effectiveMaxTokens: number }> {
  const initialMax = req.maxTokens ?? 0;
  let response = await send(req);
  if (
    isReasoningLengthTruncation(response) &&
    initialMax < retryMaxTokens &&
    !signal?.aborted
  ) {
    response = await send({ ...req, maxTokens: retryMaxTokens });
    return { response, effectiveMaxTokens: retryMaxTokens };
  }
  return { response, effectiveMaxTokens: initialMax };
}

/**
 * Returns total billed input tokens (including Anthropic cache_read / cache_creation
 * tokens) when any input token counter is present, or `undefined` if usage was omitted.
 */
export function reportedEffectiveInputTokens(
  usage: UsageMetrics | undefined,
  protocol?: ProtocolId,
): number | undefined {
  if (!usage) return undefined;
  if (
    usage.inputTokens === undefined &&
    usage.cacheReadInputTokens === undefined &&
    usage.cacheCreationInputTokens === undefined
  ) {
    return undefined;
  }
  return effectiveInputTokens(usage, protocol);
}

export function computeAdaptiveTimeoutMs(req: NormalizedRequest): number {
  let charLen = req.system?.length ?? 0;
  for (const m of req.messages) {
    charLen +=
      typeof m.content === "string"
        ? m.content.length
        : JSON.stringify(m.content).length;
  }
  const approxTokens = Math.ceil(charLen / 3.5);
  return Math.max(45_000, 30_000 + Math.ceil(approxTokens / 1000) * 1200);
}

export function createDefaultRequester(
  baseUrl: string,
  apiKey: string,
  authScheme: AuthScheme | undefined,
  signal?: AbortSignal,
): (req: NormalizedRequest) => Promise<NormalizedResponse> {
  return (req: NormalizedRequest) =>
    executeRawProtocolRequest(
      baseUrl,
      apiKey,
      { ...req, authScheme: req.authScheme ?? authScheme },
      { signal, timeoutMs: computeAdaptiveTimeoutMs(req) },
    );
}

/**
 * Formats a concise, redacted-safe HTTP error summary from a failed NormalizedResponse,
 * preferring structured `error.message`, then raw body text, then diagnostic reason.
 */
export function summarizeProbeError(
  resp: NormalizedResponse,
  maxLen = 220,
): string {
  let bodyMsg = "";
  if (resp.errorBody && typeof resp.errorBody === "object") {
    const eb = resp.errorBody as Record<string, unknown>;
    const inner =
      eb.error && typeof eb.error === "object"
        ? (eb.error as Record<string, unknown>)
        : eb;
    if (typeof inner.message === "string" && inner.message.trim()) {
      bodyMsg = inner.message.trim();
    }
  }
  if (!bodyMsg && resp.rawBodyText?.trim()) {
    bodyMsg = resp.rawBodyText.trim().replace(/\s+/g, " ");
  }
  const detail = bodyMsg || resp.diagnostic?.why?.trim() || "";
  const clipped =
    detail.length > maxLen ? `${detail.slice(0, maxLen)}…` : detail;
  return clipped
    ? `HTTP ${resp.statusCode}: ${clipped}`
    : `HTTP ${resp.statusCode} error`;
}

/**
 * Shared quantization-determinism answer normalizer used by both official calibration
 * (`calibrate.ts`) and runtime L4b quantization checks (`layers/l4b-behavioral.ts`)
 * so both phases apply identical case/whitespace canonicalization.
 */
export function summarizeQuantizationAnswers(answers: readonly string[]): {
  readonly determinismRate: number;
  readonly modalAnswer: string;
  readonly distinctOutputs: number;
} {
  const counts = new Map<string, { count: number; raw: string }>();
  for (const a of answers) {
    const norm = a.trim().toLowerCase().replace(/\s+/g, " ");
    const prev = counts.get(norm);
    counts.set(norm, {
      count: (prev?.count ?? 0) + 1,
      raw: prev?.raw ?? a,
    });
  }
  let maxFreq = 0;
  let modalAnswer = answers[0] ?? "";
  for (const entry of counts.values()) {
    if (entry.count > maxFreq) {
      maxFreq = entry.count;
      modalAnswer = entry.raw;
    }
  }
  return {
    determinismRate: answers.length > 0 ? round4(maxFreq / answers.length) : 0,
    modalAnswer,
    distinctOutputs: counts.size,
  };
}

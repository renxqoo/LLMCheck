import type { ProtocolId, UsageMetrics } from "@llmcheck/spec";

function nonNeg(v: number | undefined): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
}

/**
 * Canonical usage accumulator matching `packages/drivers/src/raw-driver.ts`.
 * Sums token counters across distinct requests while falling back to
 * `inputTokens + outputTokens` when `add.totalTokens` is omitted.
 */
export function mergeUsage(acc: UsageMetrics, add: UsageMetrics): UsageMetrics {
  return {
    inputTokens: (acc.inputTokens ?? 0) + (add.inputTokens ?? 0),
    outputTokens: (acc.outputTokens ?? 0) + (add.outputTokens ?? 0),
    reasoningTokens: (acc.reasoningTokens ?? 0) + (add.reasoningTokens ?? 0),
    cacheCreationInputTokens:
      (acc.cacheCreationInputTokens ?? 0) + (add.cacheCreationInputTokens ?? 0),
    cacheReadInputTokens:
      (acc.cacheReadInputTokens ?? 0) + (add.cacheReadInputTokens ?? 0),
    totalTokens:
      (acc.totalTokens ?? 0) +
      (add.totalTokens ?? (add.inputTokens ?? 0) + (add.outputTokens ?? 0)),
  };
}

export function effectiveOutputTokens(usage: UsageMetrics): number {
  const out = nonNeg(usage.outputTokens);
  const reasoning = nonNeg(usage.reasoningTokens);
  const input = nonNeg(usage.inputTokens);
  const cacheCreate = nonNeg(usage.cacheCreationInputTokens);
  const cacheRead = nonNeg(usage.cacheReadInputTokens);
  const total = usage.totalTokens;

  // OpenAI completion_tokens / output_tokens already include reasoning_tokens;
  // Gemini candidatesTokenCount excludes thoughtsTokenCount (input + out + reasoning === total).
  if (reasoning > 0 && total !== undefined && Number.isFinite(total)) {
    const exclusiveDiff = Math.abs(
      input + cacheCreate + cacheRead + out + reasoning - total,
    );
    const exclusiveNoCacheDiff = Math.abs(input + out + reasoning - total);
    const inclusiveWithCacheDiff = Math.abs(
      input + cacheCreate + cacheRead + out - total,
    );
    const inclusiveDiff = Math.abs(input + out - total);
    const bestExclusive = Math.min(exclusiveDiff, exclusiveNoCacheDiff);
    const bestInclusive = Math.min(inclusiveDiff, inclusiveWithCacheDiff);
    if (bestExclusive < bestInclusive) {
      return out + reasoning;
    }
  }
  return Math.max(out, reasoning);
}

/**
 * Determines whether `usage.inputTokens` excludes cached input tokens:
 * - Anthropic `input_tokens` EXCLUDES `cache_creation_input_tokens` and `cache_read_input_tokens`.
 * - OpenAI & Gemini `input_tokens` / `promptTokenCount` INCLUDE `cached_tokens` / `cachedContentTokenCount`.
 */
export function isCacheExclusiveUsage(
  usage: UsageMetrics,
  protocol?: ProtocolId,
): boolean {
  if (protocol === "anthropic-messages") return true;
  const cacheCreate = nonNeg(usage.cacheCreationInputTokens);
  const cachedRead = nonNeg(usage.cacheReadInputTokens);
  const input = nonNeg(usage.inputTokens);
  // Without protocol context, cacheCreationInputTokens follows Anthropic-style exclusive accounting.
  if (protocol === undefined && cacheCreate > 0) return true;
  // If cacheRead strictly exceeds inputTokens (e.g. pi-agent on Responses API, even when
  // mergeUsage synthesized totalTokens = input + output), inputTokens cannot include cacheRead.
  if (cachedRead > input && input > 0) return true;
  if (
    cachedRead + cacheCreate > 0 &&
    usage.totalTokens !== undefined &&
    Number.isFinite(usage.totalTokens)
  ) {
    const out = effectiveOutputTokens(usage);
    const exclDiff = Math.abs(
      input + cacheCreate + cachedRead + out - usage.totalTokens,
    );
    const inclDiff = Math.abs(input + out - usage.totalTokens);
    if (exclDiff < inclDiff) return true;
  }
  return false;
}

export function effectiveInputTokens(
  usage: UsageMetrics,
  protocol?: ProtocolId,
): number {
  const input = nonNeg(usage.inputTokens);
  const cacheCreate = nonNeg(usage.cacheCreationInputTokens);
  const cacheRead = nonNeg(usage.cacheReadInputTokens);
  if (isCacheExclusiveUsage(usage, protocol)) {
    return input + cacheCreate + cacheRead;
  }
  return Math.max(input, cacheRead, cacheCreate);
}

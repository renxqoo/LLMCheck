import type { ProtocolId, UsageMetrics } from "@llmcheck/spec";

function nonNeg(v: number | undefined): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
}

function total(usage: UsageMetrics): number {
  return (
    usage.totalTokens ??
    (usage.inputTokens ?? 0) +
      (usage.outputTokens ?? 0) +
      (usage.toolInputTokens ?? 0)
  );
}

/** Both operands can be partial snapshots from distinct requests. */
export function mergeUsage(acc: UsageMetrics, add: UsageMetrics): UsageMetrics {
  const toolInputTokens =
    (acc.toolInputTokens ?? 0) + (add.toolInputTokens ?? 0);
  return {
    inputTokens: (acc.inputTokens ?? 0) + (add.inputTokens ?? 0),
    outputTokens: (acc.outputTokens ?? 0) + (add.outputTokens ?? 0),
    reasoningTokens: (acc.reasoningTokens ?? 0) + (add.reasoningTokens ?? 0),
    ...(toolInputTokens ? { toolInputTokens } : {}),
    cacheCreationInputTokens:
      (acc.cacheCreationInputTokens ?? 0) + (add.cacheCreationInputTokens ?? 0),
    cacheReadInputTokens:
      (acc.cacheReadInputTokens ?? 0) + (add.cacheReadInputTokens ?? 0),
    totalTokens: total(acc) + total(add),
  };
}

export function effectiveOutputTokens(
  usage: UsageMetrics,
  protocol?: ProtocolId,
): number {
  const out = nonNeg(usage.outputTokens);
  const reasoning = nonNeg(usage.reasoningTokens);
  // Only Gemini excludes thoughts from its candidate count. Untagged SDK
  // snapshots must provide a matching total before we add reasoning.
  if (
    protocol === "gemini-generate" ||
    (!protocol &&
      usage.totalTokens ===
        nonNeg(usage.inputTokens) +
          nonNeg(usage.toolInputTokens) +
          out +
          reasoning)
  ) {
    return out + reasoning;
  }
  return Math.max(out, reasoning);
}

export function isCacheExclusiveUsage(
  usage: UsageMetrics,
  protocol?: ProtocolId,
): boolean {
  if (protocol === "anthropic-messages") return true;
  if (protocol === "gemini-generate") return false;
  const write = nonNeg(usage.cacheCreationInputTokens);
  const read = nonNeg(usage.cacheReadInputTokens);
  const input = nonNeg(usage.inputTokens);
  // Pi reports uncached input even when it uses an OpenAI transport.
  if ((!protocol && write > 0) || (read > input && input > 0)) return true;
  return (
    read + write > 0 &&
    usage.totalTokens ===
      input + write + read + effectiveOutputTokens(usage, protocol)
  );
}

export function effectiveInputTokens(
  usage: UsageMetrics,
  protocol?: ProtocolId,
): number {
  const input = nonNeg(usage.inputTokens);
  const write = nonNeg(usage.cacheCreationInputTokens);
  const read = nonNeg(usage.cacheReadInputTokens);
  return (
    nonNeg(usage.toolInputTokens) +
    (isCacheExclusiveUsage(usage, protocol)
      ? input + write + read
      : Math.max(input, read, write))
  );
}

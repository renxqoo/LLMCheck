import type { UsageMetrics } from "@llmcheck/spec";

export function createStreamAccounting(
  format: "gemini" | "chat",
  violations: string[],
) {
  const usage: UsageMetrics = {};
  const finished = new Map<number, boolean>();
  let toolInput = 0;
  let chatUsageSeen = false;
  function issue(reason: string) {
    if (!violations.includes(reason)) violations.push(reason);
  }
  function candidates(values: unknown) {
    if (!Array.isArray(values)) return;
    if (chatUsageSeen && values.length)
      issue("Chat usage received before all choices finished");
    for (const [position, value] of values.entries()) {
      if (!value || typeof value !== "object") continue;
      const index = value.index ?? position;
      if (!Number.isSafeInteger(index) || index < 0) {
        issue("Invalid stream candidate index");
        continue;
      }
      if (finished.get(index)) {
        issue("Received data for a closed stream candidate");
        continue;
      }
      const finish =
        format === "chat" ? value.finish_reason : value.finishReason;
      finished.set(
        index,
        typeof finish === "string" &&
          finish.length > 0 &&
          finish !== "FINISH_REASON_UNSPECIFIED",
      );
    }
  }
  function record(next: UsageMetrics, toolTokens?: unknown) {
    if (format === "chat") {
      chatUsageSeen = true;
      if (!finished.size || [...finished.values()].includes(false))
        issue("Chat usage received before all choices finished");
    }
    for (const field of Object.keys(next) as (keyof UsageMetrics)[]) {
      const count = next[field];
      if (count === undefined) continue;
      if (!Number.isSafeInteger(count) || count < 0) {
        issue("Invalid stream token count");
        continue;
      }
      if (count < (usage[field] ?? 0))
        issue("Cumulative stream usage decreased");
      usage[field] = count;
    }
    if (toolTokens !== undefined) {
      if (
        typeof toolTokens !== "number" ||
        !Number.isSafeInteger(toolTokens) ||
        toolTokens < 0
      ) {
        issue("Invalid tool input token count");
      } else {
        if (toolTokens < toolInput) issue("Cumulative stream usage decreased");
        toolInput = toolTokens;
      }
    }
    if (next.totalTokens !== undefined) checkTotal();
  }
  function checkTotal() {
    const {
      inputTokens,
      outputTokens,
      totalTokens,
      reasoningTokens = 0,
    } = usage;
    if (totalTokens === undefined) return;
    const extra = format === "gemini" ? reasoningTokens + toolInput : 0;
    const sum = (inputTokens ?? 0) + (outputTokens ?? 0) + extra;
    if (
      sum > totalTokens ||
      (inputTokens !== undefined &&
        outputTokens !== undefined &&
        sum !== totalTokens)
    )
      issue("Stream usage total disagrees with token counts");
  }
  function finish() {
    checkTotal();
    if (
      usage.inputTokens !== undefined &&
      (usage.cacheReadInputTokens ?? 0) > usage.inputTokens
    )
      issue("Cached tokens exceed stream input");
    if (
      format === "chat" &&
      usage.outputTokens !== undefined &&
      (usage.reasoningTokens ?? 0) > usage.outputTokens
    )
      issue("Reasoning tokens exceed Chat output");
    return usage;
  }
  return { candidates, record, finish };
}

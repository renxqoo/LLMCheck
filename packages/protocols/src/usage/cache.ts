import type { CaseResult } from "@llmcheck/spec";
import { effectiveInputTokens } from "./accounting.ts";

export function hasFakeCache(c: Pick<CaseResult, "usageAudit">): boolean {
  return (
    c.usageAudit?.anomalies?.some((a) =>
      /(?:fake|fabricated).*cache/i.test(a),
    ) ?? false
  );
}

/** Preserve raw reads for inspection. Only credible reads contribute to savings. */
export function summarizeCache(cases: readonly CaseResult[], billedInput = 0) {
  let input = 0,
    read = 0,
    verified = 0,
    created = 0;
  let suspicious = false;
  let speedupSum = 0,
    observations = 0;
  for (const c of cases) {
    const usage = c.usage;
    const count = Math.max(0, usage?.cacheReadInputTokens ?? 0);
    if (usage) input += effectiveInputTokens(usage, c.protocol);
    read += count;
    created += Math.max(0, usage?.cacheCreationInputTokens ?? 0);
    if (hasFakeCache(c)) {
      suspicious = true;
      continue;
    }
    verified += count;
    const ratio = c.usageAudit?.cacheSpeedupRatio;
    if (
      count &&
      c.usageAudit?.cacheReadObserved !== false &&
      ratio &&
      ratio > 0
    ) {
      speedupSum += ratio;
      observations++;
    }
  }
  // A run can include paid retries absent from its final case results.
  input = Math.max(input, billedInput);
  const hitRatePct =
    input > 0
      ? Math.min(100, Math.round((1000 * verified) / input) / 10)
      : undefined;
  return {
    input,
    read,
    created,
    suspicious,
    hitRatePct,
    savingsPct:
      hitRatePct === undefined ? undefined : Math.round(hitRatePct * 9) / 10,
    speedupRatio: observations
      ? Math.round((100 * speedupSum) / observations) / 100
      : undefined,
  };
}

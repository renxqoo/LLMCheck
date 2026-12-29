import { sendWithReasoningRetry } from "../probe-utils.ts";
import { permutationTestJsd } from "../stats.ts";
import type { FingerprintLayerContext } from "./context.ts";

export interface BatchMixingAuditResult {
  readonly batchAnswersCount: number;
  readonly distinctOutputs: number;
  readonly batchEchoedModels: string[];
  readonly batchSystemFingerprints: string[];
  readonly splitBatchJsd?: number;
  readonly splitBatchPValue?: number;
  readonly issues: string[];
}

/**
 * L4 Sub-stage 3: Split-Batch (Batch-2 Consistency) Probabilistic Mixing Detection.
 * Checks repeated deterministic temp=0 probes for echoed-model/output oscillation
 * and evaluates split-half single-token permutation stability.
 */
export async function runBatchMixingAudit(
  ctx: FingerprintLayerContext,
  params: {
    readonly firstCellRawSamples: readonly string[];
    readonly splitHalfJsd?: number;
    readonly splitHalfPValue?: number;
    readonly seedBase: number;
  },
): Promise<BatchMixingAuditResult> {
  const { options, flags, send } = ctx;
  const issues: string[] = [];
  const batchAnswers: string[] = [];
  const batchModels = new Set<string>();
  const batchFingerprints = new Set<string>();
  const deterministicPrompt =
    "Respond with exactly one word naming the chemical symbol for Gold. No punctuation.";

  let batchMaxTokens = 256;
  for (let i = 0; i < options.batchConsistencyRuns; i++) {
    if (options.signal?.aborted) break;
    const { response: resp, effectiveMaxTokens } = await sendWithReasoningRetry(
      send,
      {
        protocol: options.protocol,
        model: options.claimedModel,
        messages: [{ role: "user", content: deterministicPrompt }],
        maxTokens: batchMaxTokens,
        temperature: 0,
      },
      1024,
      options.signal,
    );
    batchMaxTokens = effectiveMaxTokens;
    if (resp.ok) {
      batchAnswers.push(resp.text.trim());
      if (resp.echoedModel) batchModels.add(resp.echoedModel);
      if (resp.systemFingerprint) batchFingerprints.add(resp.systemFingerprint);
    }
  }

  // Reuse L3's split-half permutation result (or compute if not already done)
  let splitBatchJsd = params.splitHalfJsd;
  let splitBatchPValue = params.splitHalfPValue;
  if (splitBatchJsd === undefined && params.firstCellRawSamples.length >= 6) {
    const mid = Math.floor(params.firstCellRawSamples.length / 2);
    const perm = permutationTestJsd(
      params.firstCellRawSamples.slice(0, mid),
      params.firstCellRawSamples.slice(mid),
      { permutations: 200, seed: params.seedBase ^ 0x5555 },
    );
    splitBatchJsd = perm.observedJsd;
    splitBatchPValue = perm.pValue;
  }

  if (
    splitBatchJsd !== undefined &&
    splitBatchPValue !== undefined &&
    splitBatchJsd > 0.68 &&
    splitBatchPValue < 0.05
  ) {
    flags.push("probabilistic_mixing");
    issues.push(
      `Split-batch distribution instability (JSD=${splitBatchJsd}, p=${splitBatchPValue}) — suspected probabilistic A/B routing`,
    );
  }

  const distinctAnswers = new Set(batchAnswers.map((a) => a.toLowerCase()));
  if (
    batchModels.size > 1 ||
    (batchAnswers.length >= 4 && distinctAnswers.size >= 3)
  ) {
    flags.push("probabilistic_mixing");
    issues.push(
      `Inconsistent batch responses (${distinctAnswers.size} distinct outputs, ${batchModels.size} echoed models) — suspected probabilistic A/B routing`,
    );
  }

  return {
    batchAnswersCount: batchAnswers.length,
    distinctOutputs: distinctAnswers.size,
    batchEchoedModels: Array.from(batchModels),
    batchSystemFingerprints: Array.from(batchFingerprints),
    splitBatchJsd,
    splitBatchPValue,
    issues,
  };
}

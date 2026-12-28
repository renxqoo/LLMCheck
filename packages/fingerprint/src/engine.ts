import type {
  FingerprintLayerEvidence,
  FingerprintReport,
  FingerprintStatisticalSummary,
} from "@llmcheck/spec";
import type {
  NormalizedRequest,
  NormalizedResponse,
} from "@llmcheck/protocols";
import { calibrateModelProfile } from "./calibrate.ts";
import { fuseFingerprintVerdict, rankCandidatesMultiEngine } from "./fusion.ts";
import type {
  FingerprintLayerContext,
  FingerprintRunOptions,
} from "./layers/context.ts";
import { runLogprobLayer } from "./layers/l0-logprobs.ts";
import { runCryptoSignatureLayer } from "./layers/l1-crypto.ts";
import { runTokenizerMetadataLayer } from "./layers/l2-tokenizer.ts";
import { runSingleTokenLayer } from "./layers/l3-distribution.ts";
import { runSequenceFingerprintLayer } from "./layers/l3s-sequence.ts";
import { runAntiFraudLayer } from "./layers/l4-anti-fraud.ts";
import { runBehavioralQuantizationLayer } from "./layers/l4b-behavioral.ts";
import { runDynamicCapabilityLayer } from "./layers/l5-capability.ts";
import { matchesClaimedModelName } from "./model-identity.ts";
import { createDefaultRequester } from "./probe-utils.ts";
import { selectCellsForDepth } from "./probes.ts";
import { runStandaloneSequenceDetector } from "./standalone-detector.ts";

export {
  calibrateModelProfile,
  fuseFingerprintVerdict,
  matchesClaimedModelName,
  runStandaloneSequenceDetector,
};
export type { FingerprintRunOptions };

/**
 * Six-engine forensic model authenticity & anti-downgrade pipeline:
 * - L0: Exact Top-K Logprob Distribution & Entropy Fingerprinting
 * - L1: Cryptographic Thinking Signature Control & 1-Byte Tamper Counter-Proof
 * - L2: Multi-Dimensional Orthogonal Tokenizer Delta Vector & Metadata Fingerprint
 * - L3s: High-Entropy Integer Sequence Fingerprinting (Detector v3)
 * - L3: 40-Cell Multilingual Single-Token Distribution + Smoothed JSD + Bootstrap CI + SPRT
 * - L4b: Behavioral/Stylistic/Token-Trap Vector + Temp=0 Quantization Determinism Probe
 * - L4: High-Entropy Long-Context (Needle/Multi-Hop/Temporal Override/3-Curve Linearity) + Short-vs-Long + Split-Batch Mixing
 * - L5: Dynamic Anti-Memorization Micro-Capability Probes
 */
export async function runFingerprintForensics(
  options: FingerprintRunOptions,
): Promise<FingerprintReport> {
  const rawSend =
    options.requester ??
    createDefaultRequester(
      options.baseUrl,
      options.apiKey,
      options.authScheme,
      options.signal,
    );

  const send = async (req: NormalizedRequest): Promise<NormalizedResponse> => {
    const resp = await rawSend(req);
    if (resp.usage && (resp.usage.inputTokens || resp.usage.outputTokens)) {
      options.onUsage?.(resp.usage);
    }
    return resp;
  };

  const snapWires = (): string[] => options.getWireIds?.() ?? [];
  const claimedProfile = options.registry.find(options.claimedModel);
  const flags: string[] = [];

  const ctx: FingerprintLayerContext = {
    options,
    claimedProfile,
    flags,
    send,
    snapWires,
  };

  const l0 = await runLogprobLayer(ctx);
  const l1Evidence = await runCryptoSignatureLayer(ctx);
  const l2 = await runTokenizerMetadataLayer(ctx);
  const l3s = await runSequenceFingerprintLayer(ctx);
  const l3 = await runSingleTokenLayer(ctx);
  const l4b = await runBehavioralQuantizationLayer(ctx);
  const l4 = await runAntiFraudLayer(ctx, {
    cells: selectCellsForDepth(options.depth),
    observedCells: l3.observedCells,
    rawSamplesByCell: l3.rawSamplesByCell,
    splitHalfJsd: l3.splitHalfJsd,
    splitHalfPValue: l3.splitHalfPValue,
  });
  const l5 = await runDynamicCapabilityLayer(ctx);

  // Include optional layers (L0, L3s, L4b) only when active
  const layers: FingerprintLayerEvidence[] = [
    ...(l0.evidence.status !== "skipped" ? [l0.evidence] : []),
    l1Evidence,
    l2.evidence,
    ...(l3s.evidence.status !== "skipped" ? [l3s.evidence] : []),
    l3.evidence,
    ...(l4b.evidence.status !== "skipped" ? [l4b.evidence] : []),
    l4.evidence,
    l5.evidence,
  ];

  const singleTokenJsdByModel = new Map<string, number>(
    l3.singleTokenCandidates.map((c) => [c.modelId, c.jsdDistance]),
  );

  const topCandidates = rankCandidatesMultiEngine({
    profiles: options.registry.list(),
    logprobScores: l0.modelScores,
    sequenceScores: l3s.modelScores,
    singleTokenScores: l3.modelScores,
    tokenizerScores: l2.modelScores,
    behavioralScores: l4b.modelScores,
    singleTokenJsdByModel,
    topK: 3,
  });

  const statisticalSummary: FingerprintStatisticalSummary = {
    meanRawJsd: l3.meanRawJsd,
    meanSmoothedJsd: l3.meanSmoothedJsd,
    bootstrapCi95: l3.bootstrapCi95,
    permutationPValue: l3.splitHalfPValue,
    sprtDecision: l3.sprtDecision,
    logprobKl: l0.meanKl,
    logprobJsd: l0.meanJsd,
    tokenizerCosine: l2.tokenizerCosine,
    behavioralSimilarity: l4b.behavioralSimilarity,
    shortVsLongJsd: l4.shortVsLongJsd,
    splitBatchJsd: l4.splitBatchJsd,
    quantizationConsistency: l4b.quantizationConsistency,
    sequenceTopMargin: l3s.analysis?.topMargin ?? undefined,
    sequenceDecision: l3s.analysis?.decision,
    sequenceModelLike: l3s.analysis?.sequenceShape?.modelLike,
    sequenceBankSource: l3s.analysis?.coverage.bankSource,
  };

  return fuseFingerprintVerdict(
    options.claimedModel,
    options.protocol,
    layers,
    topCandidates,
    flags,
    {
      statisticalSummary,
      quantizationConsistency: l4b.quantizationConsistency,
      capabilityPassRate: l5.passRate,
    },
  );
}

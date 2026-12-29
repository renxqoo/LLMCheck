import type { FingerprintLayerEvidence } from "@llmcheck/spec";
import {
  EXTENDED_TOKENIZER_PROBES,
  TOKENIZER_ANCHOR_PROBE,
  TOKENIZER_BOUNDARY_PROBES,
  computeExactTokenizerDeltaVector,
  countTokensForModel,
  resolveTokenizerMethod,
} from "@llmcheck/protocols";
import { matchesClaimedModelName } from "../model-identity.ts";
import { reportedEffectiveInputTokens } from "../probe-utils.ts";
import { formatTokenizerProbePrompt } from "../probes.ts";
import { cosineSimilarityVec, relativeL1Distance, round4 } from "../stats.ts";
import type { FingerprintLayerContext } from "./context.ts";

export { matchesClaimedModelName };

export interface TokenizerLayerResult {
  readonly evidence: FingerprintLayerEvidence;
  readonly modelScores: Map<string, number>;
  readonly tokenizerCosine?: number;
  readonly observedDeltaVector?: number[];
}

/**
 * Layer 2: Multi-Dimensional Orthogonal Tokenizer Boundary Vector + Metadata Fingerprint.
 * Subtracts a minimal anchor prompt count to eliminate chat-template framing constants,
 * and cross-validates against both calibrated profiles and exact local BPE tokenizers.
 */
export async function runTokenizerMetadataLayer(
  ctx: FingerprintLayerContext,
): Promise<TokenizerLayerResult> {
  const { options, claimedProfile, flags, send, snapWires } = ctx;
  const wBefore = snapWires().length;
  const modelScores = new Map<string, number>();

  const probes =
    options.depth === "quick"
      ? TOKENIZER_BOUNDARY_PROBES
      : options.depth === "standard"
        ? EXTENDED_TOKENIZER_PROBES.slice(0, 6)
        : EXTENDED_TOKENIZER_PROBES;

  // Measure minimal anchor prompt for delta subtraction on standard/forensic runs
  let anchorInputTokens: number | undefined;
  if (options.depth !== "quick" && !options.signal?.aborted) {
    const anchorResp = await send({
      protocol: options.protocol,
      model: options.claimedModel,
      messages: [
        {
          role: "user",
          content: formatTokenizerProbePrompt(TOKENIZER_ANCHOR_PROBE),
        },
      ],
      maxTokens: 16,
      maxTokensField: "auto",
      temperature: 0,
    });
    const anchorTokens = anchorResp.ok
      ? reportedEffectiveInputTokens(anchorResp.usage, options.protocol)
      : undefined;
    if (anchorTokens !== undefined) {
      anchorInputTokens = anchorTokens;
    }
  }

  // Track exact probeIndex alignment so transient failures on any single probe
  // never shift subsequent indices during vector comparisons.
  const observedEntries: Array<{
    index: number;
    observed: number;
    local: number;
  }> = [];
  let echoedModel: string | undefined;
  let responseId: string | undefined;
  let systemFingerprint: string | undefined;
  let okProbes = 0;

  for (let idx = 0; idx < probes.length; idx++) {
    if (options.signal?.aborted) break;
    const probeText = probes[idx]!;
    const wrapped = formatTokenizerProbePrompt(probeText);
    const resp = await send({
      protocol: options.protocol,
      model: options.claimedModel,
      messages: [{ role: "user", content: wrapped }],
      maxTokens: 16,
      maxTokensField: "auto",
      temperature: 0,
    });
    if (resp.ok) {
      okProbes += 1;
      if (!echoedModel && resp.echoedModel) echoedModel = resp.echoedModel;
      if (!responseId && resp.responseId) responseId = resp.responseId;
      if (!systemFingerprint && resp.systemFingerprint) {
        systemFingerprint = resp.systemFingerprint;
      }
      const observedTokens = reportedEffectiveInputTokens(
        resp.usage,
        options.protocol,
      );
      if (observedTokens !== undefined) {
        observedEntries.push({
          index: idx,
          observed: observedTokens,
          local: countTokensForModel(wrapped, options.claimedModel).tokens,
        });
      }
    }
  }

  const observedInputCounts = observedEntries.map((e) => e.observed);
  const localEstimates = observedEntries.map((e) => e.local);

  const wireIds = snapWires().slice(wBefore);
  if (okProbes === 0) {
    const abortedEarly = Boolean(options.signal?.aborted);
    return {
      evidence: {
        layer: "L2_tokenizer_metadata",
        status: "skipped",
        weight: 0.15,
        confidence: 0,
        summary: abortedEarly
          ? "Tokenizer metadata probes interrupted (run aborted or budget limit reached)"
          : "Tokenizer metadata probes skipped (all requests failed)",
        details: abortedEarly ? { aborted: true } : {},
        wireIds,
      },
      modelScores,
    };
  }

  const observedDeltaEntries =
    anchorInputTokens !== undefined && observedEntries.length > 0
      ? observedEntries.map((e) => ({
          index: e.index,
          delta: e.observed - anchorInputTokens!,
        }))
      : undefined;
  const observedDeltaVector = observedDeltaEntries?.map((e) => e.delta);

  // Score all registry profiles against index-aligned tokenizer delta vector
  const deltaHasVariance =
    observedDeltaVector !== undefined &&
    observedDeltaVector.length >= 3 &&
    new Set(observedDeltaVector).size > 1 &&
    observedDeltaVector.some((d) => d > 0);

  if (deltaHasVariance && observedDeltaEntries) {
    for (const profile of options.registry.list()) {
      const refDelta = profile.tokenizerDeltaVector;
      if (!refDelta) continue;
      const alignedObs: number[] = [];
      const alignedRef: number[] = [];
      for (const e of observedDeltaEntries) {
        if (e.index < refDelta.length) {
          alignedObs.push(e.delta);
          alignedRef.push(refDelta[e.index]!);
        }
      }
      if (alignedObs.length < 3) continue;
      const cos = Math.max(0, cosineSimilarityVec(alignedObs, alignedRef));
      const relL1 = relativeL1Distance(alignedObs, alignedRef);
      const sim = Math.max(
        0,
        Math.min(1, round4(0.5 * cos + 0.5 * Math.max(0, 1 - relL1))),
      );
      modelScores.set(profile.modelId, sim);
    }
  }

  const metaIssues: string[] = [];
  if (
    echoedModel &&
    !matchesClaimedModelName(echoedModel, options.claimedModel)
  ) {
    metaIssues.push(
      `Echoed model "${echoedModel}" mismatches claimed "${options.claimedModel}"`,
    );
    flags.push("echoed_model_mismatch");
  }

  if (claimedProfile?.expectedIdPrefix && responseId) {
    const protocolNativePrefix =
      options.protocol === "anthropic-messages"
        ? "msg_"
        : options.protocol === "openai-responses"
          ? "resp_"
          : options.protocol === "openai-chat"
            ? "chatcmpl-"
            : undefined;
    const expectedForProtocol =
      protocolNativePrefix &&
      claimedProfile.expectedIdPrefix === protocolNativePrefix
        ? claimedProfile.expectedIdPrefix
        : undefined;
    if (expectedForProtocol && !responseId.startsWith(expectedForProtocol)) {
      metaIssues.push(
        `Response ID "${responseId}" lacks expected native prefix "${expectedForProtocol}"`,
      );
    }
  }

  // Compare index-aligned vector against calibrated baseline (v2 delta vector or v1 raw vector)
  let tokenizerVectorRelDiff: number | undefined;
  let tokenizerCosine: number | undefined;

  if (
    deltaHasVariance &&
    observedDeltaEntries &&
    claimedProfile?.tokenizerDeltaVector
  ) {
    const alignedObs: number[] = [];
    const alignedRef: number[] = [];
    for (const e of observedDeltaEntries) {
      if (e.index < claimedProfile.tokenizerDeltaVector.length) {
        alignedObs.push(e.delta);
        alignedRef.push(claimedProfile.tokenizerDeltaVector[e.index]!);
      }
    }
    if (alignedObs.length >= 3) {
      tokenizerCosine = cosineSimilarityVec(alignedObs, alignedRef);
      tokenizerVectorRelDiff = relativeL1Distance(alignedObs, alignedRef);
      if (
        claimedProfile.source === "calibrated-official" &&
        (tokenizerVectorRelDiff > 0.22 || tokenizerCosine < 0.94)
      ) {
        metaIssues.push(
          `Observed tokenizer delta vector [${alignedObs.join(",")}] diverges from calibrated [${alignedRef.join(",")}] (relL1=${tokenizerVectorRelDiff}, cos=${tokenizerCosine})`,
        );
        flags.push("tokenizer_vector_mismatch");
      }
    }
  } else if (claimedProfile?.tokenizerVector) {
    const alignedObs: number[] = [];
    const alignedRef: number[] = [];
    for (const e of observedEntries) {
      if (e.index < claimedProfile.tokenizerVector.length) {
        alignedObs.push(e.observed);
        alignedRef.push(claimedProfile.tokenizerVector[e.index]!);
      }
    }
    if (alignedObs.length === claimedProfile.tokenizerVector.length) {
      tokenizerVectorRelDiff = relativeL1Distance(alignedObs, alignedRef);
      tokenizerCosine = cosineSimilarityVec(alignedObs, alignedRef);
      if (
        claimedProfile.source === "calibrated-official" &&
        tokenizerVectorRelDiff > 0.25
      ) {
        metaIssues.push(
          `Observed tokenizer vector [${alignedObs.join(",")}] diverges from calibrated [${alignedRef.join(",")}] (relDiff=${tokenizerVectorRelDiff})`,
        );
        flags.push("tokenizer_vector_mismatch");
      }
    }
  }

  // Cross-check exact local BPE delta vector (index-aligned) for OpenAI o200k/cl100k models
  const localMethod = resolveTokenizerMethod(options.claimedModel);
  let exactBpeRelDiff: number | undefined;
  if (
    deltaHasVariance &&
    observedDeltaEntries &&
    (localMethod === "o200k_base" || localMethod === "cl100k_base")
  ) {
    const fullExact = computeExactTokenizerDeltaVector(
      localMethod,
      formatTokenizerProbePrompt,
      probes,
    );
    const alignedObs = observedDeltaEntries.map((e) => e.delta);
    const alignedExact = observedDeltaEntries.map((e) => fullExact[e.index]!);
    exactBpeRelDiff = relativeL1Distance(alignedObs, alignedExact);
    if (exactBpeRelDiff > 0.28) {
      metaIssues.push(
        `Observed tokenizer deltas [${alignedObs.join(",")}] diverge from exact ${localMethod} [${alignedExact.join(",")}] (relL1=${exactBpeRelDiff})`,
      );
      flags.push("tokenizer_family_incompatible");
    }
  }

  let inflationRatio: number | undefined;
  if (observedInputCounts.length > 0 && localEstimates.length > 0) {
    const obsSum = observedInputCounts.reduce((a, b) => a + b, 0);
    // Include realistic chat-template framing allowance (~16 tokens per short probe)
    const framingAllowance = observedInputCounts.length * 16;
    const estSum = localEstimates.reduce((a, b) => a + b, 0) + framingAllowance;
    inflationRatio =
      Math.round(((obsSum - estSum) / Math.max(1, estSum)) * 100) / 100;
    if (inflationRatio > 0.65) {
      metaIssues.push(
        `Reported input_tokens (${obsSum}) far exceed local baseline + framing (${estSum})`,
      );
      flags.push("token_count_anomaly");
    }
  }

  const hardMetaFail =
    flags.includes("echoed_model_mismatch") ||
    flags.includes("tokenizer_family_incompatible");

  return {
    evidence: {
      layer: "L2_tokenizer_metadata",
      status: metaIssues.length === 0 ? "pass" : hardMetaFail ? "fail" : "warn",
      weight: 0.15,
      confidence:
        observedDeltaVector && deltaHasVariance
          ? 0.82
          : observedInputCounts.length > 0
            ? 0.72
            : 0.4,
      summary:
        metaIssues.length === 0
          ? `Metadata & tokenizer boundary checks consistent (echoed=${echoedModel ?? "n/a"}, vector=[${observedInputCounts.join(",")}]${observedDeltaVector ? `, deltas=[${observedDeltaVector.join(",")}]` : ""})`
          : metaIssues.join("; "),
      details: {
        echoedModel,
        responseId,
        systemFingerprint,
        anchorInputTokens,
        observedInputCounts,
        observedDeltaVector,
        expectedTokenizerVector: claimedProfile?.tokenizerVector,
        expectedTokenizerDeltaVector: claimedProfile?.tokenizerDeltaVector,
        tokenizerVectorRelDiff,
        tokenizerCosine,
        exactBpeRelDiff,
        localTokenizerMethod: localMethod,
        localEstimates,
        inflationRatio,
      },
      wireIds,
    },
    modelScores,
    tokenizerCosine,
    observedDeltaVector,
  };
}

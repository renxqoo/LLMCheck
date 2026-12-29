import type {
  AbilityQuickCheckSummary,
  FingerprintLayerEvidence,
  SequenceDetectorAnalysis,
} from "@llmcheck/spec";
import { runAdaptiveSequenceProbes } from "../sequence/runner.ts";
import type { FingerprintLayerContext } from "./context.ts";

export interface SequenceLayerResult {
  readonly evidence: FingerprintLayerEvidence;
  readonly modelScores: Map<string, number>;
  readonly analysis?: SequenceDetectorAnalysis;
  readonly abilityQuickCheck?: AbilityQuickCheckSummary;
}

/**
 * Layer 3s (Detector v3): High-Entropy Integer Sequence Fingerprinting
 * (ModelDial / lm-detector + ModelTrace dual-bank paradigm).
 * - Sends 2 independent 1..355 integer-sequence challenges by default
 * - Auto-triggers a 3rd follow-up probe when margin < 0.5, dual-bank disagrees,
 *   or parsed numbers are borderline, enabling Top-4 cross-answer shortlist reranking
 * - Runs anti-spoof sequence-shape gate to reject PRNG/script/tool spoofing (`not_model`)
 * - Optionally executes parallel 2-task companion quick ability check
 */
export async function runSequenceFingerprintLayer(
  ctx: FingerprintLayerContext,
): Promise<SequenceLayerResult> {
  const { options, flags, send, snapWires } = ctx;
  const wBefore = snapWires().length;
  const modelScores = new Map<string, number>();

  const enabled =
    options.enableSequenceFingerprint ??
    (options.depth === "standard" || options.depth === "forensic");

  if (!enabled || options.signal?.aborted) {
    return {
      evidence: {
        layer: "L3s_sequence_fingerprint",
        status: "skipped",
        weight: 0,
        confidence: 0,
        summary:
          enabled && options.signal?.aborted
            ? "Sequence fingerprinting interrupted before probing (run aborted or budget limit reached)"
            : "Sequence fingerprinting disabled or skipped in quick depth",
        details: options.signal?.aborted ? { aborted: true } : {},
        wireIds: [],
      },
      modelScores,
    };
  }

  const run = await runAdaptiveSequenceProbes({
    protocol: options.protocol,
    claimedModel: options.claimedModel,
    sequenceProtocol: options.sequenceProtocol,
    // Standard & forensic multi-layer audits already run 60+ probes; always capture the
    // 3rd 128-int sequence reply so Top-4 cross-answer rerank & calibrated probabilities engage.
    forceThirdProbe:
      options.depth === "standard" || options.depth === "forensic",
    preferMultilingualWhenV2: options.depth === "forensic",
    includeAbilityQuickCheck: options.includeAbilityQuickCheck,
    seed: options.seed,
    dataDir: options.dataDir,
    sequenceBank: options.sequenceBank,
    longMaxTokens: 3000,
    recordEmptyTextErrors: true,
    signal: options.signal,
    send,
  });

  const { outputs, probeErrors, abilityQuickCheck } = run;
  if (outputs.length === 0) {
    return {
      evidence: {
        layer: "L3s_sequence_fingerprint",
        status: "skipped",
        weight: 0,
        confidence: 0,
        summary:
          probeErrors.length > 0
            ? `Sequence probes failed: ${probeErrors[0]}`
            : "Sequence fingerprint probes returned no 2xx responses",
        details: { abilityQuickCheck, probeErrors },
        wireIds: snapWires().slice(wBefore),
      },
      modelScores,
      abilityQuickCheck,
    };
  }

  const analysis: SequenceDetectorAnalysis = abilityQuickCheck
    ? { ...run.analysis, abilityQuickCheck }
    : run.analysis;

  for (const cand of analysis.primaryCandidates) {
    modelScores.set(cand.modelId, cand.similarity);
  }

  const wireIds = snapWires().slice(wBefore);
  // Check effective per-model bankSource (so starter models inside a mixed custom bank never get real-bank authority)
  const effectiveBankSource = analysis.coverage.bankSource;
  const isRealBank = effectiveBankSource !== "builtin-starter";

  if (analysis.decision === "unscorable") {
    return {
      evidence: {
        layer: "L3s_sequence_fingerprint",
        status: "skipped",
        weight: 0,
        confidence: 0.15,
        summary: analysis.evidence[0] ?? "Insufficient integer sequence length",
        details: { analysis },
        wireIds,
      },
      modelScores,
      analysis,
      abilityQuickCheck,
    };
  }

  if (analysis.decision === "not_model") {
    flags.push("sequence_shape_not_model");
    return {
      evidence: {
        layer: "L3s_sequence_fingerprint",
        status: "fail",
        weight: 0.35,
        confidence: 0.9,
        summary:
          analysis.evidence[0] ??
          "Sequence-shape anti-spoof gate rejected output as non-LLM/script-generated",
        details: { analysis },
        wireIds,
      },
      modelScores,
      analysis,
      abilityQuickCheck,
    };
  }

  if (analysis.decision === "out_of_bank") {
    return {
      evidence: {
        layer: "L3s_sequence_fingerprint",
        status: "skipped",
        weight: 0,
        confidence: 0.3,
        summary: `Model "${options.claimedModel}" not enrolled in ${analysis.coverage.bankSource} sequence bank (${analysis.coverage.bankModelCount} models; closest: ${analysis.primaryCandidates[0]?.modelId ?? "n/a"})`,
        details: { analysis },
        wireIds,
      },
      modelScores,
      analysis,
      abilityQuickCheck,
    };
  }

  let status: FingerprintLayerEvidence["status"] = "pass";
  if (analysis.verdict === "confirmed_tampered_or_substituted") {
    status = "fail";
    flags.push("sequence_substitution_detected");
  } else if (analysis.verdict === "suspicious") {
    status = "warn";
    if (!isRealBank) {
      // Built-in starter bank warns rather than triggering a hard tamper veto alone
      flags.push("sequence_rank_mismatch_starter");
    } else {
      flags.push("sequence_rank_suspicious");
    }
  } else if (abilityQuickCheck && abilityQuickCheck.overallScore < 0.5) {
    status = "warn";
    flags.push("companion_ability_degraded");
  }

  const top1 = analysis.primaryCandidates[0];
  const summary =
    `Sequence fingerprint (${run.protocol}, ${analysis.usedOutputs}/${outputs.length} replies, bank=${effectiveBankSource}): ` +
    `top1=${top1?.modelId ?? "n/a"} (score=${top1?.score ?? "n/a"}, margin=${analysis.topMargin ?? "n/a"}, verdict=${analysis.verdict})` +
    (abilityQuickCheck
      ? `; quickAbility=${abilityQuickCheck.passedCount}/${abilityQuickCheck.totalCount}`
      : "");

  return {
    evidence: {
      layer: "L3s_sequence_fingerprint",
      status,
      weight: isRealBank ? 0.32 : 0.16,
      confidence: analysis.confidence,
      summary,
      details: {
        analysis,
        bankSource: effectiveBankSource,
        isRealBank,
        bankModelCount: analysis.coverage.bankModelCount,
        usedOutputs: analysis.usedOutputs,
        topMargin: analysis.topMargin,
        sequenceShape: analysis.sequenceShape,
        primaryTop3: analysis.primaryCandidates.slice(0, 3),
        supplementalTop3: analysis.supplementalCandidates.slice(0, 3),
        abilityQuickCheck,
      },
      wireIds,
    },
    modelScores,
    analysis,
    abilityQuickCheck,
  };
}

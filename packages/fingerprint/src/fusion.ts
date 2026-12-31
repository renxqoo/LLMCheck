import type {
  FingerprintLayerEvidence,
  FingerprintReport,
  FingerprintStatisticalSummary,
  FingerprintVerdictLevel,
  ModelFingerprintProfile,
  ModelMatchCandidate,
  ProtocolId,
  SequenceCandidate,
  SequenceDetectorAnalysis,
} from "@llmcheck/spec";
import { jsdToSimilarity } from "./jsd.ts";
import { normalizeModelSlug } from "./model-identity.ts";
import { round4 } from "./stats.ts";

/**
 * Multi-engine candidate ranker combining L0 (logprobs), L3s (Detector v3 sequence bank),
 * L3 (single-token JSD), L2 (tokenizer delta vector), and L4b (behavioral/stylistic features)
 * into a calibrated Top-K candidate list with posterior probabilities.
 *
 * When a real synced/enrolled sequence bank (e.g. 90-model `shared-detector-v2`) produced
 * candidates and exact L0 logprobs are unavailable, ranks directly from the real sequence bank
 * so enrolled models outside the legacy 9-profile registry are never silently dropped.
 */
export function rankCandidatesMultiEngine(params: {
  readonly profiles: readonly ModelFingerprintProfile[];
  readonly logprobScores: ReadonlyMap<string, number>;
  readonly singleTokenScores: ReadonlyMap<string, number>;
  readonly sequenceScores?: ReadonlyMap<string, number>;
  readonly sequenceCandidates?: readonly SequenceCandidate[];
  readonly sequenceDecision?: SequenceDetectorAnalysis["decision"];
  readonly sequenceBankIsReal?: boolean;
  readonly tokenizerScores: ReadonlyMap<string, number>;
  readonly behavioralScores: ReadonlyMap<string, number>;
  readonly singleTokenJsdByModel?: ReadonlyMap<string, number>;
  readonly topK?: number;
}): ModelMatchCandidate[] {
  const limit = params.topK ?? 5;
  const seqCandidates = params.sequenceCandidates ?? [];

  // Map legacy registry profiles by exact lowercase ID and normalized slug (without loose aliases)
  // so auxiliary engine scores can enrich matching models without cross-version contamination.
  const profileByExact = new Map<string, ModelFingerprintProfile>();
  const profileBySlug = new Map<string, ModelFingerprintProfile>();
  for (const p of params.profiles) {
    profileByExact.set(p.modelId.toLowerCase(), p);
    const slug = normalizeModelSlug(p.modelId);
    if (!profileBySlug.has(slug)) profileBySlug.set(slug, p);
  }
  const findMatchingProfile = (
    modelId: string,
  ): ModelFingerprintProfile | undefined =>
    profileByExact.get(modelId.toLowerCase()) ??
    profileBySlug.get(normalizeModelSlug(modelId));

  // Authoritative real-bank sequence ranking when exact L0 logprobs are absent
  // (Anthropic Messages, Gemini, and relays without top-K logprobs), unless the
  // sequence bank reported `out_of_bank` and a user-calibrated official profile
  // has direct L3/L2/L4b evidence that must remain visible in multi-engine fusion.
  const hasCalibratedAuxiliaryMatch =
    params.sequenceDecision === "out_of_bank" &&
    params.profiles.some(
      (p) =>
        p.source === "calibrated-official" &&
        (params.singleTokenScores.has(p.modelId) ||
          params.tokenizerScores.has(p.modelId) ||
          params.behavioralScores.has(p.modelId)),
    );

  if (
    params.sequenceBankIsReal &&
    seqCandidates.length > 0 &&
    params.logprobScores.size === 0 &&
    !hasCalibratedAuxiliaryMatch
  ) {
    const maxScore = Math.max(...seqCandidates.map((c) => c.score));
    const fallbackExps = seqCandidates.map((c) =>
      Math.exp(Math.max(-20, (c.score - maxScore) * 1.15)),
    );
    const fallbackExpSum = fallbackExps.reduce((a, b) => a + b, 0) || 1;

    return seqCandidates.slice(0, limit).map((cand, idx) => {
      const sim = round4(Math.max(0, Math.min(1, cand.similarity)));
      const jsdDistance = round4(Math.pow(1 - sim, 2));
      const matchedProfile = findMatchingProfile(cand.modelId);
      const engineScores: NonNullable<ModelMatchCandidate["engineScores"]> = {
        sequence: sim,
      };
      if (matchedProfile) {
        const st = params.singleTokenScores.get(matchedProfile.modelId);
        const tk = params.tokenizerScores.get(matchedProfile.modelId);
        const bh = params.behavioralScores.get(matchedProfile.modelId);
        if (st !== undefined) engineScores.singleToken = st;
        if (tk !== undefined) engineScores.tokenizer = tk;
        if (bh !== undefined) engineScores.behavioral = bh;
      }
      const posteriorProbability =
        cand.probability !== null && cand.probability !== undefined
          ? round4(Math.max(0, Math.min(1, cand.probability)))
          : round4(fallbackExps[idx]! / fallbackExpSum);

      return {
        modelId: cand.modelId,
        family: cand.family,
        jsdDistance,
        similarity: sim,
        posteriorProbability,
        engineScores,
      };
    });
  }

  const weights = {
    logprob: 0.35,
    sequence: 0.3,
    singleToken: 0.18,
    tokenizer: 0.1,
    behavioral: 0.07,
  };

  // Normalized lookup for sequence scores so `claude-opus-4-6` matches `claude-opus-4.6`
  const seqScoreByExact = new Map<string, number>();
  const seqScoreBySlug = new Map<string, number>();
  if (params.sequenceScores) {
    for (const [id, score] of params.sequenceScores.entries()) {
      seqScoreByExact.set(id.toLowerCase(), score);
      const slug = normalizeModelSlug(id);
      if (!seqScoreBySlug.has(slug)) seqScoreBySlug.set(slug, score);
    }
  }
  for (const cand of seqCandidates) {
    seqScoreByExact.set(cand.modelId.toLowerCase(), cand.similarity);
    const slug = normalizeModelSlug(cand.modelId);
    if (!seqScoreBySlug.has(slug)) seqScoreBySlug.set(slug, cand.similarity);
  }

  const rows: Array<{
    modelId: string;
    family: string;
    combinedSim: number;
    wSum: number;
    jsdDistance: number;
    engineScores: NonNullable<ModelMatchCandidate["engineScores"]>;
  }> = [];

  const coveredSlugs = new Set<string>();
  const coveredExact = new Set<string>();

  for (const profile of params.profiles) {
    coveredExact.add(profile.modelId.toLowerCase());
    coveredSlugs.add(normalizeModelSlug(profile.modelId));

    const lp = params.logprobScores.get(profile.modelId);
    const sq =
      params.sequenceScores?.get(profile.modelId) ??
      seqScoreByExact.get(profile.modelId.toLowerCase()) ??
      seqScoreBySlug.get(normalizeModelSlug(profile.modelId));
    const st = params.singleTokenScores.get(profile.modelId);
    const tk = params.tokenizerScores.get(profile.modelId);
    const bh = params.behavioralScores.get(profile.modelId);

    let wSum = 0;
    let sSum = 0;
    const engineScores: NonNullable<ModelMatchCandidate["engineScores"]> = {};
    if (lp !== undefined) {
      wSum += weights.logprob;
      sSum += lp * weights.logprob;
      engineScores.logprob = lp;
    }
    if (sq !== undefined) {
      // When the sequence bank explicitly declared `out_of_bank`, discount and cap its
      // normalized Top-1 score even for profiled bank models so an in-bank model cannot
      // defeat a calibrated out-of-bank model purely via sequence score inflation.
      const isOutOfBank = params.sequenceDecision === "out_of_bank";
      const effectiveSq = isOutOfBank ? Math.min(sq, 0.45) : sq;
      const effectiveSeqWeight = isOutOfBank ? 0.08 : weights.sequence;
      wSum += effectiveSeqWeight;
      sSum += effectiveSq * effectiveSeqWeight;
      engineScores.sequence = round4(effectiveSq);
    }
    if (st !== undefined) {
      wSum += weights.singleToken;
      sSum += st * weights.singleToken;
      engineScores.singleToken = st;
    }
    if (tk !== undefined) {
      wSum += weights.tokenizer;
      sSum += tk * weights.tokenizer;
      engineScores.tokenizer = tk;
    }
    if (bh !== undefined) {
      wSum += weights.behavioral;
      sSum += bh * weights.behavioral;
      engineScores.behavioral = bh;
    }
    if (wSum <= 0) continue;

    const combinedSim = round4(Math.max(0, Math.min(1, sSum / wSum)));
    // Preserve exact L3 JSD when singleToken is the only engine; otherwise derive coherent JSD distance
    const exactStJsd = params.singleTokenJsdByModel?.get(profile.modelId);
    const jsdDistance =
      lp === undefined &&
      sq === undefined &&
      tk === undefined &&
      bh === undefined &&
      exactStJsd !== undefined
        ? exactStJsd
        : round4(Math.pow(1 - combinedSim, 2));

    rows.push({
      modelId: profile.modelId,
      family: profile.family,
      combinedSim,
      wSum,
      jsdDistance,
      engineScores,
    });
  }

  // Union any sequence-bank candidates not already covered by legacy profiles
  // so real-bank models remain rankable even when L0 logprobs are active.
  for (const cand of seqCandidates) {
    const exactKey = cand.modelId.toLowerCase();
    const slugKey = normalizeModelSlug(cand.modelId);
    if (coveredExact.has(exactKey) || coveredSlugs.has(slugKey)) continue;
    coveredExact.add(exactKey);
    coveredSlugs.add(slugKey);

    const sq = round4(Math.max(0, Math.min(1, cand.similarity)));
    // Prevent unprofiled sequence-only candidates (whose Top-1 is normalized to 1.0)
    // from outranking stronger direct evidence:
    // 1. Under `out_of_bank`, sequence candidates do not cover the target model — discount sharply
    //    so calibrated-official L3/L2/L4b matches rank #1 as intended.
    // 2. When exact L0 logprobs are present, cap sequence-only candidates below exact L0 matches (~0.85+).
    // 3. Otherwise, calibrate unprofiled sequence candidates below multi-engine profiled consensus.
    let combinedSim: number;
    if (params.sequenceDecision === "out_of_bank") {
      combinedSim =
        cand.probability !== null && cand.probability !== undefined
          ? round4(Math.max(0, Math.min(0.65, 0.2 + 0.45 * cand.probability)))
          : round4(Math.min(0.62, sq * 0.62));
    } else if (params.logprobScores.size > 0) {
      combinedSim =
        cand.probability !== null && cand.probability !== undefined
          ? round4(Math.max(0, Math.min(0.8, 0.25 + 0.55 * cand.probability)))
          : round4(Math.min(0.78, sq * 0.78));
    } else {
      combinedSim =
        cand.probability !== null && cand.probability !== undefined
          ? round4(Math.max(0, Math.min(0.88, 0.35 + 0.53 * cand.probability)))
          : round4(Math.min(0.85, sq * 0.85));
    }
    rows.push({
      modelId: cand.modelId,
      family: cand.family,
      combinedSim,
      wSum: weights.sequence,
      jsdDistance: round4(Math.pow(1 - combinedSim, 2)),
      engineScores: { sequence: sq },
    });
  }

  rows.sort(
    (a, b) =>
      b.combinedSim - a.combinedSim ||
      b.wSum - a.wSum ||
      a.jsdDistance - b.jsdDistance,
  );

  const tau = 0.16;
  const maxSim = rows[0]?.combinedSim ?? 0;
  const exps = rows.map((r) => Math.exp((r.combinedSim - maxSim) / tau));
  const expSum = exps.reduce((a, b) => a + b, 0) || 1;

  return rows.slice(0, limit).map((r, i) => ({
    modelId: r.modelId,
    family: r.family,
    jsdDistance: r.jsdDistance,
    similarity: jsdToSimilarity(r.jsdDistance),
    posteriorProbability: round4(exps[i]! / expSum),
    engineScores: r.engineScores,
  }));
}

/**
 * Computes a 0-100 "Full-Blood Score" combining authenticity, context integrity,
 * quantization stability, and anti-memorization capability pass rate.
 */
export function computeFullBloodScore(params: {
  readonly authenticityScore: number;
  readonly flags: readonly string[];
  readonly quantizationConsistency?: number;
  readonly capabilityPassRate?: number;
}): number {
  let score = params.authenticityScore;
  const flagSet = new Set(params.flags);

  if (flagSet.has("quantization_jitter_detected")) score -= 18;
  if (flagSet.has("quantization_margin_collapse")) score -= 14;
  if (flagSet.has("quantization_precision_loss")) score -= 12;
  if (flagSet.has("companion_ability_degraded")) score -= 15;
  if (flagSet.has("multihop_context_degradation")) score -= 15;
  if (flagSet.has("temporal_override_failed")) score -= 12;
  if (flagSet.has("probabilistic_mixing")) score -= 20;

  if (
    params.quantizationConsistency !== undefined &&
    params.quantizationConsistency < 0.9
  ) {
    score -= Math.round((0.9 - params.quantizationConsistency) * 25);
  }
  if (
    params.capabilityPassRate !== undefined &&
    params.capabilityPassRate < 1
  ) {
    score -= Math.round((1 - params.capabilityPassRate) * 20);
  }

  return Math.max(0, Math.min(100, Math.round(score)));
}

/**
 * Multi-layer evidence fusion enforcing hard counter-proof vetoes and ADR-04
 * statistical honesty (uncalibrated models cannot receive verified_genuine).
 */
export function fuseFingerprintVerdict(
  claimedModel: string,
  protocol: ProtocolId,
  layers: FingerprintLayerEvidence[],
  topCandidates: ModelMatchCandidate[],
  flags: string[],
  extra?: {
    readonly statisticalSummary?: FingerprintStatisticalSummary;
    readonly quantizationConsistency?: number;
    readonly capabilityPassRate?: number;
  },
): FingerprintReport {
  const uniqueFlags = Array.from(new Set(flags));
  const hardTamperFlags = new Set([
    "tampered_signature_accepted",
    "signature_dropped",
    "behavioral_substitution_detected",
    "sequence_shape_not_model",
    "sequence_substitution_detected",
    "logprob_distribution_mismatch",
    "mid_conversation_swap_detected",
    "tokenizer_family_incompatible",
  ]);
  const hasHardTamper = uniqueFlags.some((f) => hardTamperFlags.has(f));
  const hasMediumFraudFlag =
    uniqueFlags.includes("context_truncated") ||
    uniqueFlags.includes("context_linearity_cliff") ||
    uniqueFlags.includes("probabilistic_mixing") ||
    uniqueFlags.includes("quantization_jitter_detected") ||
    uniqueFlags.includes("quantization_margin_collapse");

  const activeLayers = layers.filter((l) => l.status !== "skipped");
  if (activeLayers.length === 0) {
    if (hasHardTamper) {
      return {
        claimedModel,
        protocol,
        verdict: "confirmed_tampered_or_substituted",
        confidence: 0.75,
        authenticityScore: 22,
        fullBloodScore: computeFullBloodScore({
          authenticityScore: 22,
          flags: uniqueFlags,
          quantizationConsistency: extra?.quantizationConsistency,
          capabilityPassRate: extra?.capabilityPassRate,
        }),
        statisticalSummary: extra?.statisticalSummary,
        topCandidates,
        layers,
        flags: uniqueFlags,
      };
    }
    if (hasMediumFraudFlag) {
      return {
        claimedModel,
        protocol,
        verdict: "suspicious",
        confidence: 0.55,
        authenticityScore: 48,
        fullBloodScore: computeFullBloodScore({
          authenticityScore: 48,
          flags: uniqueFlags,
          quantizationConsistency: extra?.quantizationConsistency,
          capabilityPassRate: extra?.capabilityPassRate,
        }),
        statisticalSummary: extra?.statisticalSummary,
        topCandidates,
        layers,
        flags: uniqueFlags,
      };
    }
    return {
      claimedModel,
      protocol,
      verdict: "inconclusive",
      confidence: 0.1,
      authenticityScore: 50,
      fullBloodScore: 50,
      statisticalSummary: extra?.statisticalSummary,
      topCandidates,
      layers,
      flags: uniqueFlags,
    };
  }

  let weightSum = 0;
  let scoreSum = 0;
  let confSum = 0;
  for (const layer of activeLayers) {
    const layerScore =
      layer.status === "pass" ? 100 : layer.status === "warn" ? 60 : 10;
    weightSum += layer.weight;
    scoreSum += layerScore * layer.weight;
    confSum += layer.confidence * layer.weight;
  }

  const hasPrimaryIdentityLayer = activeLayers.some(
    (l) =>
      (l.layer === "L0_logprob_distribution" ||
        l.layer === "L1_crypto_signature" ||
        l.layer === "L3_single_token_jsd" ||
        (l.layer === "L3s_sequence_fingerprint" &&
          l.details?.bankSource !== "builtin-starter")) &&
      l.status === "pass",
  );

  let score = weightSum > 0 ? Math.round(scoreSum / weightSum) : 50;
  let confidence =
    weightSum > 0 ? Math.round((confSum / weightSum) * 100) / 100 : 0.3;

  if (hasHardTamper) {
    score = Math.min(score, 22);
  }
  if (
    uniqueFlags.includes("context_truncated") ||
    uniqueFlags.includes("context_linearity_cliff") ||
    uniqueFlags.includes("probabilistic_mixing")
  ) {
    score = Math.min(score, 48);
  }

  let verdict: FingerprintVerdictLevel;
  if (hasHardTamper || score <= 30) {
    verdict = "confirmed_tampered_or_substituted";
  } else if (score <= 58 || uniqueFlags.length >= 2) {
    verdict = "suspicious";
  } else if (!hasPrimaryIdentityLayer) {
    // ADR-04: Never stamp an uncalibrated/unknown model as genuine without at least one
    // primary identity layer (L0 logprobs, L1 crypto signature, or L3 behavioral baseline) passing.
    verdict = "inconclusive";
    confidence = Math.min(confidence, 0.44);
    score = Math.min(score, 65);
  } else if (confidence < 0.45) {
    verdict = "inconclusive";
  } else if (score >= 86 && confidence >= 0.72 && uniqueFlags.length === 0) {
    verdict = "verified_genuine";
  } else {
    verdict = "likely_genuine";
  }

  const fullBloodScore = computeFullBloodScore({
    authenticityScore: score,
    flags: uniqueFlags,
    quantizationConsistency: extra?.quantizationConsistency,
    capabilityPassRate: extra?.capabilityPassRate,
  });

  return {
    claimedModel,
    protocol,
    verdict,
    confidence,
    authenticityScore: score,
    fullBloodScore,
    statisticalSummary: extra?.statisticalSummary,
    topCandidates,
    layers,
    flags: uniqueFlags,
  };
}

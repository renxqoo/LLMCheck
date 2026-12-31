import type {
  AbilityQuickCheckSummary,
  SequenceAnalyzeInput,
  SequenceDetectorAnalysis,
} from "@llmcheck/spec";
import { round4 } from "../stats.ts";
import {
  analyzeSequenceWithAdapter,
  type SequenceEngineAdapter,
} from "./analyze.ts";
import {
  resolveBankModelEntry,
  transformPairBlocks,
  transformPositionalBlocks,
  type SequenceDetectorBank,
} from "./bank.ts";
import {
  columnMean,
  countSequenceNumbers,
  extractFourBlockFeatures,
  hellingerFeature,
  kNearestMeanSqDist,
  orderedBlockFeature,
  standardizeVector,
  subtractBasis,
  vecDot,
  vecMedian,
  vecNorm,
  vecZScore,
} from "./features.ts";

function nuisanceBaselineScores(
  pair: readonly [readonly number[], readonly number[]],
  bank: SequenceDetectorBank,
): number[] {
  const hUnit = vecNorm(
    subtractBasis(
      standardizeVector(
        pair[0],
        bank.hellingerBank.mean,
        bank.hellingerBank.scale,
      ),
      bank.hellingerBank.nuisanceBasis,
    ),
  );
  const marginal = bank.hellingerBank.centroids.map((c) => vecDot(hUnit, c));

  const oUnit = vecNorm(
    subtractBasis(
      standardizeVector(pair[1], bank.orderedBank.mean, bank.orderedBank.scale),
      bank.orderedBank.nuisanceBasis,
    ),
  );
  const ordered = bank.orderedBank.centroids.map((c) => vecDot(oUnit, c));

  const mz = vecZScore(marginal);
  const oz = vecZScore(ordered);
  return mz.map((v, i) => 0.5 * v + 0.5 * oz[i]!);
}

/**
 * Primary Shared Detector v1 ranking:
 * - Head-128 shrinkage LDA (0.50)
 * - 7-NN reference distance over Hellinger + OrderedBlock pair (0.25)
 * - Nuisance-subspace projected centroid baseline (0.25)
 * Blended with 4-block Positional (Hellinger + OrderedBlock + Legendre Kernel + SeqDynamics).
 */
function scorePrimaryRanker(
  sequences: readonly (readonly number[])[],
  bank: SequenceDetectorBank,
): { ranking: number[]; reranked: boolean } {
  const fourBlocks = sequences.map((seq) => extractFourBlockFeatures(seq));
  const fullPairs = fourBlocks.map((b) => [b[0], b[1]] as [number[], number[]]);
  const fullEmbedded = fullPairs.map((pair) =>
    transformPairBlocks(pair, bank.fullParams),
  );

  const ldaPerSeq = sequences.map((seq) => {
    const head = seq.slice(0, 128);
    const pair: [number[], number[]] = [
      hellingerFeature(countSequenceNumbers(head)),
      orderedBlockFeature(head),
    ];
    const x = transformPairBlocks(pair, bank.headParams);
    return vecZScore(
      bank.ldaWeights.map((row, i) => vecDot(row, x) + bank.ldaBias[i]!),
    );
  });

  const ldaAgg = vecZScore(columnMean(ldaPerSeq));
  const knnAgg = vecZScore(
    bank.references.map((refs) =>
      vecMedian(fullEmbedded.map((x) => -kNearestMeanSqDist(x, refs, 7))),
    ),
  );
  const baseAgg = vecZScore(
    columnMean(fullPairs.map((pair) => nuisanceBaselineScores(pair, bank))),
  );
  const frequency = vecZScore(
    ldaAgg.map((v, i) => 0.5 * v + 0.25 * knnAgg[i]! + 0.25 * baseAgg[i]!),
  );

  const posPerSeq = fourBlocks.map((b) => {
    const x = vecNorm(
      transformPositionalBlocks(b, bank.positionalBank.blockParams),
    );
    return vecZScore(bank.positionalBank.centroids.map((c) => vecDot(x, c)));
  });
  const positional = vecZScore(columnMean(posPerSeq));

  let ranking = frequency.map(
    (v, i) => bank.blend.frequency * v + bank.blend.positional * positional[i]!,
  );
  let reranked = false;

  // Cross-answer Top-4 shortlist rerank when all 3 valid replies are present
  if (
    sequences.length === 3 &&
    bank.rerankProfiles &&
    bank.rerankProfiles.length === bank.models.length
  ) {
    const top4 = ranking
      .map((_, i) => i)
      .sort((a, b) => ranking[b]! - ranking[a]!)
      .slice(0, Math.min(4, ranking.length));
    const dynUnit = fourBlocks.map((b) =>
      vecNorm(
        standardizeVector(
          b[3],
          bank.positionalBank.blockParams[3].mean,
          bank.positionalBank.blockParams[3].scale,
        ),
      ),
    );
    const meanQueryDyn = vecNorm(columnMean(dynUnit));
    const crossConsistency =
      (vecDot(dynUnit[0]!, dynUnit[1]!) +
        vecDot(dynUnit[1]!, dynUnit[2]!) +
        vecDot(dynUnit[0]!, dynUnit[2]!)) /
      3;

    const rawDeltas = top4.map((idx) => {
      const prof = bank.rerankProfiles![idx]!;
      const transitionAlign = vecDot(meanQueryDyn, prof.meanTransitionVector);
      const consistencyPenalty = Math.abs(
        crossConsistency - prof.crossConsistencyMean,
      );
      return transitionAlign - 0.35 * consistencyPenalty;
    });
    const normDeltas = vecZScore(rawDeltas);
    ranking = ranking.slice();
    top4.forEach((modelIdx, j) => {
      ranking[modelIdx] = ranking[modelIdx]! + 0.22 * normDeltas[j]!;
    });
    reranked = true;
  }

  return { ranking, reranked };
}

/**
 * Supplemental ModelTrace-style global scorer (independent Hellinger + OrderedBlock
 * per-sequence scoring without LDA, matching `trainSequenceDetectorBank` feature scale).
 */
function scoreSupplementalModelTrace(
  sequences: readonly (readonly number[])[],
  bank: SequenceDetectorBank,
): number[] {
  const perSeqH = sequences.map((seq) =>
    vecNorm(
      standardizeVector(
        hellingerFeature(countSequenceNumbers(seq)),
        bank.supplementalBank.hellingerMean,
        bank.supplementalBank.hellingerScale,
      ),
    ),
  );
  const perSeqO = sequences.map((seq) =>
    vecNorm(
      standardizeVector(
        orderedBlockFeature(seq),
        bank.supplementalBank.orderedMean,
        bank.supplementalBank.orderedScale,
      ),
    ),
  );
  const hVec = vecNorm(columnMean(perSeqH));
  const oVec = vecNorm(columnMean(perSeqO));

  const hScores = vecZScore(
    bank.supplementalBank.hellingerCentroids.map((c) => vecDot(hVec, c)),
  );
  const oScores = vecZScore(
    bank.supplementalBank.orderedCentroids.map((c) => vecDot(oVec, c)),
  );
  return hScores.map((v, i) => 0.75 * v + 0.25 * oScores[i]!);
}

function calibrateClosedSetProbabilities(
  ranking: readonly number[],
  bank: SequenceDetectorBank,
): number[] | null {
  if (
    bank.calibration.bindingSha256 !== bank.sha256 ||
    !Number.isFinite(bank.calibration.tau) ||
    bank.calibration.tau < 0.001 ||
    ranking.length !== bank.models.length
  ) {
    return null;
  }
  const logits = ranking.map((s) => bank.calibration.tau * s);
  const maxLogit = Math.max(...logits);
  const exps = logits.map((v) => Math.exp(v - maxLogit));
  const sum = exps.reduce((a, b) => a + b, 0) || 1;
  return exps.map((e) => round4(e / sum));
}

function scoreToSimilarity(score: number, topScore: number): number {
  const gap = Math.max(0, topScore - score);
  return round4(Math.max(0, Math.min(1, Math.exp(-0.45 * gap))));
}

function createV1EngineAdapter(
  bank: SequenceDetectorBank,
): SequenceEngineAdapter {
  const resolveRealBank = (claimedIndex: number, top1Idx: number) => {
    const claimedEntry =
      claimedIndex >= 0 ? bank.models[claimedIndex] : undefined;
    const top1Entry = bank.models[top1Idx]!;
    const isRealBank = claimedEntry
      ? claimedEntry.source !== "builtin-starter"
      : bank.bankSource !== "builtin-starter" &&
        top1Entry.source !== "builtin-starter";
    const effectiveBankSource:
      "synced-open" | "custom-enrolled" | "builtin-starter" = isRealBank
      ? claimedEntry
        ? claimedEntry.source === "synced-open"
          ? "synced-open"
          : "custom-enrolled"
        : bank.bankSource
      : "builtin-starter";
    return { isRealBank, effectiveBankSource, claimedEntry };
  };

  return {
    bankSource: bank.bankSource,
    bankVersion: bank.version,
    models: bank.models,
    primaryLimit: 5,
    supplementalLimit: 3,
    notModelConfidence: 0.88,
    notModelFollowupReasons: ["sequence-shape-rejected"],
    resolveClaimedIndex(claimedModel?: string): number {
      const entry = resolveBankModelEntry(bank, claimedModel);
      if (!entry) return -1;
      return bank.models.findIndex((m) => m.modelId === entry.modelId);
    },
    hasRerank(usedOutputs: number): boolean {
      return Boolean(bank.rerankProfiles && usedOutputs === 3);
    },
    score(acceptedPrimary, acceptedFull) {
      const { ranking: primaryScores, reranked } = scorePrimaryRanker(
        acceptedPrimary,
        bank,
      );
      const supplementalScores = scoreSupplementalModelTrace(
        acceptedFull,
        bank,
      );
      const probabilities =
        acceptedPrimary.length === 3
          ? calibrateClosedSetProbabilities(primaryScores, bank)
          : null;
      return { primaryScores, supplementalScores, probabilities, reranked };
    },
    toPrimarySimilarities(scores, topScore) {
      return scores.map((s) => scoreToSimilarity(s, topScore));
    },
    toSupplementalSimilarities(scores, topScore) {
      return scores.map((s) => scoreToSimilarity(s, topScore));
    },
    resolveMergedGroup(groupId: string) {
      return bank.mergedGroups.find((g) => g.id === groupId) ?? null;
    },
    formatNotModelEvidence(shape) {
      return `Sequence-shape anti-spoof gate REJECTED output as non-LLM (autocorrelation=${shape.autocorrelation}, smallStepShare=${shape.smallStepShare}, nearbyPairShare=${shape.nearbyPairShare}). Likely generated by PRNG/script/tool execution or sorted pattern.`;
    },
    formatSummaryEvidence(ctx) {
      const { isRealBank } = resolveRealBank(
        ctx.claimedIndex,
        ctx.primaryOrder[0]!,
      );
      const lines = [
        `Primary Top-1: ${ctx.top1.modelId} (score=${ctx.top1.score}${ctx.top1.probability != null ? `, closed-set p=${ctx.top1.probability}` : ""}), margin=${ctx.topMargin ?? "n/a"}, supplemental Top-1: ${ctx.suppTop1?.modelId ?? "n/a"}`,
        `Sequence shape passed LLM check (autocorr=${ctx.shape.autocorrelation}, smallStep=${ctx.shape.smallStepShare}, nearby=${ctx.shape.nearbyPairShare}, used=${ctx.usedOutputs}/${ctx.input.outputs.length})`,
      ];
      if (ctx.mergedGroup) {
        lines.push(
          `Top candidate belongs to merged reference group: ${ctx.mergedGroup.label}`,
        );
      }
      if (!isRealBank) {
        lines.push(
          `Using compact built-in starter bank (${bank.models.length} models). Run \`detector.sync\` or \`detector.enroll\` for production real-model reference banks.`,
        );
      }
      return lines;
    },
    formatOutOfBankEvidence(input) {
      return `Claimed model "${input.claimedModel}" is not enrolled in current reference bank (${bank.bankSource}); refusing false substitution claim. Run \`detector.enroll\` to add it.`;
    },
    decideVerdict(ctx) {
      const { isRealBank, effectiveBankSource, claimedEntry } = resolveRealBank(
        ctx.claimedIndex,
        ctx.primaryOrder[0]!,
      );
      const extraEvidence: string[] = [];
      let verdict: SequenceDetectorAnalysis["verdict"] = "inconclusive";
      let confidence = 0.5;

      if (claimedEntry) {
        const sameAsTop1 =
          ctx.top1.modelId === claimedEntry.modelId ||
          Boolean(
            claimedEntry.mergedGroupId &&
            claimedEntry.mergedGroupId === ctx.top1.mergedGroupId,
          );
        const claimedRank = ctx.primaryOrder.findIndex(
          (idx) => bank.models[idx]!.modelId === claimedEntry.modelId,
        );
        const claimedScore =
          claimedRank >= 0
            ? ctx.primaryScores[ctx.primaryOrder[claimedRank]!]!
            : -10;
        const scoreGap = round4(ctx.top1.score - claimedScore);
        const dualEngineAgree =
          ctx.suppTop1 !== undefined &&
          (ctx.suppTop1.modelId === ctx.top1.modelId ||
            (Boolean(ctx.top1.mergedGroupId) &&
              ctx.suppTop1.mergedGroupId === ctx.top1.mergedGroupId));

        if (sameAsTop1) {
          verdict =
            isRealBank &&
            ctx.isCompleteTriple &&
            (ctx.topMargin ?? 0) >= 0.45 &&
            dualEngineAgree
              ? "verified_genuine"
              : "likely_genuine";
          confidence = round4(
            Math.min(
              isRealBank ? 0.94 : 0.72,
              0.52 +
                (ctx.usedOutputs >= 2 ? 0.14 : 0.05) +
                (ctx.usedOutputs === 3 ? 0.12 : 0) +
                Math.min(0.16, Math.max(0, (ctx.topMargin ?? 0) * 0.12)),
            ),
          );
          extraEvidence.push(
            `Claimed model "${claimedEntry.modelId}" matched Primary Top-1${ctx.mergedGroup ? ` (within ${ctx.mergedGroup.label})` : ""}.`,
          );
        } else if (
          (ctx.isCompleteTriple &&
            claimedRank >= 3 &&
            scoreGap >= 0.8 &&
            dualEngineAgree) ||
          (ctx.usedOutputs >= 2 && scoreGap >= 1.35 && dualEngineAgree)
        ) {
          verdict = isRealBank
            ? "confirmed_tampered_or_substituted"
            : "suspicious";
          confidence = round4(
            Math.min(
              isRealBank ? 0.92 : 0.7,
              0.58 + Math.min(0.3, scoreGap * 0.16),
            ),
          );
          extraEvidence.push(
            `Claimed model "${claimedEntry.modelId}" ranked #${claimedRank + 1} (gap=${scoreGap}) while both primary and supplemental engines selected "${ctx.top1.modelId}".`,
          );
        } else if (claimedRank >= 1) {
          verdict = "suspicious";
          confidence = round4(
            Math.min(0.75, 0.48 + Math.min(0.2, scoreGap * 0.1)),
          );
          extraEvidence.push(
            `Claimed model "${claimedEntry.modelId}" ranked #${claimedRank + 1} behind "${ctx.top1.modelId}" (gap=${scoreGap}); ${ctx.followupRecommended ? "3rd follow-up probe recommended." : "inspect alongside L0/L1/L2 layers."}`,
          );
        }
      } else {
        verdict =
          (ctx.topMargin ?? 0) >= 0.5 && ctx.usedOutputs >= 2
            ? "likely_genuine"
            : "inconclusive";
        confidence = round4(
          Math.min(
            isRealBank ? 0.86 : 0.68,
            0.45 +
              Math.min(0.25, (ctx.topMargin ?? 0) * 0.18) +
              (ctx.usedOutputs === 3 ? 0.12 : 0),
          ),
        );
      }

      return {
        verdict,
        confidence,
        effectiveBankSource,
        coverageStatus:
          ctx.claimedIndex >= 0 && ctx.supplementalCandidates.length > 0
            ? "shared-reference"
            : "enrolled",
        extraEvidence,
      };
    },
  };
}

/**
 * Runs complete Detector v3 analysis over 1..3 sequence outputs (plain text, raw JSON, or SSE)
 * against a `SequenceDetectorBank` (`llmcheck-seq-bank-v1`).
 */
export function analyzeSequenceOutputs(
  input: SequenceAnalyzeInput,
  bank: SequenceDetectorBank,
  extras?: {
    abilityQuickCheck?: AbilityQuickCheckSummary;
  },
): SequenceDetectorAnalysis {
  return analyzeSequenceWithAdapter(input, createV1EngineAdapter(bank), extras);
}

import type {
  AbilityQuickCheckSummary,
  SequenceAnalyzeInput,
  SequenceCandidate,
  SequenceDetectorAnalysis,
  SequenceOutputDiagnostic,
  SequenceShapeMetrics,
} from "@llmcheck/spec";
import { round4 } from "../stats.ts";
import { unwrapRawApiResponse } from "./challenge-generator.ts";
import { evaluateSequenceShape, parseSequenceNumbers } from "./features.ts";

export interface SequenceModelCatalogEntry {
  readonly modelId: string;
  readonly displayName: string;
  readonly family: string;
  readonly familyName: string;
  readonly mergedGroupId?: string;
}

export interface SequenceEngineScoreResult {
  readonly primaryScores: readonly number[];
  readonly supplementalScores: readonly number[];
  readonly probabilities: readonly number[] | null;
  readonly reranked: boolean;
}

export interface SequenceMergedGroup {
  readonly id: string;
  readonly members: string[];
  readonly label: string;
}

export interface SequenceVerdictContext {
  readonly input: SequenceAnalyzeInput;
  readonly usedOutputs: number;
  readonly isCompleteTriple: boolean;
  readonly primaryScores: readonly number[];
  readonly primaryOrder: readonly number[];
  readonly probabilities: readonly number[] | null;
  readonly primaryCandidates: readonly SequenceCandidate[];
  readonly supplementalCandidates: readonly SequenceCandidate[];
  readonly top1: SequenceCandidate;
  readonly suppTop1: SequenceCandidate | undefined;
  readonly topMargin: number | null;
  readonly mergedGroup: SequenceMergedGroup | null;
  readonly followupRecommended: boolean;
  readonly claimedIndex: number;
  readonly reranked: boolean;
  readonly shape: SequenceShapeMetrics;
}

export interface SequenceVerdictDecision {
  readonly verdict: SequenceDetectorAnalysis["verdict"];
  readonly confidence: number;
  readonly effectiveBankSource:
    "synced-open" | "custom-enrolled" | "builtin-starter";
  readonly coverageStatus: SequenceDetectorAnalysis["coverage"]["status"];
  readonly extraEvidence: readonly string[];
}

/**
 * Engine-specific scoring & calibration adapter plugged into the shared
 * Detector v3 analysis state machine (`analyzeSequenceWithAdapter`).
 */
export interface SequenceEngineAdapter {
  readonly bankSource: "synced-open" | "custom-enrolled" | "builtin-starter";
  readonly bankVersion: string;
  readonly models: readonly SequenceModelCatalogEntry[];
  readonly primaryLimit: number;
  readonly supplementalLimit: number;
  readonly notModelConfidence: number;
  readonly notModelFollowupReasons: readonly string[];
  resolveClaimedIndex(claimedModel?: string): number;
  hasRerank(usedOutputs: number): boolean;
  score(
    acceptedPrimary: readonly (readonly number[])[],
    acceptedFull: readonly (readonly number[])[],
  ): SequenceEngineScoreResult;
  toPrimarySimilarities(scores: readonly number[], topScore: number): number[];
  toSupplementalSimilarities(
    scores: readonly number[],
    topScore: number,
  ): number[];
  resolveMergedGroup?(
    groupId: string,
  ): { id: string; members: readonly string[]; label: string } | null;
  formatNotModelEvidence(shape: SequenceShapeMetrics): string;
  formatSummaryEvidence(ctx: SequenceVerdictContext): string[];
  formatOutOfBankEvidence(input: SequenceAnalyzeInput): string;
  decideVerdict(ctx: SequenceVerdictContext): SequenceVerdictDecision;
}

/**
 * Shared Detector v3 analysis state machine executed by both v1 (`ranker.ts`)
 * and v2 (`shared-v2.ts`) engines:
 * - Unwraps raw API payloads (plain text / JSON / SSE) & extracts usage telemetry
 * - Parses 1..355 integers & assembles per-output diagnostics
 * - Enforces `unscorable`, anti-spoof `not_model`, and honest `out_of_bank` gates
 * - Formats ranked candidates, computes top-margin & 2+1 follow-up recommendations
 * - Delegates engine-specific scoring & verdict thresholds to `SequenceEngineAdapter`
 */
export function analyzeSequenceWithAdapter(
  input: SequenceAnalyzeInput,
  adapter: SequenceEngineAdapter,
  extras?: { abilityQuickCheck?: AbilityQuickCheckSummary },
): SequenceDetectorAnalysis {
  const defaultExpected = input.protocol === "adaptive128-v2" ? 128 : 300;
  const diagnostics: SequenceOutputDiagnostic[] = [];
  const acceptedPrimary: number[][] = [];
  const acceptedFull: number[][] = [];

  for (let i = 0; i < input.outputs.length; i++) {
    const raw = input.outputs[i]!;
    const expectedCount =
      raw.expectedCount ??
      input.challenge?.questions[i]?.expectedCount ??
      defaultExpected;
    const unwrapped = unwrapRawApiResponse(raw.text);
    const parsed = parseSequenceNumbers(unwrapped.text);
    const minimumNumbers = Math.max(80, Math.ceil(expectedCount * 0.55));
    const accepted = parsed.numbers.length >= minimumNumbers;
    const usedNumbers = accepted
      ? Math.min(parsed.numbers.length, expectedCount)
      : 0;
    const extraNumbers = accepted
      ? Math.max(0, parsed.numbers.length - expectedCount)
      : 0;

    const hasUsageMeta =
      unwrapped.echoedModel !== undefined ||
      unwrapped.inputTokens !== undefined ||
      unwrapped.outputTokens !== undefined ||
      unwrapped.reasoningTokens !== undefined ||
      unwrapped.frameCount !== undefined;

    diagnostics.push({
      index: i,
      parsedNumbers: parsed.numbers.length,
      expectedCount,
      minimumNumbers,
      accepted,
      usedNumbers,
      extraNumbers,
      rawOutOfRangeCount: parsed.rawOutOfRangeCount,
      unwrappedFormat: unwrapped.format,
      ...(hasUsageMeta
        ? {
            extractedUsage: {
              inputTokens: unwrapped.inputTokens,
              outputTokens: unwrapped.outputTokens,
              reasoningTokens: unwrapped.reasoningTokens,
              echoedModel: unwrapped.echoedModel,
              frameCount: unwrapped.frameCount,
            },
          }
        : {}),
    });

    if (accepted) {
      acceptedPrimary.push(parsed.numbers.slice(0, expectedCount));
      acceptedFull.push(parsed.numbers);
    }
  }

  const usedOutputs = acceptedPrimary.length;
  const claimedIndex = adapter.resolveClaimedIndex(input.claimedModel);
  const claimedEnrolled = claimedIndex >= 0;

  const baseCoverage = {
    bankSource: adapter.bankSource,
    bankVersion: adapter.bankVersion,
    bankModelCount: adapter.models.length,
    claimedEnrolled,
  };

  if (usedOutputs === 0) {
    return {
      schema: "llmcheck-detector-v3",
      protocol: input.protocol,
      claimedModel: input.claimedModel,
      challengeHash: input.challenge?.challengeHash,
      decision: "unscorable",
      usedOutputs: 0,
      diagnostics,
      sequenceShape: null,
      primaryCandidates: [],
      supplementalCandidates: [],
      topMargin: null,
      mergedGroup: null,
      followup: { recommended: true, reasons: ["insufficient"] },
      coverage: { status: "not-ranked", ...baseCoverage },
      probabilityScope: "unavailable",
      verdict: "inconclusive",
      confidence: 0.1,
      evidence: [
        `Parsed insufficient integers across ${input.outputs.length} reply(ies); at least ${diagnostics[0]?.minimumNumbers ?? 80} integers in [1, 355] are required per reply.`,
      ],
      abilityQuickCheck: extras?.abilityQuickCheck,
    };
  }

  const shape = evaluateSequenceShape(
    acceptedPrimary,
    adapter.hasRerank(usedOutputs),
  );
  if (!shape.modelLike) {
    return {
      schema: "llmcheck-detector-v3",
      protocol: input.protocol,
      claimedModel: input.claimedModel,
      challengeHash: input.challenge?.challengeHash,
      decision: "not_model",
      usedOutputs,
      diagnostics,
      sequenceShape: shape,
      primaryCandidates: [],
      supplementalCandidates: [],
      topMargin: null,
      mergedGroup: null,
      followup: {
        recommended: false,
        reasons: [...adapter.notModelFollowupReasons],
      },
      coverage: { status: "not-ranked", ...baseCoverage },
      probabilityScope: "unavailable",
      verdict: "confirmed_tampered_or_substituted",
      confidence: adapter.notModelConfidence,
      evidence: [adapter.formatNotModelEvidence(shape)],
      abilityQuickCheck: extras?.abilityQuickCheck,
    };
  }

  const { primaryScores, supplementalScores, probabilities, reranked } =
    adapter.score(acceptedPrimary, acceptedFull);
  const isCompleteTriple = usedOutputs === 3;

  const primaryOrder = adapter.models
    .map((_, i) => i)
    .sort((a, b) => primaryScores[b]! - primaryScores[a]!);
  const suppOrder = adapter.models
    .map((_, i) => i)
    .sort((a, b) => supplementalScores[b]! - supplementalScores[a]!);

  const primaryTopScore = primaryScores[primaryOrder[0]!]!;
  const suppTopScore = supplementalScores[suppOrder[0]!]!;
  const primarySims = adapter.toPrimarySimilarities(
    primaryScores,
    primaryTopScore,
  );
  const suppSims = adapter.toSupplementalSimilarities(
    supplementalScores,
    suppTopScore,
  );

  const primaryCandidates: SequenceCandidate[] = primaryOrder
    .slice(0, adapter.primaryLimit)
    .map((idx) => {
      const m = adapter.models[idx]!;
      return {
        modelId: m.modelId,
        displayName: m.displayName,
        family: m.family,
        familyName: m.familyName,
        score: round4(primaryScores[idx]!),
        similarity: primarySims[idx]!,
        probability: probabilities ? round4(probabilities[idx]!) : null,
        ...(m.mergedGroupId !== undefined
          ? { mergedGroupId: m.mergedGroupId }
          : {}),
      };
    });

  const supplementalCandidates: SequenceCandidate[] = suppOrder
    .slice(0, adapter.supplementalLimit)
    .map((idx) => {
      const m = adapter.models[idx]!;
      return {
        modelId: m.modelId,
        displayName: m.displayName,
        family: m.family,
        familyName: m.familyName,
        score: round4(supplementalScores[idx]!),
        similarity: suppSims[idx]!,
        probability: null,
        ...(m.mergedGroupId !== undefined
          ? { mergedGroupId: m.mergedGroupId }
          : {}),
      };
    });

  const top1 = primaryCandidates[0]!;
  const top2 = primaryCandidates[1];
  const topMargin = top2 ? round4(top1.score - top2.score) : null;
  const suppTop1 = supplementalCandidates[0];

  const rawGroup =
    top1.mergedGroupId && adapter.resolveMergedGroup
      ? adapter.resolveMergedGroup(top1.mergedGroupId)
      : null;
  const mergedGroup: SequenceMergedGroup | null = rawGroup
    ? {
        id: rawGroup.id,
        members: [...rawGroup.members],
        label: rawGroup.label,
      }
    : null;

  const followupReasons: string[] = [];
  if (usedOutputs < 2) followupReasons.push("insufficient");
  if (topMargin !== null && topMargin < 0.5) {
    followupReasons.push("narrow-margin");
  }
  if (
    suppTop1 &&
    suppTop1.modelId !== top1.modelId &&
    (!top1.mergedGroupId || suppTop1.mergedGroupId !== top1.mergedGroupId)
  ) {
    followupReasons.push("shared-reference-disagreement");
  }
  // In real rerank-capable banks (e.g. 90-model shared-detector-v2), both the
  // Top-4 cross-answer transition reranker (`ShortlistRerankerV2`) and calibrated
  // closed-set probability head (`shared-confidence-v2`) require 3 valid replies.
  // Never early-stop at 2 replies when separating same-family sibling checkpoints
  // (e.g. deepseek-v4.1-flash-1017 vs -1214) or before declaring substitution.
  if (
    usedOutputs < 3 &&
    adapter.bankSource !== "builtin-starter" &&
    adapter.hasRerank(3)
  ) {
    if (
      top2 &&
      top1.family === top2.family &&
      (!top1.mergedGroupId || top1.mergedGroupId !== top2.mergedGroupId)
    ) {
      followupReasons.push("same-family-siblings");
    }
    if (claimedEnrolled && claimedIndex !== primaryOrder[0]) {
      followupReasons.push("substitution-verification");
    }
  }
  const followupRecommended = usedOutputs < 3 && followupReasons.length > 0;

  const verdictCtx: SequenceVerdictContext = {
    input,
    usedOutputs,
    isCompleteTriple,
    primaryScores,
    primaryOrder,
    probabilities,
    primaryCandidates,
    supplementalCandidates,
    top1,
    suppTop1,
    topMargin,
    mergedGroup,
    followupRecommended,
    claimedIndex,
    reranked,
    shape,
  };

  const evidence = adapter.formatSummaryEvidence(verdictCtx);

  if (input.claimedModel && !claimedEnrolled) {
    evidence.push(adapter.formatOutOfBankEvidence(input));
    return {
      schema: "llmcheck-detector-v3",
      protocol: input.protocol,
      claimedModel: input.claimedModel,
      challengeHash: input.challenge?.challengeHash,
      decision: "out_of_bank",
      usedOutputs,
      diagnostics,
      sequenceShape: shape,
      primaryCandidates,
      supplementalCandidates,
      topMargin,
      mergedGroup,
      followup: { recommended: followupRecommended, reasons: followupReasons },
      coverage: { status: "not-enrolled", ...baseCoverage },
      probabilityScope: probabilities ? "reference-closed-set" : "unavailable",
      verdict: "inconclusive",
      confidence: 0.35,
      evidence,
      abilityQuickCheck: extras?.abilityQuickCheck,
    };
  }

  const decision = adapter.decideVerdict(verdictCtx);
  evidence.push(...decision.extraEvidence);

  return {
    schema: "llmcheck-detector-v3",
    protocol: input.protocol,
    claimedModel: input.claimedModel,
    challengeHash: input.challenge?.challengeHash,
    decision: isCompleteTriple ? "ranked" : "partial",
    usedOutputs,
    diagnostics,
    sequenceShape: shape,
    primaryCandidates,
    supplementalCandidates,
    topMargin,
    mergedGroup,
    followup: { recommended: followupRecommended, reasons: followupReasons },
    coverage: {
      status: decision.coverageStatus,
      ...baseCoverage,
      bankSource: decision.effectiveBankSource,
    },
    probabilityScope: probabilities ? "reference-closed-set" : "unavailable",
    verdict: decision.verdict,
    confidence: decision.confidence,
    evidence,
    abilityQuickCheck: extras?.abilityQuickCheck,
  };
}

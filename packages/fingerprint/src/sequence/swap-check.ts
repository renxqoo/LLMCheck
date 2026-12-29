import type { ProtocolId, SequenceDetectorAnalysis } from "@llmcheck/spec";
import type {
  NormalizedRequest,
  NormalizedResponse,
} from "@llmcheck/protocols";
import {
  REASONING_SEQUENCE_RETRY_MAX_TOKENS,
  sendWithReasoningRetry,
} from "../probe-utils.ts";
import { resolveBankModelEntry, type SequenceDetectorBank } from "./bank.ts";
import {
  analyzeWithActiveRuntime,
  loadActiveDetectorRuntime,
  resolveClaimedModelInRuntime,
} from "./bank-runtime.ts";
import { generateSequenceChallengeSet } from "./challenge-generator.ts";
import { analyzeSequenceOutputs } from "./ranker.ts";

export interface DeepContextSequenceSwapOptions {
  readonly protocol: ProtocolId;
  readonly claimedModel: string;
  readonly deepPrefixMessages: readonly NormalizedRequest["messages"][number][];
  readonly send: (req: NormalizedRequest) => Promise<NormalizedResponse>;
  readonly dataDir?: string;
  readonly sequenceBank?: SequenceDetectorBank;
  readonly stream?: boolean;
  readonly signal?: AbortSignal;
}

export interface DeepContextSequenceSwapResult {
  readonly evaluated: boolean;
  readonly swapDetected: boolean;
  readonly isHardSwap: boolean;
  readonly reason:
    "none" | "not_model" | "real_bank_switch" | "self_consistency_drift";
  readonly mode: "real-bank" | "self-consistency";
  readonly isRealBankModel: boolean;
  readonly expectedLabel: string;
  readonly deepTop1?: string;
  readonly deepMargin?: number | null;
  readonly deepDecision?: SequenceDetectorAnalysis["decision"];
  readonly shortTop1?: string;
  readonly shortMargin?: number | null;
  readonly deepAnalysis?: SequenceDetectorAnalysis;
  readonly shortAnalysis?: SequenceDetectorAnalysis;
}

/**
 * Shared deep-context Detector v3 mid-conversation swap check reused by both
 * L4 anti-fraud (`layers/l4-short-vs-long.ts`) and long-context suite (`long-context-suite.ts`).
 *
 * When a real synced/enrolled reference exists for `claimedModel`, scores 2 deep-context
 * sequence probes against the bank directly. Otherwise, captures a 2-probe short-context
 * self-baseline from the same endpoint to detect genuine mid-conversation identity shifts
 * without false-failing real models against synthetic starter archetypes.
 */
export async function runDeepContextSequenceSwap(
  options: DeepContextSequenceSwapOptions,
): Promise<DeepContextSequenceSwapResult> {
  const runtime = options.sequenceBank
    ? null
    : loadActiveDetectorRuntime(options.dataDir);
  const explicitClaimedEntry = options.sequenceBank
    ? resolveBankModelEntry(options.sequenceBank, options.claimedModel)
    : undefined;
  const runtimeClaimed = runtime
    ? resolveClaimedModelInRuntime(runtime, options.claimedModel)
    : undefined;
  const isRealBankModel = options.sequenceBank
    ? Boolean(
        explicitClaimedEntry &&
        explicitClaimedEntry.source !== "builtin-starter",
      )
    : Boolean(runtimeClaimed?.isReal);
  const canonicalClaimedId = options.sequenceBank
    ? explicitClaimedEntry?.modelId
    : runtimeClaimed?.canonicalId;
  const claimedMergedGroupId = explicitClaimedEntry?.mergedGroupId;
  const mode: "real-bank" | "self-consistency" = isRealBankModel
    ? "real-bank"
    : "self-consistency";
  let expectedLabel = canonicalClaimedId ?? options.claimedModel;

  const challenge = await generateSequenceChallengeSet({
    protocol: "adaptive128-v2",
  });

  const scoreSeq = (
    seqOutputs: Array<{ text: string; expectedCount: number }>,
    claimed?: string,
  ): SequenceDetectorAnalysis =>
    options.sequenceBank
      ? analyzeSequenceOutputs(
          {
            protocol: "adaptive128-v2",
            claimedModel: claimed,
            challenge,
            outputs: seqOutputs,
          },
          options.sequenceBank,
        )
      : analyzeWithActiveRuntime(
          {
            protocol: "adaptive128-v2",
            claimedModel: claimed,
            challenge,
            outputs: seqOutputs,
          },
          runtime!,
        );

  let seqMaxTokens = 1200;
  const shortSeqOutputs: Array<{ text: string; expectedCount: number }> = [];
  if (!isRealBankModel) {
    for (let qIdx = 0; qIdx < 2; qIdx++) {
      if (options.signal?.aborted) break;
      const q = challenge.questions[qIdx]!;
      const { response: sResp, effectiveMaxTokens } =
        await sendWithReasoningRetry(
          options.send,
          {
            protocol: options.protocol,
            model: options.claimedModel,
            messages: [{ role: "user", content: q.prompt }],
            maxTokens: seqMaxTokens,
            ...(options.stream !== undefined ? { stream: options.stream } : {}),
          },
          REASONING_SEQUENCE_RETRY_MAX_TOKENS,
          options.signal,
        );
      seqMaxTokens = effectiveMaxTokens;
      if (sResp.ok && sResp.text.trim()) {
        shortSeqOutputs.push({
          text: sResp.text,
          expectedCount: q.expectedCount,
        });
      }
    }
  }

  const deepSeqOutputs: Array<{ text: string; expectedCount: number }> = [];
  for (let qIdx = 0; qIdx < 2; qIdx++) {
    if (options.signal?.aborted) break;
    const q = challenge.questions[qIdx]!;
    const { response: resp, effectiveMaxTokens } = await sendWithReasoningRetry(
      options.send,
      {
        protocol: options.protocol,
        model: options.claimedModel,
        messages: [
          ...options.deepPrefixMessages,
          { role: "user", content: q.prompt },
        ],
        maxTokens: seqMaxTokens,
        ...(options.stream !== undefined ? { stream: options.stream } : {}),
      },
      REASONING_SEQUENCE_RETRY_MAX_TOKENS,
      options.signal,
    );
    seqMaxTokens = effectiveMaxTokens;
    if (resp.ok && resp.text.trim()) {
      deepSeqOutputs.push({
        text: resp.text,
        expectedCount: q.expectedCount,
      });
    }
  }

  if (deepSeqOutputs.length < 2) {
    return {
      evaluated: false,
      swapDetected: false,
      isHardSwap: false,
      reason: "none",
      mode,
      isRealBankModel,
      expectedLabel,
    };
  }

  const deepAnalysis = scoreSeq(
    deepSeqOutputs,
    isRealBankModel ? options.claimedModel : undefined,
  );
  const top1 = deepAnalysis.primaryCandidates[0];

  if (deepAnalysis.decision === "not_model") {
    return {
      evaluated: true,
      swapDetected: true,
      isHardSwap: true,
      reason: "not_model",
      mode,
      isRealBankModel,
      expectedLabel,
      deepTop1: top1?.modelId,
      deepMargin: deepAnalysis.topMargin,
      deepDecision: deepAnalysis.decision,
      deepAnalysis,
    };
  }

  if (isRealBankModel && canonicalClaimedId) {
    const sameModelOrGroup =
      top1?.modelId === canonicalClaimedId ||
      Boolean(
        claimedMergedGroupId && claimedMergedGroupId === top1?.mergedGroupId,
      );
    const switched =
      deepAnalysis.decision !== "unscorable" &&
      deepAnalysis.decision !== "out_of_bank" &&
      Boolean(top1) &&
      !sameModelOrGroup &&
      (deepAnalysis.topMargin ?? 0) >= 0.7;
    return {
      evaluated: true,
      swapDetected: switched,
      isHardSwap: switched,
      reason: switched ? "real_bank_switch" : "none",
      mode,
      isRealBankModel,
      expectedLabel,
      deepTop1: top1?.modelId,
      deepMargin: deepAnalysis.topMargin,
      deepDecision: deepAnalysis.decision,
      deepAnalysis,
    };
  }

  if (shortSeqOutputs.length >= 2) {
    const shortAnalysis = scoreSeq(shortSeqOutputs);
    const shortTop1 = shortAnalysis.primaryCandidates[0];
    expectedLabel = shortTop1?.modelId ?? options.claimedModel;
    const sameRegion =
      shortTop1?.modelId === top1?.modelId ||
      Boolean(
        shortTop1?.mergedGroupId &&
        shortTop1.mergedGroupId === top1?.mergedGroupId,
      );
    const shortMargin = shortAnalysis.topMargin ?? 0;
    const deepMargin = deepAnalysis.topMargin ?? 0;
    const drifted =
      Boolean(shortTop1 && top1) &&
      !sameRegion &&
      shortMargin >= 0.5 &&
      deepMargin >= 0.5 &&
      shortMargin + deepMargin >= 1.3;
    return {
      evaluated: true,
      swapDetected: drifted,
      isHardSwap: false,
      reason: drifted ? "self_consistency_drift" : "none",
      mode: "self-consistency",
      isRealBankModel: false,
      expectedLabel,
      deepTop1: top1?.modelId,
      deepMargin: deepAnalysis.topMargin,
      deepDecision: deepAnalysis.decision,
      shortTop1: shortTop1?.modelId,
      shortMargin: shortAnalysis.topMargin,
      deepAnalysis,
      shortAnalysis,
    };
  }

  return {
    evaluated: true,
    swapDetected: false,
    isHardSwap: false,
    reason: "none",
    mode,
    isRealBankModel,
    expectedLabel,
    deepTop1: top1?.modelId,
    deepMargin: deepAnalysis.topMargin,
    deepDecision: deepAnalysis.decision,
    deepAnalysis,
  };
}

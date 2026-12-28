import type {
  AbilityQuickCheckSummary,
  ProtocolId,
  SequenceChallengeProtocol,
  SequenceChallengeSet,
  SequenceDetectorAnalysis,
} from "@llmcheck/spec";
import type {
  NormalizedRequest,
  NormalizedResponse,
} from "@llmcheck/protocols";
import { runCompanionAbilityQuickCheck } from "../ability-quick.ts";
import { summarizeProbeError } from "../probe-utils.ts";
import type { SequenceDetectorBank } from "./bank.ts";
import {
  analyzeWithActiveRuntime,
  loadActiveDetectorRuntime,
} from "./bank-runtime.ts";
import { generateSequenceChallengeSet } from "./challenge-generator.ts";
import { analyzeSequenceOutputs } from "./ranker.ts";

export interface AdaptiveSequenceProbeOptions {
  readonly protocol: ProtocolId;
  readonly claimedModel: string;
  readonly sequenceProtocol?: SequenceChallengeProtocol;
  readonly forceThirdProbe?: boolean;
  readonly preferMultilingualWhenV2?: boolean;
  readonly includeAbilityQuickCheck?: boolean;
  readonly seed?: number;
  readonly dataDir?: string;
  readonly sequenceBank?: SequenceDetectorBank;
  readonly longMaxTokens?: number;
  readonly recordEmptyTextErrors?: boolean;
  readonly signal?: AbortSignal;
  readonly send: (req: NormalizedRequest) => Promise<NormalizedResponse>;
}

export interface AdaptiveSequenceProbeResult {
  readonly protocol: SequenceChallengeProtocol;
  readonly challenge: SequenceChallengeSet;
  readonly outputs: Array<{ text: string; expectedCount: number }>;
  readonly probeErrors: string[];
  readonly analysis: SequenceDetectorAnalysis;
  readonly abilityQuickCheck?: AbilityQuickCheckSummary;
}

/**
 * Shared 2+1 adaptive sequence probe executor reused by both the L3s fingerprint
 * layer (`layers/l3s-sequence.ts`) and standalone Detector v3 (`standalone-detector.ts`).
 * Runs 2 independent integer-sequence challenges (with optional parallel companion
 * ability quick check) and automatically triggers a 3rd follow-up probe when needed
 * or when `forceThirdProbe` is requested.
 */
const REASONING_RETRY_MAX_TOKENS = 16384;

function isReasoningLengthTruncation(resp: NormalizedResponse): boolean {
  return (
    resp.ok &&
    !resp.text.trim() &&
    resp.finishReason === "length" &&
    (resp.thinkingText?.length ?? 0) > 0
  );
}

export async function runAdaptiveSequenceProbes(
  options: AdaptiveSequenceProbeOptions,
): Promise<AdaptiveSequenceProbeResult> {
  const runtime = options.sequenceBank
    ? null
    : loadActiveDetectorRuntime(options.dataDir);
  const seqProtocol: SequenceChallengeProtocol =
    options.sequenceProtocol ??
    (options.preferMultilingualWhenV2 && runtime?.sharedV2
      ? "multilingual-random-v1"
      : "adaptive128-v2");
  const challenge = await generateSequenceChallengeSet({
    protocol: seqProtocol,
  });

  const scoreOutputs = (
    curOutputs: Array<{ text: string; expectedCount: number }>,
  ): SequenceDetectorAnalysis =>
    options.sequenceBank
      ? analyzeSequenceOutputs(
          {
            protocol: seqProtocol,
            claimedModel: options.claimedModel,
            challenge,
            outputs: curOutputs,
          },
          options.sequenceBank,
        )
      : analyzeWithActiveRuntime(
          {
            protocol: seqProtocol,
            claimedModel: options.claimedModel,
            challenge,
            outputs: curOutputs,
          },
          runtime!,
        );

  const abilityPromise = options.includeAbilityQuickCheck
    ? runCompanionAbilityQuickCheck({
        protocol: options.protocol,
        model: options.claimedModel,
        seed: options.seed,
        send: options.send,
        signal: options.signal,
      })
    : Promise.resolve(undefined);

  const outputs: Array<{ text: string; expectedCount: number }> = [];
  const probeErrors: string[] = [];
  let shortMaxTokens = 1200;
  let longMaxTokens = options.longMaxTokens ?? 3000;

  const runProbe = async (idx: number) => {
    const q = challenge.questions[idx];
    if (!q || options.signal?.aborted) return;
    const isLong = q.expectedCount > 150;
    const initialMaxTokens = isLong ? longMaxTokens : shortMaxTokens;
    let resp = await options.send({
      protocol: options.protocol,
      model: options.claimedModel,
      messages: [{ role: "user", content: q.prompt }],
      maxTokens: initialMaxTokens,
      stream: true,
    });
    if (
      isReasoningLengthTruncation(resp) &&
      initialMaxTokens < REASONING_RETRY_MAX_TOKENS &&
      !options.signal?.aborted
    ) {
      if (isLong) longMaxTokens = REASONING_RETRY_MAX_TOKENS;
      else shortMaxTokens = REASONING_RETRY_MAX_TOKENS;
      resp = await options.send({
        protocol: options.protocol,
        model: options.claimedModel,
        messages: [{ role: "user", content: q.prompt }],
        maxTokens: REASONING_RETRY_MAX_TOKENS,
        stream: true,
      });
    }
    if (resp.ok && resp.text.trim()) {
      outputs.push({ text: resp.text, expectedCount: q.expectedCount });
    } else if (!resp.ok) {
      probeErrors.push(
        `Probe #${idx + 1} failed — ${summarizeProbeError(resp)}`,
      );
    } else if (options.recordEmptyTextErrors) {
      probeErrors.push(
        `Probe #${idx + 1} returned HTTP ${resp.statusCode} with empty text (finishReason=${resp.finishReason ?? "n/a"}, thinkingLen=${resp.thinkingText?.length ?? 0})`,
      );
    }
  };

  await runProbe(0);
  await runProbe(1);

  let analysis = scoreOutputs(outputs);

  const shouldRunThird =
    !options.signal?.aborted &&
    outputs.length > 0 &&
    analysis.decision !== "not_model" &&
    (options.forceThirdProbe || analysis.followup.recommended) &&
    challenge.questions.length >= 3;

  if (shouldRunThird) {
    await runProbe(2);
    analysis = scoreOutputs(outputs);
  }

  const abilityQuickCheck = await abilityPromise;
  return {
    protocol: seqProtocol,
    challenge,
    outputs,
    probeErrors,
    analysis,
    abilityQuickCheck,
  };
}

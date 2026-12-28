import type {
  AuthScheme,
  ProtocolId,
  SequenceChallengeProtocol,
  SequenceDetectorAnalysis,
} from "@llmcheck/spec";
import type {
  NormalizedRequest,
  NormalizedResponse,
} from "@llmcheck/protocols";
import { createDefaultRequester } from "./probe-utils.ts";
import type { SequenceDetectorBank } from "./sequence/bank.ts";
import { runAdaptiveSequenceProbes } from "./sequence/runner.ts";

/**
 * Fast, standalone ModelDial-style Detector v3 execution (2 requests standard,
 * auto-3rd on narrow margin / dual-bank disagreement / `precision` mode),
 * with optional parallel 2-task quick ability check.
 */
export async function runStandaloneSequenceDetector(params: {
  baseUrl: string;
  apiKey: string;
  protocol: ProtocolId;
  claimedModel: string;
  authScheme?: AuthScheme;
  sequenceProtocol?: SequenceChallengeProtocol;
  mode?: "standard" | "precision";
  includeAbilityQuickCheck?: boolean;
  seed?: number;
  dataDir?: string;
  sequenceBank?: SequenceDetectorBank;
  signal?: AbortSignal;
  requester?: (req: NormalizedRequest) => Promise<NormalizedResponse>;
}): Promise<SequenceDetectorAnalysis> {
  const send =
    params.requester ??
    createDefaultRequester(
      params.baseUrl,
      params.apiKey,
      params.authScheme,
      params.signal,
    );

  const run = await runAdaptiveSequenceProbes({
    protocol: params.protocol,
    claimedModel: params.claimedModel,
    sequenceProtocol: params.sequenceProtocol,
    forceThirdProbe: params.mode === "precision",
    preferMultilingualWhenV2: params.mode === "precision",
    includeAbilityQuickCheck: params.includeAbilityQuickCheck,
    seed: params.seed,
    dataDir: params.dataDir,
    sequenceBank: params.sequenceBank,
    longMaxTokens: 3000,
    recordEmptyTextErrors: true,
    signal: params.signal,
    send,
  });

  const mergedEvidence =
    run.probeErrors.length > 0
      ? [...run.probeErrors, ...run.analysis.evidence]
      : run.analysis.evidence;

  return {
    ...run.analysis,
    evidence: mergedEvidence,
    ...(run.abilityQuickCheck
      ? { abilityQuickCheck: run.abilityQuickCheck }
      : {}),
  };
}

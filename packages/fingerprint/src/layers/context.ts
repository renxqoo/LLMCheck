import type {
  AuthScheme,
  FingerprintLayerEvidence,
  ModelFingerprintProfile,
  ProtocolId,
  SequenceChallengeProtocol,
  UsageMetrics,
} from "@llmcheck/spec";
import type {
  NormalizedRequest,
  NormalizedResponse,
} from "@llmcheck/protocols";
import type { FingerprintProfileRegistry } from "../builtin-profiles.ts";
import type { SequenceDetectorBank } from "../sequence/bank.ts";

export interface FingerprintRunOptions {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly protocol: ProtocolId;
  readonly claimedModel: string;
  readonly authScheme?: AuthScheme;
  readonly depth: "quick" | "standard" | "forensic";
  readonly samplesPerCell: number;
  readonly maxSamplesPerCell?: number;
  readonly sprtEnabled?: boolean;
  readonly enableLogprobs?: boolean;
  readonly enableSequenceFingerprint?: boolean;
  readonly sequenceProtocol?: SequenceChallengeProtocol;
  readonly includeAbilityQuickCheck?: boolean;
  readonly enableBehavioral?: boolean;
  readonly enableShortVsLong?: boolean;
  readonly enableLongContextSwapSequence?: boolean;
  readonly enableQuantizationCheck?: boolean;
  readonly contextProfile?: "standard" | "extended" | "ultra" | "extreme";
  readonly contextDepths: readonly number[];
  readonly batchConsistencyRuns: number;
  readonly seed?: number;
  readonly registry: FingerprintProfileRegistry;
  readonly sequenceBank?: SequenceDetectorBank;
  readonly dataDir?: string;
  readonly signal?: AbortSignal;
  readonly onUsage?: (usage: UsageMetrics) => void;
  readonly onLayerProgress?: (info: {
    readonly stepIndex: number;
    readonly totalSteps: number;
    readonly evidence: FingerprintLayerEvidence;
    readonly durationMs: number;
  }) => void;
  readonly getWireIds?: () => string[];
  readonly requester?: (req: NormalizedRequest) => Promise<NormalizedResponse>;
  readonly maxJsdSameModel?: number;
  readonly minContextLinearityR2?: number;
}

export interface FingerprintLayerContext {
  readonly options: FingerprintRunOptions;
  readonly claimedProfile: ModelFingerprintProfile | undefined;
  readonly flags: string[];
  readonly send: (req: NormalizedRequest) => Promise<NormalizedResponse>;
  readonly snapWires: () => string[];
}

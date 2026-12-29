import {
  FingerprintProfileRegistry,
  analyzeBlindTestResponses,
  analyzeWithActiveRuntime,
  calibrateModelProfile,
  createBlindTestPacket,
  enrollModelIntoDetectorBank,
  generateLocalShellCommand,
  generateSequenceChallengeSet,
  getDetectorBankStatus,
  loadActiveDetectorRuntime,
  runStandaloneSequenceDetector,
  syncDetectorBank,
  type CalibrationProgressEvent,
} from "@llmcheck/fingerprint";
import {
  executeRawProtocolRequest,
  getPricingCatalogVersion,
  listLocalTokenizers,
  resolveTokenizersDir,
  syncHfTokenizers,
} from "@llmcheck/protocols";
import type {
  BlindTestAnalysis,
  BlindTestPacket,
  BlindTestSubmit,
  CalibrateInput,
  DetectorBankStatus,
  DetectorEnrollInput,
  DetectorSyncInput,
  LocalShellCommandInput,
  LocalShellCommandOutput,
  ModelFingerprintProfile,
  ProfileBundle,
  ProtocolId,
  SequenceAnalyzeInput,
  SequenceChallengeRequest,
  SequenceChallengeSet,
  SequenceDetectorAnalysis,
} from "@llmcheck/spec";
import { redactUnknownValue, validateOutboundUrl } from "@llmcheck/wire-proxy";
import type { RelayStore } from "../storage/interfaces.ts";
import {
  CalibrationJobManager,
  type CalibrationJobRecord,
  type CalibrationJobStreamEvent,
} from "./calibration-job-manager.ts";
import type { ProxySessionManager } from "./proxy-session.ts";

export interface DetectorCheckParams {
  readonly targetName?: string;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly protocol: ProtocolId;
  readonly claimedModel: string;
  readonly sequenceProtocol?: "adaptive128-v2" | "multilingual-random-v1";
  readonly mode?: "standard" | "precision";
  readonly includeAbilityQuickCheck?: boolean;
  readonly seed?: number;
}

export interface DetectorServiceOptions {
  readonly store: Pick<
    RelayStore,
    "dataDir" | "saveFingerprintProfile" | "saveFingerprintProfilesBatch"
  >;
  readonly fingerprintRegistry: FingerprintProfileRegistry;
  readonly proxySession: ProxySessionManager;
  readonly allowEnvRefs: boolean;
}

export class DetectorService {
  private readonly store: DetectorServiceOptions["store"];
  readonly fingerprintRegistry: FingerprintProfileRegistry;
  private readonly proxySession: ProxySessionManager;
  private readonly allowEnvRefs: boolean;
  private readonly calibrationJobs: CalibrationJobManager;

  constructor(options: DetectorServiceOptions) {
    this.store = options.store;
    this.fingerprintRegistry = options.fingerprintRegistry;
    this.proxySession = options.proxySession;
    this.allowEnvRefs = options.allowEnvRefs;
    this.calibrationJobs = new CalibrationJobManager(options.store.dataDir);
  }

  async dispose(): Promise<void> {
    await this.calibrationJobs.dispose();
  }

  // -------------------- Fingerprint v2 --------------------

  listFingerprintProfiles(): ModelFingerprintProfile[] {
    return this.fingerprintRegistry.list();
  }

  exportFingerprintProfiles(opts?: { customOnly?: boolean }): ProfileBundle {
    return this.fingerprintRegistry.exportBundle(opts);
  }

  importFingerprintProfiles(
    raw: unknown,
    opts?: { allowOverwriteBuiltins?: boolean },
  ): {
    imported: number;
    skippedBuiltins: string[];
    profiles: ModelFingerprintProfile[];
  } {
    const res = this.fingerprintRegistry.importBundle(raw, opts);
    if (res.profiles.length > 0) {
      this.store.saveFingerprintProfilesBatch(res.profiles);
    }
    return res;
  }

  createBlindTestPacket(sessionId?: string): BlindTestPacket {
    return createBlindTestPacket(sessionId);
  }

  analyzeBlindTest(submit: BlindTestSubmit): BlindTestAnalysis {
    return analyzeBlindTestResponses(submit, this.fingerprintRegistry);
  }

  async calibrateFingerprint(
    input: CalibrateInput,
    opts?: {
      allowEnvRefs?: boolean;
      signal?: AbortSignal;
      onProgress?: (event: CalibrationProgressEvent) => void;
      reserveSlot?: boolean;
    },
  ): Promise<ModelFingerprintProfile> {
    return this.proxySession.withEphemeralRoute(
      {
        runIdPrefix: "cal",
        caseId: "fingerprint.calibrate",
        protocol: input.protocol,
        connection: {
          targetName: input.targetName,
          baseUrl: input.baseUrl,
          apiKey: input.apiKey,
        },
        resolveOptions: {
          allowEnvRefs: opts?.allowEnvRefs ?? this.allowEnvRefs,
          allowAnonymousFallback: false,
          missingCredentialsMessage:
            "Calibration requires targetName or both baseUrl and apiKey",
        },
        reserveSlot: opts?.reserveSlot,
        signal: opts?.signal,
      },
      async ({ proxyBaseUrl, conn, knownSecrets }) => {
        const rawProfile = await calibrateModelProfile({
          baseUrl: proxyBaseUrl,
          apiKey: conn.apiKey,
          protocol: input.protocol,
          authScheme: conn.authOverrides[input.protocol],
          modelId: input.modelId,
          family: input.family,
          samplesPerCell: input.samplesPerCell,
          cells: input.cells,
          includeLogprobs: input.includeLogprobs,
          includeBehavioral: input.includeBehavioral,
          includeQuantization: input.includeQuantization,
          signal: opts?.signal,
          onProgress: opts?.onProgress,
        });
        if (opts?.signal?.aborted) {
          throw new Error("Calibration cancelled");
        }
        const profile = redactUnknownValue(rawProfile, knownSecrets);
        this.store.saveFingerprintProfile(profile);
        this.fingerprintRegistry.upsert(profile);
        return profile;
      },
    );
  }

  startCalibrationJob(
    input: CalibrateInput,
    opts?: { allowEnvRefs?: boolean },
  ): CalibrationJobRecord {
    // Reserve concurrency slot synchronously so callers get immediate HTTP 429
    // instead of 202 Accepted followed by an asynchronous slot-exhaustion failure.
    this.proxySession.tryReserveSlot();
    try {
      return this.calibrationJobs.startJob(
        {
          modelId: input.modelId,
          family: input.family,
          protocol: input.protocol,
          targetName: input.targetName,
          baseUrl: input.baseUrl,
        },
        async (signal, onProgress) => {
          try {
            return await this.calibrateFingerprint(input, {
              allowEnvRefs: opts?.allowEnvRefs ?? this.allowEnvRefs,
              signal,
              onProgress,
              reserveSlot: false,
            });
          } finally {
            this.proxySession.releaseSlot();
          }
        },
      );
    } catch (err) {
      this.proxySession.releaseSlot();
      throw err;
    }
  }

  listCalibrationJobs(): CalibrationJobRecord[] {
    return this.calibrationJobs.listJobs();
  }

  getCalibrationJob(id: string): CalibrationJobRecord | undefined {
    return this.calibrationJobs.getJob(id);
  }

  subscribeCalibrationJob(
    id: string,
    listener: (ev: CalibrationJobStreamEvent) => void,
  ): (() => void) | null {
    return this.calibrationJobs.subscribe(id, listener);
  }

  cancelCalibrationJob(id: string): CalibrationJobRecord | undefined {
    return this.calibrationJobs.cancelJob(id);
  }

  deleteCalibrationJob(id: string): boolean {
    return this.calibrationJobs.deleteJob(id);
  }

  clearCalibrationJobs(): number {
    return this.calibrationJobs.clearHistory();
  }

  // -------------------- Detector v3 --------------------

  getDetectorBankStatus(): DetectorBankStatus {
    return getDetectorBankStatus(this.store.dataDir);
  }

  async createSequenceChallenge(
    req?: SequenceChallengeRequest,
  ): Promise<SequenceChallengeSet> {
    return generateSequenceChallengeSet({
      protocol: req?.protocol,
      seed: req?.seed,
    });
  }

  analyzeSequenceDetector(
    input: SequenceAnalyzeInput,
  ): SequenceDetectorAnalysis {
    const runtime = loadActiveDetectorRuntime(this.store.dataDir);
    return analyzeWithActiveRuntime(input, runtime);
  }

  generateLocalShellCommand(
    input: LocalShellCommandInput,
  ): LocalShellCommandOutput {
    return generateLocalShellCommand(input);
  }

  async runDetectorCheck(
    params: DetectorCheckParams,
    opts?: { allowEnvRefs?: boolean; signal?: AbortSignal },
  ): Promise<SequenceDetectorAnalysis> {
    return this.proxySession.withEphemeralRoute(
      {
        runIdPrefix: "det",
        caseId: "detector.check",
        protocol: params.protocol,
        connection: {
          targetName: params.targetName,
          baseUrl: params.baseUrl,
          apiKey: params.apiKey,
        },
        resolveOptions: {
          allowEnvRefs: opts?.allowEnvRefs ?? this.allowEnvRefs,
        },
        signal: opts?.signal,
      },
      async ({ proxyBaseUrl, conn, knownSecrets }) => {
        const analysis = await runStandaloneSequenceDetector({
          baseUrl: proxyBaseUrl,
          apiKey: conn.apiKey,
          protocol: params.protocol,
          authScheme: conn.authOverrides[params.protocol],
          claimedModel: params.claimedModel,
          sequenceProtocol: params.sequenceProtocol,
          mode: params.mode ?? "standard",
          includeAbilityQuickCheck: params.includeAbilityQuickCheck,
          seed: params.seed,
          dataDir: this.store.dataDir,
          signal: opts?.signal,
        });
        return redactUnknownValue(analysis, knownSecrets);
      },
    );
  }

  async enrollDetectorModel(
    input: DetectorEnrollInput,
    opts?: { allowEnvRefs?: boolean; signal?: AbortSignal },
  ): Promise<{
    enrolledSamples: number;
    rejectedSamples: number;
    bankStatus: DetectorBankStatus;
  }> {
    return this.proxySession.withEphemeralRoute(
      {
        runIdPrefix: "enr",
        caseId: "detector.enroll",
        protocol: input.protocol,
        connection: {
          targetName: input.targetName,
          baseUrl: input.baseUrl,
          apiKey: input.apiKey,
        },
        resolveOptions: {
          allowEnvRefs: opts?.allowEnvRefs ?? this.allowEnvRefs,
        },
        signal: opts?.signal,
      },
      async ({ proxyBaseUrl, conn }) => {
        const res = await enrollModelIntoDetectorBank({
          dataDir: this.store.dataDir,
          protocol: input.protocol,
          modelId: input.modelId,
          displayName: input.displayName,
          family: input.family,
          familyName: input.familyName,
          samples: input.samples,
          sequenceProtocol: input.sequenceProtocol,
          signal: opts?.signal,
          send: (req) =>
            executeRawProtocolRequest(
              proxyBaseUrl,
              conn.apiKey,
              {
                ...req,
                authScheme:
                  req.authScheme ?? conn.authOverrides[input.protocol],
              },
              { signal: opts?.signal, timeoutMs: 60_000 },
            ),
        });
        return {
          enrolledSamples: res.enrolledSamples,
          rejectedSamples: res.rejectedSamples,
          bankStatus: getDetectorBankStatus(this.store.dataDir),
        };
      },
    );
  }

  async syncDetectorBank(
    input?: DetectorSyncInput,
    opts?: { fetcher?: typeof fetch; signal?: AbortSignal },
  ): Promise<{
    version: string;
    sha256: string;
    modelCount: number;
    savedPath: string;
    tokenizerBankSynced?: boolean;
    bankStatus: DetectorBankStatus;
  }> {
    const validateUrl = (u: string) =>
      validateOutboundUrl(u, {
        blockPrivateNetwork: this.proxySession.blockPrivateNetwork,
      });
    if (input?.manifestUrl) {
      await validateUrl(input.manifestUrl);
    }
    const res = await syncDetectorBank({
      manifestUrl: input?.manifestUrl,
      dataDir: this.store.dataDir,
      fetcher: opts?.fetcher,
      validateUrl,
      signal: opts?.signal,
    });
    return {
      ...res,
      bankStatus: getDetectorBankStatus(this.store.dataDir),
    };
  }

  // -------------------- Tokenizers --------------------

  listTokenizers() {
    const dir = resolveTokenizersDir();
    return {
      pricingCatalogVersion: getPricingCatalogVersion(),
      builtinExact: ["o200k_base", "cl100k_base"],
      hfTokenizers: listLocalTokenizers(dir),
    };
  }

  async syncTokenizers(params?: {
    slugs?: readonly string[];
    mirrorBaseUrl?: string;
    fetcher?: typeof fetch;
    signal?: AbortSignal;
  }) {
    const validateUrl = (u: string) =>
      validateOutboundUrl(u, {
        blockPrivateNetwork: this.proxySession.blockPrivateNetwork,
      });
    if (params?.mirrorBaseUrl) {
      await validateUrl(params.mirrorBaseUrl);
    }
    return syncHfTokenizers({
      slugs: params?.slugs,
      mirrorBaseUrl: params?.mirrorBaseUrl,
      dir: resolveTokenizersDir(),
      fetcher: params?.fetcher,
      validateUrl,
      signal: params?.signal,
    });
  }
}

import type {
  CalibrateInput,
  DetectorBankStatus,
  DetectorCheckInput,
  DetectorEnrollInput,
  DetectorSyncInput,
  LocalShellCommandInput,
  LocalShellCommandOutput,
  ModelFingerprintProfile,
  ProfileBundle,
  SequenceAnalyzeInput,
  SequenceChallengeProtocol,
  SequenceChallengeSet,
  SequenceDetectorAnalysis,
} from "@llmcheck/spec";
import { reqJson } from "./client.ts";

export type DetectorCheckRequest = Omit<
  DetectorCheckInput,
  "mode" | "includeAbilityQuickCheck"
> &
  Partial<Pick<DetectorCheckInput, "mode" | "includeAbilityQuickCheck">>;

export type DetectorSyncRequest = Partial<DetectorSyncInput>;

export interface DetectorEnrollResponse {
  enrolledSamples: number;
  rejectedSamples: number;
  bankStatus: DetectorBankStatus;
}

export interface DetectorSyncResponse {
  version: string;
  sha256: string;
  modelCount: number;
  savedPath: string;
  tokenizerBankSynced?: boolean;
  bankStatus: DetectorBankStatus;
}

export const detectorApi = {
  listFingerprints: (signal?: AbortSignal) =>
    reqJson<{ profiles: ModelFingerprintProfile[] }>(
      "/api/fingerprints",
      signal ? { signal } : undefined,
    ),

  exportFingerprints: (customOnly = false, signal?: AbortSignal) =>
    reqJson<ProfileBundle>(
      `/api/fingerprints/export${customOnly ? "?customOnly=true" : ""}`,
      signal ? { signal } : undefined,
    ),

  importFingerprints: (bundle: ProfileBundle, signal?: AbortSignal) =>
    reqJson<{ imported: number; profiles: ModelFingerprintProfile[] }>(
      "/api/fingerprints/import",
      {
        method: "POST",
        body: JSON.stringify(bundle),
        ...(signal ? { signal } : {}),
      },
    ),

  calibrateFingerprint: (input: CalibrateInput, signal?: AbortSignal) =>
    reqJson<{ profile: ModelFingerprintProfile }>(
      "/api/fingerprints/calibrate",
      {
        method: "POST",
        body: JSON.stringify(input),
        ...(signal ? { signal } : {}),
      },
    ),

  detectorStatus: (signal?: AbortSignal) =>
    reqJson<{ status: DetectorBankStatus }>(
      "/api/detector/status",
      signal ? { signal } : undefined,
    ),

  detectorChallenge: (
    protocol: SequenceChallengeProtocol,
    seed?: string,
    signal?: AbortSignal,
  ) =>
    reqJson<{ challenge: SequenceChallengeSet }>("/api/detector/challenge", {
      method: "POST",
      body: JSON.stringify({ protocol, ...(seed ? { seed } : {}) }),
      ...(signal ? { signal } : {}),
    }),

  detectorAnalyze: (input: SequenceAnalyzeInput, signal?: AbortSignal) =>
    reqJson<{ analysis: SequenceDetectorAnalysis }>("/api/detector/analyze", {
      method: "POST",
      body: JSON.stringify(input),
      ...(signal ? { signal } : {}),
    }),

  detectorShellCommand: (input: LocalShellCommandInput, signal?: AbortSignal) =>
    reqJson<{ command: LocalShellCommandOutput }>(
      "/api/detector/shell-command",
      {
        method: "POST",
        body: JSON.stringify(input),
        ...(signal ? { signal } : {}),
      },
    ),

  detectorCheck: (input: DetectorCheckRequest, signal?: AbortSignal) =>
    reqJson<{ analysis: SequenceDetectorAnalysis }>("/api/detector/check", {
      method: "POST",
      body: JSON.stringify(input),
      ...(signal ? { signal } : {}),
    }),

  detectorEnroll: (input: DetectorEnrollInput, signal?: AbortSignal) =>
    reqJson<DetectorEnrollResponse>("/api/detector/enroll", {
      method: "POST",
      body: JSON.stringify(input),
      ...(signal ? { signal } : {}),
    }),

  detectorSync: (input?: DetectorSyncRequest, signal?: AbortSignal) =>
    reqJson<DetectorSyncResponse>("/api/detector/sync", {
      method: "POST",
      body: JSON.stringify(input ?? {}),
      ...(signal ? { signal } : {}),
    }),
};

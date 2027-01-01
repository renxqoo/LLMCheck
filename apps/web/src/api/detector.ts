import type {
  CalibrateInput,
  DetectorBankStatus,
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
import {
  streamError,
  subscribeEvents,
  type SubscribeRunEventsOptions,
} from "./sse.ts";

export type CalibrationStageId =
  | "single_token"
  | "tokenizer"
  | "logprobs"
  | "behavioral"
  | "quantization"
  | "crypto_signature";

export interface CalibrationProgressEvent {
  readonly stage: CalibrationStageId;
  readonly stageIndex: number;
  readonly totalStages: number;
  readonly status: "running" | "completed" | "skipped";
  readonly completedProbes: number;
  readonly totalProbes: number;
  readonly okProbes: number;
  readonly failedProbes: number;
  readonly message: string;
  readonly lastStatusCode?: number;
  readonly lastDurationMs?: number;
}

export interface CalibrationJobStageState {
  readonly stage: CalibrationStageId;
  readonly status: "pending" | "running" | "completed" | "skipped";
  readonly message: string;
}

export interface CalibrationJobRecord {
  readonly id: string;
  readonly modelId: string;
  readonly family: string;
  readonly protocol: CalibrateInput["protocol"];
  readonly endpointLabel: string;
  readonly status: "running" | "completed" | "cancelled" | "failed";
  readonly createdAt: string;
  readonly startedAt: string;
  readonly finishedAt?: string;
  readonly durationMs: number;
  readonly completedProbes: number;
  readonly totalProbes: number;
  readonly okProbes: number;
  readonly failedProbes: number;
  readonly lastStatusCode?: number;
  readonly lastDurationMs?: number;
  readonly stages: readonly CalibrationJobStageState[];
  readonly signals: readonly string[];
  readonly errorMessage?: string;
}

export type CalibrationJobStreamEvent =
  | { readonly type: "snapshot"; readonly job: CalibrationJobRecord }
  | {
      readonly type: "progress";
      readonly job: CalibrationJobRecord;
      readonly progress: CalibrationProgressEvent;
    }
  | {
      readonly type: "completed";
      readonly job: CalibrationJobRecord;
      readonly profile?: ModelFingerprintProfile;
    }
  | { readonly type: "cancelled"; readonly job: CalibrationJobRecord }
  | {
      readonly type: "error";
      readonly job: CalibrationJobRecord;
      readonly message: string;
    };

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

  listCalibrationJobs: (signal?: AbortSignal) =>
    reqJson<{ jobs: CalibrationJobRecord[] }>(
      "/api/fingerprints/calibrations",
      signal ? { signal } : undefined,
    ),

  startCalibrationJob: (input: CalibrateInput, signal?: AbortSignal) =>
    reqJson<{ job: CalibrationJobRecord }>(
      "/api/fingerprints/calibrations?wait=1",
      {
        method: "POST",
        body: JSON.stringify(input),
        ...(signal ? { signal } : {}),
      },
    ),

  cancelCalibrationJob: (id: string) =>
    reqJson<{ job: CalibrationJobRecord }>(
      `/api/fingerprints/calibrations/${encodeURIComponent(id)}/cancel`,
      { method: "POST" },
    ),

  deleteCalibrationJob: (id: string) =>
    reqJson<{ deleted: boolean }>(
      `/api/fingerprints/calibrations/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    ),

  clearCalibrationJobs: () =>
    reqJson<{ removed: number }>("/api/fingerprints/calibrations", {
      method: "DELETE",
    }),

  subscribeCalibrationJob: (
    ids: string,
    onEvent: (ev: CalibrationJobStreamEvent) => void,
    onClose?: () => void,
    onError?: (err: Error, jobId?: string) => void,
    options?: SubscribeRunEventsOptions,
  ) => {
    const jobIds = new Set(ids.split(","));
    const pending = new Map([...jobIds].map((id) => [id, 0]));
    return subscribeEvents(
      `/api/fingerprints/calibrations/${[...jobIds].map(encodeURIComponent).join(",")}/events`,
      (frame) => {
        let ev: CalibrationJobStreamEvent;
        try {
          ev = JSON.parse(frame.data) as CalibrationJobStreamEvent;
        } catch (err) {
          if (frame.event === "error") throw streamError(frame.data);
          throw err;
        }
        if (frame.event === "error" && !ev?.job) {
          const error = streamError(frame.data);
          const id = (ev as { jobId?: string })?.jobId;
          if (!id || !jobIds.has(id) || error.status !== 404) throw error;
          if (pending.delete(id)) onError?.(error, id);
          return pending.size ? undefined : "done";
        }
        const id = ev.job?.id;
        if (!jobIds.has(id)) throw new Error("Invalid calibration event");
        // Reconnection replays all snapshots, including previously finished jobs.
        const completedProbes = pending.get(id);
        if (completedProbes === undefined) return;
        onEvent(ev);
        if (
          ev.type === "completed" ||
          ev.type === "cancelled" ||
          ev.type === "error"
        ) {
          pending.delete(id);
          return pending.size ? "progress" : "done";
        }
        if (
          Number.isSafeInteger(ev.job.completedProbes) &&
          ev.job.completedProbes > completedProbes
        ) {
          pending.set(id, ev.job.completedProbes);
          return "progress";
        }
      },
      onClose,
      onError,
      options,
    );
  },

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

  detectorSync: (input?: DetectorSyncRequest, signal?: AbortSignal) =>
    reqJson<DetectorSyncResponse>("/api/detector/sync", {
      method: "POST",
      body: JSON.stringify(input ?? {}),
      ...(signal ? { signal } : {}),
    }),
};

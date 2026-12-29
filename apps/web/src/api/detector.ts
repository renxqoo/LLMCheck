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
import { ApiError, authHeaders, reqJson } from "./client.ts";
import { parseSseErrorData, parseSseFrameBlock } from "./sse.ts";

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

export interface CalibrationStreamStats {
  readonly durationMs: number;
  readonly totalProbes: number;
  readonly completedProbes: number;
  readonly okProbes: number;
  readonly failedProbes: number;
}

export interface CalibrationStreamCompleted {
  readonly profile: ModelFingerprintProfile;
  readonly stats: CalibrationStreamStats;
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

  listCalibrationJobs: (signal?: AbortSignal) =>
    reqJson<{ jobs: CalibrationJobRecord[] }>(
      "/api/fingerprints/calibrations",
      signal ? { signal } : undefined,
    ),

  startCalibrationJob: (input: CalibrateInput, signal?: AbortSignal) =>
    reqJson<{ job: CalibrationJobRecord }>("/api/fingerprints/calibrations", {
      method: "POST",
      body: JSON.stringify(input),
      ...(signal ? { signal } : {}),
    }),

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
    id: string,
    onEvent: (ev: CalibrationJobStreamEvent) => void,
    onClose?: () => void,
    onError?: (err: Error) => void,
  ): (() => void) => {
    const ac = new AbortController();
    let closed = false;

    void (async () => {
      try {
        const resp = await fetch(
          `/api/fingerprints/calibrations/${encodeURIComponent(id)}/events`,
          {
            method: "GET",
            headers: authHeaders({ accept: "text/event-stream" }),
            signal: ac.signal,
          },
        );
        if (!resp.ok || !resp.body) {
          throw new ApiError(
            `Calibration stream failed (${resp.status})`,
            resp.status,
          );
        }
        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        const processBlock = (rawBlock: string) => {
          const frame = parseSseFrameBlock(rawBlock);
          if (!frame) return;
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(frame.data) as Record<string, unknown>;
          } catch {
            if (frame.event === "error") {
              const errInfo = parseSseErrorData(frame.data);
              closed = true;
              onError?.(
                new ApiError(
                  errInfo.message,
                  errInfo.code === "CALIBRATION_NOT_FOUND" ? 404 : 500,
                  { code: errInfo.code },
                ),
              );
              ac.abort();
            }
            return;
          }
          if (
            frame.event === "error" &&
            (typeof parsed.type !== "string" || !parsed.job)
          ) {
            const code =
              typeof parsed.code === "string" ? parsed.code : undefined;
            const msg =
              typeof parsed.message === "string" && parsed.message.trim()
                ? parsed.message
                : "Calibration stream error";
            closed = true;
            onError?.(
              new ApiError(msg, code === "CALIBRATION_NOT_FOUND" ? 404 : 500, {
                code,
              }),
            );
            ac.abort();
            return;
          }
          onEvent(parsed as unknown as CalibrationJobStreamEvent);
        };

        try {
          while (!ac.signal.aborted) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const blocks = buffer.split(/\r?\n\r?\n/);
            buffer = blocks.pop() ?? "";
            for (const block of blocks) {
              processBlock(block);
              if (ac.signal.aborted) break;
            }
          }
          buffer += decoder.decode();
          if (buffer.trim() && !ac.signal.aborted) processBlock(buffer);
        } finally {
          reader.releaseLock();
        }
        if (!closed && !ac.signal.aborted) {
          closed = true;
          onClose?.();
        }
      } catch (err) {
        if (ac.signal.aborted || closed) return;
        closed = true;
        onError?.(err instanceof Error ? err : new Error(String(err)));
      }
    })();

    return () => {
      closed = true;
      ac.abort();
    };
  },

  calibrateFingerprint: (input: CalibrateInput, signal?: AbortSignal) =>
    reqJson<{ profile: ModelFingerprintProfile }>(
      "/api/fingerprints/calibrate",
      {
        method: "POST",
        body: JSON.stringify(input),
        ...(signal ? { signal } : {}),
      },
    ),

  calibrateFingerprintStream: async (
    input: CalibrateInput,
    opts?: {
      onProgress?: (event: CalibrationProgressEvent) => void;
      signal?: AbortSignal;
    },
  ): Promise<CalibrationStreamCompleted> => {
    const headers = authHeaders({
      "content-type": "application/json",
      accept: "text/event-stream",
    });
    const resp = await fetch("/api/fingerprints/calibrate/stream", {
      method: "POST",
      headers,
      body: JSON.stringify(input),
      signal: opts?.signal,
    });
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      let msg = `Request failed (${resp.status})`;
      let code: string | undefined;
      try {
        const parsed = JSON.parse(text) as {
          error?: { code?: string; message?: string };
        };
        if (parsed.error?.message) msg = parsed.error.message;
        code = parsed.error?.code;
      } catch {
        if (text.trim()) msg = `${msg}: ${text.trim().slice(0, 140)}`;
      }
      throw new ApiError(msg, resp.status, { code });
    }
    if (!resp.body) {
      throw new ApiError("Streaming response body unavailable", 500);
    }

    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let completed: CalibrationStreamCompleted | null = null;
    let streamError: ApiError | null = null;

    const processBlock = (rawBlock: string) => {
      const frame = parseSseFrameBlock(rawBlock);
      if (!frame) return;
      const eventName = frame.event ?? "message";
      const payload = JSON.parse(frame.data) as Record<string, unknown>;
      if (eventName === "progress") {
        opts?.onProgress?.(payload as unknown as CalibrationProgressEvent);
      } else if (eventName === "completed") {
        completed = payload as unknown as CalibrationStreamCompleted;
      } else if (eventName === "error") {
        const msg =
          typeof payload.message === "string"
            ? payload.message
            : "Calibration failed";
        const code =
          typeof payload.code === "string" ? payload.code : undefined;
        streamError = new ApiError(msg, 500, { code });
      }
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const blocks = buffer.split(/\r?\n\r?\n/);
        buffer = blocks.pop() ?? "";
        for (const block of blocks) {
          processBlock(block);
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) processBlock(buffer);
    } finally {
      reader.releaseLock();
    }

    if (streamError) throw streamError;
    if (!completed) {
      throw new ApiError("Calibration stream closed before completion", 500);
    }
    return completed;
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

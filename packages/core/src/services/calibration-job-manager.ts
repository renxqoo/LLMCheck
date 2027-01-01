import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
  CalibrationProgressEvent,
  CalibrationStageId,
} from "@llmcheck/fingerprint";
import type { ModelFingerprintProfile, ProtocolId } from "@llmcheck/spec";

export interface CalibrationJobStageState {
  readonly stage: CalibrationStageId;
  readonly status: "pending" | "running" | "completed" | "skipped";
  readonly message: string;
}

export interface CalibrationJobRecord {
  readonly id: string;
  readonly modelId: string;
  readonly family: string;
  readonly protocol: ProtocolId;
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
  | {
      readonly type: "cancelled";
      readonly job: CalibrationJobRecord;
    }
  | {
      readonly type: "error";
      readonly job: CalibrationJobRecord;
      readonly message: string;
    };

const ALL_STAGES: readonly CalibrationStageId[] = [
  "single_token",
  "tokenizer",
  "logprobs",
  "behavioral",
  "quantization",
  "crypto_signature",
];
const MAX_STORED_JOBS = 40;
// The UI reconnects its shared stream as the set of running jobs changes.
// Allow time for the reconnect backoff even when a whole batch finishes at once.
const REPLAY_WINDOW_MS = 30_000;

function createInitialStages(): CalibrationJobStageState[] {
  return ALL_STAGES.map((stage) => ({
    stage,
    status: "pending",
    message: "",
  }));
}

function extractSignals(profile: ModelFingerprintProfile): string[] {
  const signals: string[] = [];
  if (
    profile.singleTokenCells &&
    Object.keys(profile.singleTokenCells).length > 0
  ) {
    signals.push("1TOK");
  }
  if (profile.logprobPriors) signals.push("LP");
  if (profile.tokenizerDeltaVector) signals.push("12D");
  else if (profile.tokenizerVector) signals.push("3D");
  if (profile.behavioralFeatures) signals.push("BHV");
  if (profile.quantizationBaseline) signals.push("QNT");
  if (profile.supportsCryptoSignature) signals.push("SIG");
  return signals;
}

export function formatCalibrationEndpointLabel(
  targetName?: string,
  baseUrl?: string,
): string {
  if (targetName?.trim()) return targetName.trim();
  if (!baseUrl?.trim()) return "direct";
  try {
    const parsed = new URL(baseUrl.trim());
    return `${parsed.origin}${parsed.pathname === "/" ? "" : parsed.pathname}`;
  } catch {
    return baseUrl.trim().split("?")[0] || "direct";
  }
}

interface ActiveJobEntry {
  record: CalibrationJobRecord;
  readonly startedAtMs: number;
  readonly abortController: AbortController;
  readonly listeners: Set<(ev: CalibrationJobStreamEvent) => void>;
  runPromise: Promise<void>;
}

/**
 * Manages detached server-side calibration jobs that survive browser refreshes
 * and tab switches, persisting redacted job history under `${dataDir}/calibration-jobs.json`.
 */
export class CalibrationJobManager {
  private readonly historyFilePath: string | null;
  private readonly activeJobs = new Map<string, ActiveJobEntry>();
  private history: CalibrationJobRecord[] = [];
  private readonly replay = new Map<
    string,
    { job: CalibrationJobRecord; timer: ReturnType<typeof setTimeout> }
  >();
  private disposed = false;

  constructor(dataDir?: string) {
    this.historyFilePath =
      dataDir && dataDir !== ":memory:"
        ? join(dataDir, "calibration-jobs.json")
        : null;
    this.loadHistory();
  }

  private loadHistory(): void {
    if (!this.historyFilePath || !existsSync(this.historyFilePath)) return;
    try {
      const raw = JSON.parse(readFileSync(this.historyFilePath, "utf8"));
      if (!Array.isArray(raw)) return;
      let dirty = false;
      this.history = raw
        .filter(
          (x): x is CalibrationJobRecord =>
            Boolean(x) &&
            typeof x === "object" &&
            typeof x.id === "string" &&
            typeof x.modelId === "string",
        )
        .map((job) => {
          if (job.status === "running") {
            dirty = true;
            return {
              ...job,
              status: "cancelled" as const,
              finishedAt: job.finishedAt ?? new Date().toISOString(),
              errorMessage: "Interrupted by server restart",
            };
          }
          return job;
        })
        .slice(0, MAX_STORED_JOBS);
      if (dirty) this.saveHistory();
    } catch {
      this.history = [];
    }
  }

  private saveHistory(): void {
    if (!this.historyFilePath || this.disposed) return;
    try {
      mkdirSync(dirname(this.historyFilePath), { recursive: true });
      const combined = this.listJobs().slice(0, MAX_STORED_JOBS);
      writeFileSync(
        this.historyFilePath,
        JSON.stringify(combined, null, 2),
        "utf8",
      );
    } catch {
      // non-fatal persistence failure (e.g. read-only test dir)
    }
  }

  private finish(record: CalibrationJobRecord): void {
    this.activeJobs.delete(record.id);
    this.history.unshift(record);
    if (this.history.length > MAX_STORED_JOBS) {
      const oldest = this.history.pop()!;
      const remaining =
        Date.parse(oldest.finishedAt ?? oldest.createdAt) +
        REPLAY_WINDOW_MS -
        Date.now();
      if (!this.disposed && remaining > 0) {
        const { id } = oldest;
        const timer = setTimeout(() => this.replay.delete(id), remaining);
        timer.unref();
        this.replay.set(id, { job: oldest, timer });
      }
    }
    this.saveHistory();
  }

  private clearReplay() {
    for (const { timer } of this.replay.values()) clearTimeout(timer);
    this.replay.clear();
  }

  listJobs(): CalibrationJobRecord[] {
    const active = Array.from(this.activeJobs.values()).map((e) => ({
      ...e.record,
      durationMs: Math.max(0, Math.round(performance.now() - e.startedAtMs)),
    }));
    const activeIds = new Set(active.map((j) => j.id));
    const merged = [
      ...active,
      ...this.history.filter((j) => !activeIds.has(j.id)),
    ];
    return merged.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  getJob(id: string): CalibrationJobRecord | undefined {
    const active = this.activeJobs.get(id);
    if (active) {
      return {
        ...active.record,
        durationMs: Math.max(
          0,
          Math.round(performance.now() - active.startedAtMs),
        ),
      };
    }
    return this.replay.get(id)?.job ?? this.history.find((j) => j.id === id);
  }

  startJob(
    meta: {
      readonly modelId: string;
      readonly family: string;
      readonly protocol: ProtocolId;
      readonly targetName?: string;
      readonly baseUrl?: string;
    },
    runner: (
      signal: AbortSignal,
      onProgress: (ev: CalibrationProgressEvent) => void,
    ) => Promise<ModelFingerprintProfile>,
  ): CalibrationJobRecord {
    const nowIso = new Date().toISOString();
    const id = `cal_${randomUUID().slice(0, 10)}`;
    const record: CalibrationJobRecord = {
      id,
      modelId: meta.modelId,
      family: meta.family,
      protocol: meta.protocol,
      endpointLabel: formatCalibrationEndpointLabel(
        meta.targetName,
        meta.baseUrl,
      ),
      status: "running",
      createdAt: nowIso,
      startedAt: nowIso,
      durationMs: 0,
      completedProbes: 0,
      totalProbes: 0,
      okProbes: 0,
      failedProbes: 0,
      stages: createInitialStages(),
      signals: [],
    };
    const entry: ActiveJobEntry = {
      record,
      startedAtMs: performance.now(),
      abortController: new AbortController(),
      listeners: new Set(),
      runPromise: Promise.resolve(),
    };
    this.activeJobs.set(id, entry);
    this.saveHistory();

    const broadcast = (ev: CalibrationJobStreamEvent) => {
      for (const listener of entry.listeners) {
        try {
          listener(ev);
        } catch {
          // ignore listener errors
        }
      }
    };

    const onProgress = (progress: CalibrationProgressEvent) => {
      if (entry.abortController.signal.aborted || this.disposed) return;
      const nextStages = entry.record.stages.map((s) =>
        s.stage === progress.stage
          ? {
              stage: s.stage,
              status: progress.status,
              message: progress.message,
            }
          : s,
      );
      entry.record = {
        ...entry.record,
        durationMs: Math.max(
          0,
          Math.round(performance.now() - entry.startedAtMs),
        ),
        completedProbes: progress.completedProbes,
        totalProbes: progress.totalProbes,
        okProbes: progress.okProbes,
        failedProbes: progress.failedProbes,
        lastStatusCode: progress.lastStatusCode,
        lastDurationMs: progress.lastDurationMs,
        stages: nextStages,
      };
      broadcast({ type: "progress", job: entry.record, progress });
    };

    entry.runPromise = (async () => {
      try {
        const profile = await runner(entry.abortController.signal, onProgress);
        if (entry.abortController.signal.aborted) {
          throw new Error("Calibration cancelled");
        }
        const finishedRecord: CalibrationJobRecord = {
          ...entry.record,
          modelId: profile.modelId,
          family: profile.family,
          status: "completed",
          finishedAt: new Date().toISOString(),
          durationMs: Math.max(
            0,
            Math.round(performance.now() - entry.startedAtMs),
          ),
          signals: extractSignals(profile),
        };
        this.finish(finishedRecord);
        broadcast({ type: "completed", job: finishedRecord, profile });
      } catch (err) {
        const cancelled = entry.abortController.signal.aborted;
        const message = cancelled
          ? "Calibration cancelled"
          : err instanceof Error
            ? err.message
            : String(err);
        const finishedRecord: CalibrationJobRecord = {
          ...entry.record,
          status: cancelled ? "cancelled" : "failed",
          finishedAt: new Date().toISOString(),
          durationMs: Math.max(
            0,
            Math.round(performance.now() - entry.startedAtMs),
          ),
          errorMessage: message,
        };
        this.finish(finishedRecord);
        if (cancelled) {
          broadcast({ type: "cancelled", job: finishedRecord });
        } else {
          broadcast({ type: "error", job: finishedRecord, message });
        }
      } finally {
        entry.listeners.clear();
      }
    })();

    return record;
  }

  subscribe(
    id: string,
    listener: (ev: CalibrationJobStreamEvent) => void,
  ): (() => void) | null {
    const active = this.activeJobs.get(id);
    if (active) {
      const snap: CalibrationJobRecord = {
        ...active.record,
        durationMs: Math.max(
          0,
          Math.round(performance.now() - active.startedAtMs),
        ),
      };
      listener({ type: "snapshot", job: snap });
      active.listeners.add(listener);
      return () => {
        active.listeners.delete(listener);
      };
    }

    const done = this.getJob(id);
    if (!done) return null;
    listener({ type: "snapshot", job: done });
    if (done.status === "completed") {
      listener({ type: "completed", job: done });
    } else if (done.status === "cancelled") {
      listener({ type: "cancelled", job: done });
    } else {
      listener({
        type: "error",
        job: done,
        message: done.errorMessage ?? "Calibration failed",
      });
    }
    return () => {
      // already finished
    };
  }

  cancelJob(id: string): CalibrationJobRecord | undefined {
    const active = this.activeJobs.get(id);
    if (!active) {
      return this.getJob(id);
    }
    if (!active.abortController.signal.aborted) {
      active.abortController.abort(new Error("Calibration cancelled"));
    }
    return {
      ...active.record,
      status: "cancelled",
      durationMs: Math.max(
        0,
        Math.round(performance.now() - active.startedAtMs),
      ),
    };
  }

  deleteJob(id: string): boolean {
    if (this.activeJobs.has(id)) return false;
    const recent = this.replay.get(id);
    if (recent) {
      clearTimeout(recent.timer);
      return this.replay.delete(id);
    }
    const before = this.history.length;
    this.history = this.history.filter((j) => j.id !== id);
    if (this.history.length !== before) {
      this.saveHistory();
      return true;
    }
    return false;
  }

  clearHistory(): number {
    const removed = this.history.length + this.replay.size;
    this.clearReplay();
    this.history = [];
    this.saveHistory();
    return removed;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.clearReplay();
    const entries = Array.from(this.activeJobs.values());
    for (const entry of entries) {
      if (!entry.abortController.signal.aborted) {
        entry.abortController.abort(new Error("Server shutting down"));
      }
      const cancelledRecord: CalibrationJobRecord = {
        ...entry.record,
        status: "cancelled",
        finishedAt: new Date().toISOString(),
        durationMs: Math.max(
          0,
          Math.round(performance.now() - entry.startedAtMs),
        ),
        errorMessage: "Server shutting down",
      };
      for (const listener of entry.listeners) {
        try {
          listener({ type: "cancelled", job: cancelledRecord });
        } catch {
          // ignore listener errors
        }
      }
      entry.listeners.clear();
    }
    await Promise.allSettled(entries.map((e) => e.runPromise));
    this.activeJobs.clear();
  }
}

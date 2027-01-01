import { randomUUID } from "node:crypto";
import type { DriverAvailability } from "@llmcheck/drivers";
import {
  ChannelCheckSchema,
  forEachConcurrent,
  LLMCheckError,
  MAX_CONCURRENCY,
  type ChannelCheckInput,
  type ChannelCheckLevel,
  type ChannelReport,
  type ChannelReportStatus,
  type CheckSample,
  type PlannedRun,
  type RunDetail,
  type RunRequest,
  type TargetSummary,
  type TestSetRecord,
} from "@llmcheck/spec";
import {
  channelPlan,
  rankChannels,
  recordCheck,
} from "./channel-check-scoring.ts";
import type { RunHandle } from "./run-orchestrator.ts";

export { channelPlan, rankChannels, recordCheck };

export interface ChannelCheckEnginePort {
  getRuntimeInfo?(): { maxConcurrentRuns: number };
  listTargets(): TargetSummary[];
  listDrivers(): Promise<DriverAvailability[]>;
  getTestSet(idOrName: string): Pick<TestSetRecord, "id" | "version"> | null;
  plan(input: RunRequest): Promise<PlannedRun>;
  startRun(
    input: RunRequest,
    opts?: { allowEnvRefs?: boolean },
  ): Promise<RunHandle>;
  getRun(runId: string): RunDetail | null;
}

export interface ChannelCheckPlanPreview {
  readonly runs: number;
  readonly cases: number;
  readonly budget: number;
}

export interface ChannelReportSummary {
  readonly id: string;
  readonly status: ChannelReportStatus;
  readonly createdAt: string;
  readonly level: ChannelCheckLevel;
  readonly testSetName?: string;
}

export interface ChannelCheckServiceOptions {
  readonly allowEnvRefs?: boolean;
  readonly maxConcurrentBatches?: number;
  readonly maxRetainedBatches?: number;
}

interface ActiveChannelBatch {
  readonly report: ChannelReport;
  readonly handles: Set<RunHandle>;
  readonly cancelled: ReturnType<typeof Promise.withResolvers<void>>;
  done: Promise<void>;
}

const DEFAULT_MAX_CONCURRENT_BATCHES = 2;
const DEFAULT_MAX_RETAINED_BATCHES = 32;

async function watchProgress(
  handle: RunHandle,
  sample: CheckSample,
): Promise<void> {
  let current = "";
  for await (const event of handle.events) {
    if (event.type === "case.started") {
      current = event.title;
      sample.progress = current;
    }
    if (event.type === "step.completed") {
      sample.progress = `${current} · ${event.stepIndex + 1}/${event.totalSteps} 轮`;
    }
    if (event.type === "budget.updated") {
      sample.usd = event.estimatedCostUsd;
    }
    if (event.type === "case.finished") {
      if (event.result.status === "passed" || event.result.status === "flaky") {
        sample.passed++;
      }
      if (event.result.status === "warning") sample.warnings++;
      if (event.result.status === "failed" || event.result.status === "error") {
        sample.failures++;
      }
    }
  }
}

export class ChannelCheckService {
  private readonly batches = new Map<string, ActiveChannelBatch>();
  private readonly allowEnvRefs: boolean;
  private readonly maxConcurrentBatches: number;
  private readonly maxRetainedBatches: number;
  private readonly maxConcurrentRuns: number;
  private readonly runningJobs = new Set<Promise<void>>();
  private activeBatchSlots = 0;
  private closed = false;

  constructor(
    private readonly engine: ChannelCheckEnginePort,
    options: ChannelCheckServiceOptions = {},
  ) {
    this.allowEnvRefs = options.allowEnvRefs ?? false;
    this.maxConcurrentBatches =
      options.maxConcurrentBatches ?? DEFAULT_MAX_CONCURRENT_BATCHES;
    this.maxRetainedBatches =
      options.maxRetainedBatches ?? DEFAULT_MAX_RETAINED_BATCHES;
    this.maxConcurrentRuns =
      engine.getRuntimeInfo?.().maxConcurrentRuns ?? MAX_CONCURRENCY;
  }

  async plan(body: unknown): Promise<ChannelCheckPlanPreview> {
    const input = ChannelCheckSchema.parse(body);
    this.bindSelections(input);
    const counts = await this.planModels(input);
    this.bindSelections(input);
    const repetitions = input.connections.length * input.rounds;
    const runs = repetitions * input.models.length;
    return {
      runs,
      cases: repetitions * [...counts.values()].reduce((sum, n) => sum + n, 0),
      budget: input.maxUsd * runs,
    };
  }

  async start(
    body: unknown,
    opts?: { allowEnvRefs?: boolean },
  ): Promise<ChannelReport> {
    if (this.closed) {
      throw new LLMCheckError("CANCELLED", "Channel check service is closed");
    }
    const input = ChannelCheckSchema.parse(body);
    this.bindSelections(input);

    // Reserve concurrency slot synchronously BEFORE any `await` to eliminate
    // race windows where concurrent requests slip past `maxConcurrentBatches`.
    if (this.activeBatchSlots >= this.maxConcurrentBatches) {
      throw new LLMCheckError(
        "RATE_LIMITED",
        this.maxConcurrentBatches === 2
          ? "Two checks are already running"
          : `Maximum concurrent checks (${this.maxConcurrentBatches}) reached`,
      );
    }
    this.activeBatchSlots += 1;

    let counts: Map<string, number>;
    try {
      counts = await this.planModels(input);
      if (this.closed) {
        throw new LLMCheckError("CANCELLED", "Channel check service is closed");
      }
      this.bindSelections(input);
    } catch (err) {
      this.activeBatchSlots = Math.max(0, this.activeBatchSlots - 1);
      throw err;
    }

    this.evictFinishedBatches();

    const id = randomUUID();
    const samples: CheckSample[] = [];
    const batch: ActiveChannelBatch = {
      report: {
        id,
        createdAt: new Date().toISOString(),
        status: "running",
        level: input.level,
        ...(input.testSetId ? { testSetId: input.testSetId } : {}),
        ...(input.testSetName ? { testSetName: input.testSetName } : {}),
        rounds: input.rounds,
        samples,
        rankings: [],
      },
      handles: new Set(),
      cancelled: Promise.withResolvers<void>(),
      done: Promise.resolve(),
    };
    this.batches.set(id, batch);

    const allowEnvRefs = opts?.allowEnvRefs ?? this.allowEnvRefs;
    const rounds: Array<Array<() => Promise<void>>> = [];

    for (let round = 1; round <= input.rounds; round++) {
      const jobs: Array<() => Promise<void>> = [];
      rounds.push(jobs);
      for (const model of input.models) {
        for (const c of input.connections) {
          const sample: CheckSample = {
            channel: "targetName" in c ? c.targetName : "临时渠道",
            model,
            round,
            state: "pending",
            passed: 0,
            total: counts.get(model)!,
            failures: 0,
            warnings: 0,
            agents: [],
            usd: 0,
          };
          samples.push(sample);
          const isBatchCancelled = () => batch.report.status === "cancelled";
          jobs.push(async () => {
            let handle: RunHandle | undefined;
            try {
              sample.state = "running";
              handle = await this.engine.startRun(
                channelPlan(input, c, model),
                { allowEnvRefs },
              );
              batch.handles.add(handle);
              sample.runId = handle.runId;
              if (isBatchCancelled()) {
                await handle.cancel("Channel check cancelled");
              }
              await Promise.all([handle.done, watchProgress(handle, sample)]);
              const detail = this.engine.getRun(handle.runId);
              if (detail) {
                recordCheck(sample, detail);
              }
            } catch (e) {
              sample.state = "failed";
              sample.reason =
                e instanceof LLMCheckError ? e.code : "运行未完成";
              sample.reasonCode =
                e instanceof LLMCheckError ? e.code : "EXECUTION_FAILED";
            } finally {
              delete sample.progress;
              if (handle) batch.handles.delete(handle);
            }
          });
        }
      }
    }

    batch.done = (async () => {
      try {
        const concurrency = Math.min(input.concurrency, this.maxConcurrentRuns);
        for (const jobs of rounds) {
          if (batch.report.status === "cancelled") break;
          await forEachConcurrent(jobs, concurrency, (job) =>
            this.dispatch(batch, job),
          );
        }
        if (batch.report.status === "running") {
          batch.report.status = "completed";
        }
      } finally {
        this.activeBatchSlots = Math.max(0, this.activeBatchSlots - 1);
      }
    })();

    return this.report(id);
  }

  // Two batches can fill the same engine. Wait for a free slot without
  // tying cancellation to the completion of an unrelated batch.
  private async dispatch(batch: ActiveChannelBatch, job: () => Promise<void>) {
    while (batch.report.status === "running") {
      if (this.runningJobs.size < this.maxConcurrentRuns) {
        const running = job();
        this.runningJobs.add(running);
        try {
          await running;
        } finally {
          this.runningJobs.delete(running);
        }
        return;
      }
      await Promise.race([...this.runningJobs, batch.cancelled.promise]);
    }
  }

  report(id: string): ChannelReport {
    return this.buildReport(this.find(id).report);
  }

  async cancel(id: string): Promise<ChannelReport> {
    const batch = this.find(id);
    await this.cancelBatch(batch);
    return this.buildReport(batch.report);
  }

  list(): ChannelReportSummary[] {
    return [...this.batches.values()].reverse().map(({ report: r }) => ({
      id: r.id,
      status: r.status,
      createdAt: r.createdAt,
      level: r.level,
      ...(r.testSetName ? { testSetName: r.testSetName } : {}),
    }));
  }

  async close(): Promise<void> {
    this.closed = true;
    const snapshot = [...this.batches.values()];
    await Promise.all(snapshot.map((b) => this.cancelBatch(b)));
    this.batches.clear();
  }

  private buildReport(r: ChannelReport): ChannelReport {
    return { ...r, rankings: rankChannels(r.samples, r.rounds) };
  }

  private async cancelBatch(batch: ActiveChannelBatch): Promise<void> {
    if (batch.report.status === "running") {
      batch.report.status = "cancelled";
      batch.cancelled.resolve();
      for (const s of batch.report.samples) {
        if (s.state === "pending") s.state = "cancelled";
      }
      await Promise.allSettled(
        [...batch.handles].map((h) => h.cancel("Channel check cancelled")),
      );
      await batch.done;
    } else if (batch.report.status === "cancelled") {
      await batch.done;
    }
  }

  private find(id: string): ActiveChannelBatch {
    const batch = this.batches.get(id);
    if (!batch) {
      throw new LLMCheckError("RUN_NOT_FOUND", "Channel check not found");
    }
    return batch;
  }

  // Pin missing revisions before planning. Recheck the entire selection
  // synchronously after the caller's last await, before preview or dispatch.
  // Later rounds also verify their own revisions in the run engine.
  private bindSelections(input: ChannelCheckInput): void {
    const saved = this.engine.listTargets();
    for (const c of input.connections) {
      if (!("targetName" in c)) continue;
      const target = saved.find((t) => t.name === c.targetName);
      const expected = c.expectedTarget;
      if (
        expected &&
        (target?.id !== expected.id || target.updatedAt !== expected.updatedAt)
      ) {
        throw new LLMCheckError(
          "RUN_CONFLICT",
          `Channel "${c.targetName}" changed. Review the selection.`,
        );
      }
      if (!target) {
        throw new LLMCheckError(
          "TARGET_NOT_FOUND",
          `Unknown target ${c.targetName}`,
        );
      }
      c.expectedTarget ??= { id: target.id, updatedAt: target.updatedAt };
    }
    const ref = input.testSetId ?? input.testSetName;
    if (ref) {
      const set = this.engine.getTestSet(ref);
      const expected = input.expectedTestSet;
      if (
        expected &&
        (set?.id !== expected.id || set.version !== expected.version)
      ) {
        throw new LLMCheckError(
          "RUN_CONFLICT",
          `Test set "${ref}" changed. Review the selection.`,
        );
      }
      if (!set) throw new LLMCheckError("NOT_FOUND", `Unknown test set ${ref}`);
      input.expectedTestSet ??= { id: set.id, version: set.version };
    }
  }

  private async planModels(
    input: ChannelCheckInput,
  ): Promise<Map<string, number>> {
    if (input.agents.length) {
      const available = await this.engine.listDrivers();
      for (const agent of input.agents) {
        if (!available.some((d) => d.id === agent && d.available)) {
          throw new LLMCheckError("DRIVER_UNAVAILABLE", `Missing ${agent}`);
        }
      }
    }
    // Model-dependent constraints must pass before the first paid job.
    const counts = new Map<string, number>();
    for (const model of input.models) {
      const plan = await this.engine.plan(
        channelPlan(input, input.connections[0]!, model),
      );
      counts.set(model, plan.caseCount);
    }
    return counts;
  }

  private evictFinishedBatches(): void {
    while (this.batches.size >= this.maxRetainedBatches) {
      const old = [...this.batches.values()].find(
        (b) => b.report.status !== "running",
      );
      if (!old) break;
      this.batches.delete(old.report.id);
    }
  }
}

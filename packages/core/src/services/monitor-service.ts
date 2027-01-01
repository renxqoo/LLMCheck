import { randomUUID } from "node:crypto";
import { computeEwmaCusum } from "@llmcheck/fingerprint";
import { buildSuiteCases } from "@llmcheck/suites";
import {
  DEFAULT_CONCURRENCY,
  MonitorCreateInputSchema,
  LLMCheckError,
  type FingerprintReport,
  type MonitorCreateInput,
  type MonitorHeatmap,
  type MonitorHeatmapRange,
  type MonitorRecord,
  type MonitorTick,
  type RunPlanInput,
} from "@llmcheck/spec";
import { redactSecretsInText } from "@llmcheck/wire-proxy";
import { dispatchMonitorAlerts } from "../alerts.ts";
import { aadForMonitorWebhook, resolveApiKeyRef } from "../secrets.ts";
import type {
  AlertDeliveryRecord,
  CreateMonitorOptions,
  RelayStore,
} from "../storage/interfaces.ts";
import type { ConnectionResolver } from "./connection-resolver.ts";
import type { RunHandle } from "./run-orchestrator.ts";
import { resolveTestSetForRunPlan } from "./test-set-resolver.ts";
import type { TestSetService } from "./test-set-service.ts";

const FULL_BLOOD_TICK_BUDGET = {
  maxUsd: 0.35,
  maxTokens: 80_000,
  timeoutMs: 60_000,
} as const;

const AVAILABILITY_TICK_BUDGET = {
  maxUsd: 0.25,
  maxTokens: 50_000,
  timeoutMs: 45_000,
} as const;

const DRIFT_HISTORY_LIMIT = 29;
const DRIFT_DEFAULT_THRESHOLD = 75;
const DRIFT_HEALTHY_WINDOW_SIZE = 8;
const DRIFT_MIN_HEALTHY_SAMPLES = 2;
const DRIFT_BASELINE_STD = 4;
const DRIFT_EWMA_LAMBDA = 0.35;
const DRIFT_CUSUM_K = 0.75;
const DRIFT_CUSUM_H = 3.5;
const DRIFT_CUSUM_MAX = 1.5 * DRIFT_CUSUM_H * DRIFT_BASELINE_STD;

export interface MonitorServiceOptions {
  readonly store: Pick<
    RelayStore,
    | "dataDir"
    | "createMonitor"
    | "getMonitorById"
    | "listMonitors"
    | "deleteMonitor"
    | "updateMonitorBaseline"
    | "recordMonitorTick"
    | "getRecentTicks"
    | "getMonitorHeatmap"
    | "recordAlertDelivery"
    | "listAlertDeliveries"
    | "getRunDetail"
  >;
  readonly connectionResolver: ConnectionResolver;
  readonly testSetService: Pick<TestSetService, "get">;
  readonly startRun: (input: RunPlanInput) => Promise<RunHandle>;
  readonly blockPrivateNetwork: boolean;
  readonly onMonitorChange: () => void;
}

interface FullBloodDriftEvaluation {
  readonly fullBloodScore: number;
  readonly fingerprintJsd?: number;
  readonly capabilityPassRate?: number;
  readonly ewmaScore: number;
  readonly cusumNeg: number;
  readonly driftDetected: boolean;
  readonly nextBaselineMean?: number;
  readonly nextBaselineSampleCount?: number;
}

function buildMonitorTickPlan(
  monitor: MonitorCreateInput,
  testSetService: MonitorServiceOptions["testSetService"],
): RunPlanInput {
  const base = {
    targetName: monitor.targetName,
    models: [monitor.model],
    protocols: [monitor.protocol],
    crossProtocolMatrix: false,
    preset: monitor.preset,
  };
  if (monitor.testSetId || monitor.testSetName) {
    const plan = resolveTestSetForRunPlan(
      {
        ...base,
        concurrency: monitor.concurrency,
        ...(monitor.testSetId
          ? { testSetId: monitor.testSetId }
          : { testSetName: monitor.testSetName }),
        budget: {
          maxUsd: 0.5,
          maxTokens: 120_000,
          timeoutMs: 120_000,
        },
      },
      testSetService,
    );
    if (
      monitor.mode === "full-blood-drift" &&
      !buildSuiteCases(plan).some(
        (c) => c.suiteId === "fingerprint" && c.protocol === monitor.protocol,
      )
    ) {
      throw new LLMCheckError(
        "VALIDATION_ERROR",
        `Drift monitoring requires an enabled fingerprint probe for ${monitor.protocol}. Check the TestSet filters.`,
      );
    }
    return plan;
  }

  const builtin: RunPlanInput = {
    ...base,
    drivers: ["raw"],
    concurrency: monitor.concurrency ?? DEFAULT_CONCURRENCY,
    rubric: "relay-production",
    traceMode: "compact",
    flakeRetries: 0,
    budget: { ...AVAILABILITY_TICK_BUDGET },
  };
  if (monitor.mode !== "full-blood-drift") return builtin;
  return {
    ...builtin,
    preset: "standard",
    suites: ["fingerprint"],
    fingerprint: {
      depth: "quick",
      samplesPerCell: 4,
      sprtEnabled: false,
      enableLogprobs: true,
      enableBehavioral: false,
      enableShortVsLong: false,
      enableQuantizationCheck: false,
      contextDepths: [1000],
      batchConsistencyRuns: 3,
    },
    budget: { ...FULL_BLOOD_TICK_BUDGET },
  };
}

export function evaluateFullBloodDrift(
  monitor: MonitorRecord,
  fpReport: FingerprintReport,
  historyDesc: readonly MonitorTick[],
): FullBloodDriftEvaluation {
  const fullBloodScore = fpReport.fullBloodScore ?? fpReport.authenticityScore;
  const fingerprintJsd =
    fpReport.statisticalSummary?.meanSmoothedJsd ??
    fpReport.statisticalSummary?.meanRawJsd;

  let capabilityPassRate: number | undefined;
  const l5 = fpReport.layers.find((l) => l.layer === "L5_dynamic_capability");
  const l5Attempted = Number(l5?.details?.okCount ?? 0);
  if (l5Attempted > 0 && Array.isArray(l5?.details?.probeDetails)) {
    const passed = (
      l5.details.probeDetails as Array<{ passed?: boolean }>
    ).filter((p) => p.passed).length;
    capabilityPassRate = Math.round((passed / l5Attempted) * 10_000) / 10_000;
  }

  const historyAscTicks = historyDesc.filter((t) => t.available).reverse();
  const historyScores = historyAscTicks
    .map((t) => t.fullBloodScore)
    .filter((v): v is number => typeof v === "number");
  const series = [...historyScores, fullBloodScore];
  const driftThreshold = Math.min(
    100,
    Math.max(0, monitor.driftAlertThreshold ?? DRIFT_DEFAULT_THRESHOLD),
  );

  // Anchor baseline strictly on persisted healthy baseline (immune to 28+ drifted tick rollover),
  // bootstrapping from early non-drifted healthy ticks for legacy monitors.
  const healthyWindow = historyAscTicks
    .filter(
      (t) =>
        t.driftDetected !== true &&
        typeof t.fullBloodScore === "number" &&
        t.fullBloodScore >= driftThreshold,
    )
    .slice(0, DRIFT_HEALTHY_WINDOW_SIZE)
    .map((t) => t.fullBloodScore!);

  const persistedCount = monitor.baselineSampleCount ?? 0;
  const hasPersistedAnchor =
    monitor.baselineFullBloodMean !== undefined &&
    Number.isFinite(monitor.baselineFullBloodMean) &&
    persistedCount >= DRIFT_MIN_HEALTHY_SAMPLES;

  const baselineMean = hasPersistedAnchor
    ? Math.min(100, Math.max(driftThreshold, monitor.baselineFullBloodMean!))
    : healthyWindow.length >= DRIFT_MIN_HEALTHY_SAMPLES
      ? Math.min(
          100,
          Math.max(
            driftThreshold,
            healthyWindow.reduce((a, b) => a + b, 0) / healthyWindow.length,
          ),
        )
      : Math.min(100, Math.max(driftThreshold, fullBloodScore));

  const cusum = computeEwmaCusum(series, {
    baselineMean,
    baselineStd: DRIFT_BASELINE_STD,
    lambda: DRIFT_EWMA_LAMBDA,
    k: DRIFT_CUSUM_K,
    h: DRIFT_CUSUM_H,
    maxCusum: DRIFT_CUSUM_MAX,
  });

  // Use live `currentlyDrifted` (not historical latch) so recovery clears alerts cleanly
  const driftDetected =
    cusum.currentlyDrifted ||
    fullBloodScore < driftThreshold ||
    fpReport.verdict === "confirmed_tampered_or_substituted";

  // Persist/refine the healthy anchor baseline ONLY on non-drifted healthy ticks up to DRIFT_HEALTHY_WINDOW_SIZE.
  let nextBaselineMean: number | undefined;
  let nextBaselineSampleCount: number | undefined;
  if (!driftDetected && fullBloodScore >= driftThreshold) {
    if (persistedCount === 0 && healthyWindow.length > 0) {
      const combined = [...healthyWindow, fullBloodScore].slice(
        0,
        DRIFT_HEALTHY_WINDOW_SIZE,
      );
      nextBaselineSampleCount = combined.length;
      nextBaselineMean =
        Math.round(
          (combined.reduce((a, b) => a + b, 0) / combined.length) * 100,
        ) / 100;
    } else if (persistedCount < DRIFT_HEALTHY_WINDOW_SIZE) {
      const prevSum =
        (monitor.baselineFullBloodMean ?? 0) * Math.max(0, persistedCount);
      nextBaselineSampleCount = persistedCount + 1;
      nextBaselineMean =
        Math.round(
          ((prevSum + fullBloodScore) / nextBaselineSampleCount) * 100,
        ) / 100;
    }
  } else if (
    !hasPersistedAnchor &&
    healthyWindow.length >= DRIFT_MIN_HEALTHY_SAMPLES
  ) {
    // Lock in existing healthy window before prolonged drift pushes it out of the 29-tick ring
    nextBaselineSampleCount = healthyWindow.length;
    nextBaselineMean = Math.round(baselineMean * 100) / 100;
  }

  return {
    fullBloodScore,
    fingerprintJsd,
    capabilityPassRate,
    ewmaScore: cusum.currentEwma,
    cusumNeg: cusum.currentCusumNeg,
    driftDetected,
    nextBaselineMean,
    nextBaselineSampleCount,
  };
}

export class MonitorService {
  private readonly store: MonitorServiceOptions["store"];
  private readonly connectionResolver: ConnectionResolver;
  private readonly testSetService: MonitorServiceOptions["testSetService"];
  private readonly startRun: MonitorServiceOptions["startRun"];
  private readonly blockPrivateNetwork: boolean;
  private readonly onMonitorChange: () => void;

  private readonly monitorInFlight = new Set<string>();
  private readonly activeTicks = new Set<Promise<MonitorTick | null>>();
  private readonly inFlightAlerts = new Set<Promise<void>>();
  private readonly alertAbortController = new AbortController();
  private readonly retryAbortController = new AbortController();
  private disposing = false;

  constructor(options: MonitorServiceOptions) {
    this.store = options.store;
    this.connectionResolver = options.connectionResolver;
    this.testSetService = options.testSetService;
    this.startRun = options.startRun;
    this.blockPrivateNetwork = options.blockPrivateNetwork;
    this.onMonitorChange = options.onMonitorChange;
  }

  createMonitor(
    input: MonitorCreateInput,
    opts?: CreateMonitorOptions,
  ): MonitorRecord {
    const parsed = MonitorCreateInputSchema.parse(input);
    if (parsed.mode === "full-blood-drift") {
      buildMonitorTickPlan(parsed, this.testSetService);
    }
    const created = this.store.createMonitor(parsed, opts);
    this.onMonitorChange();
    return created;
  }

  listMonitors(): MonitorRecord[] {
    return this.store.listMonitors();
  }

  deleteMonitor(id: string): boolean {
    const removed = this.store.deleteMonitor(id);
    if (removed) this.onMonitorChange();
    return removed;
  }

  listAlertDeliveries(monitorId: string, limit = 50): AlertDeliveryRecord[] {
    return this.store.listAlertDeliveries(monitorId, limit);
  }

  getMonitorHeatmap(
    monitorId: string,
    range: MonitorHeatmapRange = "24h",
  ): MonitorHeatmap {
    const mon = this.store.getMonitorById(monitorId);
    if (!mon) {
      throw new LLMCheckError(
        "TARGET_NOT_FOUND",
        `Monitor "${monitorId}" not found`,
      );
    }
    return this.store.getMonitorHeatmap(monitorId, range);
  }

  runMonitorTick(
    monitorId: string,
    fetcher?: typeof fetch,
  ): Promise<MonitorTick | null> {
    if (this.disposing || this.monitorInFlight.has(monitorId)) {
      return Promise.resolve(null);
    }
    const tickPromise = this.executeMonitorTick(monitorId, fetcher).finally(
      () => {
        this.activeTicks.delete(tickPromise);
      },
    );
    this.activeTicks.add(tickPromise);
    return tickPromise;
  }

  private async executeMonitorTick(
    monitorId: string,
    fetcher?: typeof fetch,
  ): Promise<MonitorTick | null> {
    if (this.disposing || this.monitorInFlight.has(monitorId)) {
      return null;
    }
    const monitor = this.store.getMonitorById(monitorId, true);
    if (!monitor) {
      throw new LLMCheckError(
        "TARGET_NOT_FOUND",
        `Monitor "${monitorId}" not found`,
      );
    }
    if (!monitor.enabled) {
      return null;
    }

    const knownSecrets = this.collectMonitorSecrets(monitor);

    const maybeNotify = async (tick: MonitorTick) => {
      if (this.disposing) return;
      const isAlertCondition = !tick.available || tick.driftDetected === true;
      if (!isAlertCondition || monitor.webhooks.length === 0) return;
      const recent = this.store.getRecentTicks(
        monitor.id,
        monitor.consecutiveFailureThreshold,
      );
      const consecutiveTriggers = recent.filter(
        (t) => !t.available || t.driftDetected === true,
      ).length;
      if (consecutiveTriggers >= monitor.consecutiveFailureThreshold) {
        const tracked = this.trackAlertDispatch(
          dispatchMonitorAlerts({
            store: this.store,
            monitor,
            tick,
            consecutiveFailures: consecutiveTriggers,
            blockPrivateNetwork: this.blockPrivateNetwork,
            retryDelaysMs: fetcher ? [0] : undefined,
            signal: this.alertAbortController.signal,
            retrySignal: this.retryAbortController.signal,
            fetcher,
          }),
        );
        if (fetcher) {
          await tracked;
        }
      }
    };

    this.monitorInFlight.add(monitorId);
    const started = performance.now();
    const isFullBloodMode = monitor.mode === "full-blood-drift";
    try {
      const plan = buildMonitorTickPlan(monitor, this.testSetService);
      const handle = await this.startRun(plan);
      if (this.disposing) {
        await handle.cancel("Engine shutting down");
        return null;
      }
      const summary = await handle.done;
      if (this.disposing) {
        return null;
      }
      const detail = this.store.getRunDetail(summary.id);
      const firstCaseWithTtft = detail?.cases.find(
        (c) => (c.ttftMs ?? c.waterfall?.ttftMs) !== undefined,
      );
      const representativeTtft =
        detail?.ttftDistribution?.p50Ms ??
        detail?.ttftDistribution?.avgMs ??
        (firstCaseWithTtft
          ? (firstCaseWithTtft.ttftMs ?? firstCaseWithTtft.waterfall?.ttftMs)
          : undefined);
      const decodeTps = detail?.economics?.avgDecodeTps;
      const fpReport = detail?.fingerprintReports.find(
        (report) =>
          report.protocol === monitor.protocol &&
          report.claimedModel === monitor.model,
      );

      const drift =
        isFullBloodMode && fpReport
          ? evaluateFullBloodDrift(
              monitor,
              fpReport,
              this.store.getRecentTicks(monitor.id, DRIFT_HISTORY_LIMIT),
            )
          : undefined;
      if (
        drift?.nextBaselineMean !== undefined &&
        drift.nextBaselineSampleCount !== undefined
      ) {
        this.store.updateMonitorBaseline?.(
          monitor.id,
          drift.nextBaselineMean,
          drift.nextBaselineSampleCount,
        );
      }

      const missingDrift = isFullBloodMode && !drift;
      const available =
        summary.status === "completed" &&
        !missingDrift &&
        (summary.evaluation
          ? summary.evaluation.verdict !== "fail"
          : isFullBloodMode || summary.caseFailed === 0);

      const caseDurations = (detail?.cases ?? [])
        .map((c) => c.durationMs)
        .filter((d): d is number => Number.isFinite(d) && d > 0);
      const representativeLatencyMs =
        caseDurations.length > 0
          ? Math.round(
              (caseDurations.reduce((a, b) => a + b, 0) /
                caseDurations.length) *
                100,
            ) / 100
          : Math.round((performance.now() - started) * 100) / 100;

      const tick: MonitorTick = {
        id: `tick_${randomUUID().slice(0, 10)}`,
        monitorId: monitor.id,
        runId: summary.id,
        available,
        ttftMs: representativeTtft,
        latencyMs: representativeLatencyMs,
        score: summary.evaluation?.customScore ?? summary.scorecard.overall,
        fullBloodScore: drift?.fullBloodScore,
        fingerprintJsd: drift?.fingerprintJsd,
        capabilityPassRate: drift?.capabilityPassRate,
        decodeTps,
        ewmaScore: drift?.ewmaScore,
        cusumNeg: drift?.cusumNeg,
        driftDetected: drift?.driftDetected,
        errorCode: available
          ? drift?.driftDetected
            ? "FULL_BLOOD_DRIFT"
            : undefined
          : missingDrift && summary.status === "completed"
            ? "FINGERPRINT_UNAVAILABLE"
            : summary.evaluation?.verdict === "fail"
              ? "TESTSET_STANDARD_FAILED"
              : redactSecretsInText(
                  summary.errorMessage ?? "CASE_FAILED",
                  knownSecrets,
                ),
        checkedAt: new Date().toISOString(),
      };
      this.store.recordMonitorTick(tick);
      await maybeNotify(tick);
      return tick;
    } catch (err) {
      if (this.disposing) {
        return null;
      }
      // Local concurrency saturation is not an upstream relay outage — skip tick cleanly
      if (err instanceof LLMCheckError && err.code === "RATE_LIMITED") {
        return null;
      }
      const tick: MonitorTick = {
        id: `tick_${randomUUID().slice(0, 10)}`,
        monitorId: monitor.id,
        available: false,
        latencyMs: Math.round((performance.now() - started) * 100) / 100,
        errorCode: redactSecretsInText(
          err instanceof Error ? err.message : String(err),
          knownSecrets,
        ),
        checkedAt: new Date().toISOString(),
      };
      this.store.recordMonitorTick(tick);
      await maybeNotify(tick);
      return tick;
    } finally {
      this.monitorInFlight.delete(monitorId);
    }
  }

  /**
   * Transitions the monitor service into shutdown mode: prevents new ticks from
   * starting, suppresses false outage ticks for cancelled runs, and aborts long
   * retry backoff sleeps while letting normal in-flight first attempts finish.
   */
  beginShutdown(): void {
    this.disposing = true;
    if (!this.retryAbortController.signal.aborted) {
      this.retryAbortController.abort(
        new Error("MonitorService shutting down"),
      );
    }
  }

  /**
   * Awaits completion of all in-flight `runMonitorTick()` calls so shutdown
   * never closes SQLite while a tick is still accessing the store.
   */
  async waitForActiveTicks(): Promise<void> {
    while (this.activeTicks.size > 0) {
      await Promise.allSettled(Array.from(this.activeTicks));
    }
  }

  /**
   * Awaits all in-flight asynchronous alert deliveries so callers (such as
   * `engine.dispose()`) can drain webhook work cleanly before closing SQLite.
   * When shutting down, bounds total wait by `graceTimeoutMs` before aborting
   * stalled requests and waiting for all writers to settle.
   */
  async drainAlerts(graceTimeoutMs = 3_000): Promise<void> {
    if (this.inFlightAlerts.size === 0) return;

    const drainAll = async () => {
      while (this.inFlightAlerts.size > 0) {
        await Promise.allSettled(Array.from(this.inFlightAlerts));
      }
    };

    if (!this.disposing) {
      await drainAll();
      return;
    }

    const allDone = drainAll();
    if (graceTimeoutMs <= 0) {
      if (!this.alertAbortController.signal.aborted) {
        this.alertAbortController.abort(new Error("Engine shutting down"));
      }
      await allDone;
      return;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        allDone,
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            if (!this.alertAbortController.signal.aborted) {
              this.alertAbortController.abort(
                new Error("Engine shutdown alert drain timeout"),
              );
            }
            resolve();
          }, graceTimeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    await allDone;
  }

  private trackAlertDispatch(dispatch: Promise<void>): Promise<void> {
    const tracked = dispatch
      .catch(() => undefined)
      .finally(() => {
        this.inFlightAlerts.delete(tracked);
      });
    this.inFlightAlerts.add(tracked);
    return tracked;
  }

  private collectMonitorSecrets(monitor: MonitorRecord): string[] {
    const secrets = this.connectionResolver.tryCollectTargetSecrets(
      monitor.targetName,
    );
    const webhookAad = aadForMonitorWebhook(monitor.name);
    for (const hook of monitor.webhooks) {
      if (hook.url) secrets.push(hook.url);
      if (hook.secretHeader && hook.secretHeader !== "***") {
        try {
          const plain = resolveApiKeyRef(
            hook.secretHeader,
            this.store.dataDir,
            {
              allowEnv: false,
              allowEnc: true,
              aad: webhookAad,
            },
          );
          if (plain) secrets.push(plain);
        } catch {
          // ignore best-effort secret extraction failure
        }
      }
    }
    return Array.from(new Set(secrets));
  }
}

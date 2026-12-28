import { createHash, randomUUID } from "node:crypto";
import type { DriverRegistry } from "@llmcheck/drivers";
import type { FingerprintProfileRegistry } from "@llmcheck/fingerprint";
import {
  ALL_PROTOCOLS,
  LLMCheckError,
  RunPlanInputSchema,
  type CaseResult,
  type FingerprintReport,
  type PlannedRun,
  type RunDetail,
  type RunEvent,
  type RunPlanInput,
  type RunStatus,
  type RunSummary,
  type Scorecard,
} from "@llmcheck/spec";
import {
  buildPlannedRun,
  buildSuiteCases,
  resolveStandardRubric,
  resolveSuitesForPlan,
} from "@llmcheck/suites";
import {
  redactHeaders,
  redactQueryParams,
  redactSecretsInText,
  redactUnknownValue,
  redactUrl,
  validateOutboundUrl,
} from "@llmcheck/wire-proxy";
import { BudgetGuard } from "../budget.ts";
import { RunEventChannel } from "../event-channel.ts";
import { computeRunSummaryMetrics } from "../scoring/run-metrics.ts";
import {
  computeScorecard,
  emptyScorecard,
  evaluateQualityGate,
} from "../scoring/scorecard.ts";
import type { RelayStore } from "../storage/interfaces.ts";
import { executeSingleCase } from "./case-runner.ts";
import {
  type ConnectionResolver,
  collectConnectionSecrets,
} from "./connection-resolver.ts";
import type { ProxySessionManager } from "./proxy-session.ts";

const IDEMPOTENCY_TTL_MS = 10 * 60_000;
const DEFAULT_RUN_BUDGET = {
  maxUsd: 1.0,
  maxTokens: 500_000,
  timeoutMs: 300_000,
} as const;

export interface RunHandle {
  readonly runId: string;
  readonly events: AsyncIterable<RunEvent>;
  readonly done: Promise<RunSummary>;
  subscribeFrom(
    lastSeq?: number,
    signal?: AbortSignal,
  ): AsyncIterable<RunEvent>;
  cancel(reason?: string): Promise<void>;
}

interface IdempotencyEntry {
  readonly payloadHash: string;
  promise?: Promise<RunHandle>;
  runId?: string;
  readonly expiresAt: number;
}

export interface RunOrchestratorOptions {
  readonly store: RelayStore;
  readonly connectionResolver: ConnectionResolver;
  readonly proxySession: ProxySessionManager;
  readonly driverRegistry: DriverRegistry;
  readonly fingerprintRegistry: FingerprintProfileRegistry;
  readonly sandboxesDir: string;
  readonly allowEnvRefs: boolean;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const entries: string[] = [];
  for (const key of keys) {
    const val = record[key];
    if (val === undefined) continue;
    entries.push(`${JSON.stringify(key)}:${canonicalJson(val)}`);
  }
  return `{${entries.join(",")}}`;
}

export function computeIdempotencyPayloadHash(
  input: RunPlanInput,
  opts?: { allowEnvRefs?: boolean },
): string {
  const { idempotencyKey: _omit, ...payloadWithoutKey } = input;
  const payload =
    opts?.allowEnvRefs === undefined
      ? payloadWithoutKey
      : { ...payloadWithoutKey, __allowEnvRefs: opts.allowEnvRefs };
  return createHash("sha256").update(canonicalJson(payload)).digest("hex");
}

function extractRunSummary(detail: RunDetail): RunSummary {
  const {
    config: _c,
    rubricApplied: _r,
    cases: _cs,
    fingerprintReports: _fp,
    ...summary
  } = detail;
  return summary;
}

export class RunOrchestrator {
  private readonly store: RelayStore;
  private readonly connectionResolver: ConnectionResolver;
  private readonly proxySession: ProxySessionManager;
  private readonly driverRegistry: DriverRegistry;
  private readonly fingerprintRegistry: FingerprintProfileRegistry;
  private readonly sandboxesDir: string;
  private readonly allowEnvRefs: boolean;

  private readonly activeRuns = new Map<string, RunHandle>();
  private readonly idempotencyMap = new Map<string, IdempotencyEntry>();

  constructor(options: RunOrchestratorOptions) {
    this.store = options.store;
    this.connectionResolver = options.connectionResolver;
    this.proxySession = options.proxySession;
    this.driverRegistry = options.driverRegistry;
    this.fingerprintRegistry = options.fingerprintRegistry;
    this.sandboxesDir = options.sandboxesDir;
    this.allowEnvRefs = options.allowEnvRefs;
  }

  async plan(rawInput: RunPlanInput): Promise<PlannedRun> {
    const input = RunPlanInputSchema.parse(rawInput);
    const label =
      input.targetName ??
      (input.baseUrl ? new URL(input.baseUrl).host : "ad-hoc");
    return buildPlannedRun(label, input);
  }

  async startRun(
    rawInput: RunPlanInput,
    opts?: { allowEnvRefs?: boolean },
  ): Promise<RunHandle> {
    const input = RunPlanInputSchema.parse(rawInput);
    this.sweepIdempotencyCache();

    // Synchronous promise-level idempotency deduplication within 10-minute window
    // with canonical SHA-256 payload equivalence verification (409 on mismatch).
    const effectiveAllowEnvRefs = opts?.allowEnvRefs ?? this.allowEnvRefs;
    const idemKey = input.idempotencyKey;
    const payloadHash = idemKey
      ? computeIdempotencyPayloadHash(input, {
          allowEnvRefs: effectiveAllowEnvRefs,
        })
      : undefined;

    if (idemKey && payloadHash) {
      const cached = this.idempotencyMap.get(idemKey);
      if (cached && cached.expiresAt > Date.now()) {
        if (cached.payloadHash !== payloadHash) {
          throw new LLMCheckError(
            "RUN_CONFLICT",
            `Idempotency-Key "${idemKey}" was already used with a different run payload`,
          );
        }
        if (cached.runId) {
          const active = this.activeRuns.get(cached.runId);
          if (active) return active;
          const completed = this.store.getRunDetail(cached.runId);
          if (completed) return this.createCompletedHandle(completed);
          this.idempotencyMap.delete(idemKey);
        } else if (cached.promise) {
          return cached.promise;
        }
      }
    }

    const startPromise = this.launchNewRun(input, {
      allowEnvRefs: effectiveAllowEnvRefs,
    });
    if (idemKey && payloadHash) {
      const entry: IdempotencyEntry = {
        payloadHash,
        promise: startPromise,
        expiresAt: Date.now() + IDEMPOTENCY_TTL_MS,
      };
      this.idempotencyMap.set(idemKey, entry);
      startPromise.then(
        (handle) => {
          entry.runId = handle.runId;
          entry.promise = undefined;
        },
        () => {
          if (this.idempotencyMap.get(idemKey) === entry) {
            this.idempotencyMap.delete(idemKey);
          }
        },
      );
    }
    return startPromise;
  }

  getActiveRun(runId: string): RunHandle | undefined {
    return this.activeRuns.get(runId);
  }

  async cancelRun(runId: string, reason?: string): Promise<RunSummary> {
    const active = this.activeRuns.get(runId);
    if (active) {
      await active.cancel(reason);
      return active.done;
    }
    const existing = this.store.getRunDetail(runId);
    if (!existing) {
      throw new LLMCheckError("RUN_NOT_FOUND", `Run "${runId}" not found`);
    }
    throw new LLMCheckError(
      "RUN_CONFLICT",
      `Run "${runId}" is already in terminal state "${existing.status}"`,
      { details: { run: extractRunSummary(existing) } },
    );
  }

  async cancelAllActive(reason = "Engine shutting down"): Promise<void> {
    for (const handle of this.activeRuns.values()) {
      await handle.cancel(reason);
    }
  }

  private sweepIdempotencyCache(): void {
    const now = Date.now();
    for (const [k, v] of this.idempotencyMap.entries()) {
      if (v.expiresAt <= now) this.idempotencyMap.delete(k);
    }
  }

  private createCompletedHandle(detail: RunDetail): RunHandle {
    const summary = extractRunSummary(detail);
    const ch = new RunEventChannel((afterSeq) =>
      this.store.getRunEvents(detail.id, afterSeq),
    );
    ch.close();
    return {
      runId: detail.id,
      events: ch.subscribe(0),
      done: Promise.resolve(summary),
      subscribeFrom: (lastSeq = 0, sig) => ch.subscribe(lastSeq, sig),
      cancel: async () => undefined,
    };
  }

  private async launchNewRun(
    input: RunPlanInput,
    opts?: { allowEnvRefs?: boolean },
  ): Promise<RunHandle> {
    // Reserve concurrency slot synchronously BEFORE any await to eliminate race window
    this.proxySession.tryReserveSlot(
      `Maximum concurrent runs (${this.proxySession.maxConcurrentRuns}) reached. Retry after a run completes.`,
    );

    let handedOff = false;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

    try {
      const runId = `run_${randomUUID().slice(0, 12)}`;
      const conn = this.connectionResolver.resolve(input, {
        allowEnvRefs: opts?.allowEnvRefs ?? this.allowEnvRefs,
      });
      await validateOutboundUrl(conn.baseUrl, {
        blockPrivateNetwork: this.proxySession.blockPrivateNetwork,
      });
      await this.proxySession.ensureProxyStarted();

      const suites = resolveSuitesForPlan(input);
      const resolvedProtocols = input.crossProtocolMatrix
        ? [...ALL_PROTOCOLS]
        : input.protocols;
      const caseDefs = buildSuiteCases({ ...input, suites });
      const rubric = resolveStandardRubric(input.rubric, input.rubricOverrides);
      const traceMode = input.traceMode ?? "compact";
      const flakeRetries = input.flakeRetries ?? 0;
      const budgetCfg = input.budget ?? DEFAULT_RUN_BUDGET;

      const knownSecrets = collectConnectionSecrets(conn);
      const { apiKey: _secret, ...safeConfig } = input;
      const redactedConfig: Omit<RunPlanInput, "apiKey"> = {
        ...safeConfig,
        multimodal:
          safeConfig.multimodal &&
          redactUnknownValue(safeConfig.multimodal, knownSecrets),
        scenarios:
          safeConfig.scenarios &&
          redactUnknownValue(safeConfig.scenarios, knownSecrets),
        ...(safeConfig.baseUrl
          ? { baseUrl: redactUrl(safeConfig.baseUrl, knownSecrets) }
          : {}),
        protocols: resolvedProtocols,
        suites,
        ...(safeConfig.headers
          ? { headers: redactHeaders(safeConfig.headers, knownSecrets) }
          : {}),
        ...(safeConfig.queryParams
          ? {
              queryParams: redactQueryParams(
                safeConfig.queryParams,
                knownSecrets,
              ),
            }
          : {}),
      };

      this.store.createRun({
        id: runId,
        targetId: conn.targetId,
        targetName: conn.targetName,
        config: redactedConfig,
        budgetLimitUsd: budgetCfg.maxUsd,
        caseTotal: caseDefs.length,
        scorecard: emptyScorecard(),
        rubric,
        traceMode,
      });

      const channel = new RunEventChannel((afterSeq) =>
        this.store.getRunEvents(runId, afterSeq),
      );
      const emitEvent = (ev: RunEvent) => {
        try {
          this.store.appendRunEvent(ev);
        } catch {
          // non-fatal event persistence error
        }
        channel.emit(ev);
      };

      const abortController = new AbortController();
      let cancelledByUser = false;

      timeoutTimer = setTimeout(() => {
        abortController.abort(
          new Error(`Run timed out after ${budgetCfg.timeoutMs}ms`),
        );
      }, budgetCfg.timeoutMs);

      const budgetGuard = new BudgetGuard(
        budgetCfg,
        abortController,
        (snap) => {
          emitEvent({
            seq: channel.nextSeq(),
            runId,
            timestamp: new Date().toISOString(),
            type: "budget.updated",
            estimatedCostUsd: snap.estimatedCostUsd,
            budgetLimitUsd: snap.budgetLimitUsd,
            totalTokens: snap.totalTokens,
          });
        },
      );

      const donePromise = (async (): Promise<RunSummary> => {
        const results: CaseResult[] = [];
        const fingerprintReports: FingerprintReport[] = [];
        let caseSeq = 0;
        let finalized = false;
        let finalizedSummary: RunSummary | undefined;

        const finalizeAndEmit = (finalization: {
          status: RunStatus;
          scorecard?: Scorecard;
          gatePassed: boolean;
          gateFailures: string[];
          gateFailureCodes: string[];
          errorMessage?: string;
        }): RunSummary => {
          if (finalized) {
            if (finalizedSummary) {
              return finalizedSummary;
            }
            throw new LLMCheckError(
              "INTERNAL_ERROR",
              `Run "${runId}" already attempted finalization`,
            );
          }
          finalized = true;

          const budgetSnap = budgetGuard.snapshot();
          const scorecard =
            finalization.scorecard ??
            computeScorecard(results, fingerprintReports, rubric);
          const summaryMetrics = computeRunSummaryMetrics(results, budgetSnap);

          this.store.finalizeRun({
            id: runId,
            status: finalization.status,
            estimatedCostUsd: budgetSnap.estimatedCostUsd,
            totalInputTokens: budgetSnap.totalInputTokens,
            totalOutputTokens: budgetSnap.totalOutputTokens,
            casePassed: results.filter((c) => c.status === "passed").length,
            caseFailed: results.filter(
              (c) => c.status === "failed" || c.status === "error",
            ).length,
            caseWarned: results.filter((c) => c.status === "warning").length,
            caseFlaky: results.filter((c) => c.status === "flaky").length,
            scorecard,
            fingerprintReports,
            gatePassed: finalization.gatePassed,
            gateFailures: finalization.gateFailures,
            gateFailureCodes: finalization.gateFailureCodes,
            ...summaryMetrics,
            errorMessage: finalization.errorMessage,
          });

          const detail = this.store.getRunDetail(runId);
          if (!detail) {
            throw new LLMCheckError(
              "RUN_NOT_FOUND",
              `Run "${runId}" not found after finalization`,
            );
          }
          const summary = extractRunSummary(detail);
          finalizedSummary = summary;
          emitEvent({
            seq: channel.nextSeq(),
            runId,
            timestamp: new Date().toISOString(),
            type: "run.completed",
            summary,
          });
          return summary;
        };

        try {
          emitEvent({
            seq: channel.nextSeq(),
            runId,
            timestamp: new Date().toISOString(),
            type: "run.started",
            totalCases: caseDefs.length,
            targetName: conn.targetName,
          });

          let cursor = 0;
          let hasFatalWorkerError = false;
          let fatalWorkerError: unknown;
          const workerCount = Math.max(
            1,
            Math.min(input.concurrency, caseDefs.length),
          );
          const workers = Array.from({ length: workerCount }, async () => {
            try {
              while (
                cursor < caseDefs.length &&
                !abortController.signal.aborted
              ) {
                const def = caseDefs[cursor++];
                if (!def) break;
                const caseResult = await executeSingleCase({
                  runId,
                  seq: caseSeq++,
                  def,
                  input,
                  conn,
                  knownSecrets,
                  rubric,
                  traceMode,
                  flakeRetries,
                  sandboxesDir: this.sandboxesDir,
                  store: this.store,
                  proxySession: this.proxySession,
                  driverRegistry: this.driverRegistry,
                  fingerprintRegistry: this.fingerprintRegistry,
                  budgetGuard,
                  abortController,
                  channel,
                  emitEvent,
                  onFingerprintReport: (report) =>
                    fingerprintReports.push(report),
                });
                if (hasFatalWorkerError) break;
                results.push(caseResult);
                this.store.insertCaseResult(caseResult);
                emitEvent({
                  seq: channel.nextSeq(),
                  runId,
                  timestamp: new Date().toISOString(),
                  type: "case.finished",
                  result: caseResult,
                });
              }
            } catch (workerErr) {
              if (!hasFatalWorkerError) {
                hasFatalWorkerError = true;
                fatalWorkerError = workerErr;
              }
              if (!abortController.signal.aborted) {
                abortController.abort(workerErr);
              }
              throw workerErr;
            }
          });
          const settled = await Promise.allSettled(workers);
          if (hasFatalWorkerError) {
            throw fatalWorkerError;
          }
          const firstRejected = settled.find(
            (r): r is PromiseRejectedResult => r.status === "rejected",
          );
          if (firstRejected) {
            throw firstRejected.reason;
          }

          const scorecard = computeScorecard(
            results,
            fingerprintReports,
            rubric,
          );
          const gateEval = evaluateQualityGate(
            scorecard,
            results,
            fingerprintReports,
            input.qualityGate,
          );

          let finalStatus: RunStatus = "completed";
          let errorMessage: string | undefined;
          if (budgetGuard.isExceeded()) {
            finalStatus = "budget_exceeded";
            errorMessage = budgetGuard.getReason();
          } else if (cancelledByUser) {
            finalStatus = "cancelled";
            errorMessage = "Cancelled by user";
          } else if (abortController.signal.aborted) {
            finalStatus = "failed";
            errorMessage = redactSecretsInText(
              abortController.signal.reason instanceof Error
                ? abortController.signal.reason.message
                : String(abortController.signal.reason ?? "Aborted"),
              knownSecrets,
            );
          }

          return finalizeAndEmit({
            status: finalStatus,
            scorecard,
            gatePassed: gateEval.passed && finalStatus === "completed",
            gateFailures: gateEval.failures,
            gateFailureCodes: gateEval.failureCodes,
            errorMessage,
          });
        } catch (fatalErr) {
          if (finalized) {
            if (finalizedSummary) {
              return finalizedSummary;
            }
            throw fatalErr;
          }
          const msg = redactSecretsInText(
            fatalErr instanceof Error ? fatalErr.message : String(fatalErr),
            knownSecrets,
          );
          return finalizeAndEmit({
            status: "failed",
            gatePassed: false,
            gateFailures: [msg],
            gateFailureCodes: ["RUN_FATAL_ERROR"],
            errorMessage: msg,
          });
        } finally {
          clearTimeout(timeoutTimer);
          channel.close();
          this.activeRuns.delete(runId);
          this.proxySession.clearRun(runId);
          this.proxySession.releaseSlot();
        }
      })();

      handedOff = true;

      // Prevent unhandled rejection if caller only consumes SSE events
      donePromise.catch(() => undefined);

      const handle: RunHandle = {
        runId,
        events: channel.subscribe(0),
        done: donePromise,
        subscribeFrom: (lastSeq = 0, signal) =>
          channel.subscribe(lastSeq, signal),
        cancel: async (reason?: string) => {
          cancelledByUser = true;
          abortController.abort(new Error(reason ?? "Cancelled"));
          await donePromise.catch(() => undefined);
        },
      };

      this.activeRuns.set(runId, handle);
      return handle;
    } finally {
      if (!handedOff) {
        if (timeoutTimer !== undefined) {
          clearTimeout(timeoutTimer);
        }
        this.proxySession.releaseSlot();
      }
    }
  }
}

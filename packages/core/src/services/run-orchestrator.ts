import { createHash, randomUUID } from "node:crypto";
import type { DriverRegistry } from "@llmcheck/drivers";
import type { FingerprintProfileRegistry } from "@llmcheck/fingerprint";
import {
  effectiveInputTokens,
  effectiveOutputTokens,
  type PricingContext,
} from "@llmcheck/protocols";
import {
  ALL_PROTOCOLS,
  LLMCheckError,
  RunPlanInputSchema,
  type CaseResult,
  type EvaluationReport,
  type FingerprintReport,
  type PlannedRun,
  type RunBudget,
  type RunDetail,
  type RunEvent,
  type RunPlanInput,
  type RunStatus,
  type RunSummary,
  type Scorecard,
  type TestSetSnapshot,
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
import { evaluateTestSetStandard } from "../scoring/evaluation-engine.ts";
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
  normalizeBaseUrlForComparison,
} from "./connection-resolver.ts";
import type { ProxySessionManager } from "./proxy-session.ts";
import { resolveTestSetForRunPlan } from "./test-set-resolver.ts";
import type { TestSetService } from "./test-set-service.ts";

const IDEMPOTENCY_TTL_MS = 10 * 60_000;
const DEFAULT_RUN_BUDGET: RunBudget = {
  maxUsd: 1.0,
};

const SCHEMA_DEFAULT_KEYS = [
  "preset",
  "protocols",
  "crossProtocolMatrix",
  "drivers",
  "concurrency",
] as const;

function isUnchangedSchemaDefault(key: string, value: unknown): boolean {
  switch (key) {
    case "preset":
      return value === "standard";
    case "protocols":
      return (
        Array.isArray(value) && value.length === 1 && value[0] === "openai-chat"
      );
    case "crossProtocolMatrix":
      return value === false;
    case "drivers":
      return Array.isArray(value) && value.length === 1 && value[0] === "raw";
    case "rubric":
      return value === "relay-production";
    case "traceMode":
      return value === "compact";
    case "flakeRetries":
      return value === 0;
    case "concurrency":
      return value === 3;
    case "budget":
      return value === undefined;
    default:
      return false;
  }
}

/**
 * Infers which keys a programmatic caller explicitly supplied when `opts.explicitKeys`
 * is omitted. If the caller already ran `RunPlanInputSchema.parse(...)`, all schema-default
 * keys are present; unchanged schema defaults are excluded so TestSet `defaults.*` still apply.
 */
function inferExplicitKeys(
  rawInput: unknown,
  explicitKeys?: ReadonlySet<string>,
): ReadonlySet<string> | undefined {
  if (explicitKeys) return explicitKeys;
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
    return undefined;
  }
  const rec = rawInput as Record<string, unknown>;
  const keys = Object.keys(rec);
  const looksPreParsed = SCHEMA_DEFAULT_KEYS.every((k) => k in rec);
  if (!looksPreParsed) {
    return new Set(keys);
  }
  return new Set(keys.filter((k) => !isUnchangedSchemaDefault(k, rec[k])));
}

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
  readonly testSetService: TestSetService;
  readonly driverRegistry: DriverRegistry;
  readonly fingerprintRegistry: FingerprintProfileRegistry;
  readonly sandboxesDir: string;
  readonly allowEnvRefs: boolean;
  readonly allowCustomSandbox?: boolean;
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
  private readonly testSetService: TestSetService;
  private readonly driverRegistry: DriverRegistry;
  private readonly fingerprintRegistry: FingerprintProfileRegistry;
  private readonly sandboxesDir: string;
  private readonly allowEnvRefs: boolean;
  private readonly allowCustomSandbox: boolean;

  private readonly activeRuns = new Map<string, RunHandle>();
  private readonly idempotencyMap = new Map<string, IdempotencyEntry>();

  constructor(options: RunOrchestratorOptions) {
    this.store = options.store;
    this.connectionResolver = options.connectionResolver;
    this.proxySession = options.proxySession;
    this.testSetService = options.testSetService;
    this.driverRegistry = options.driverRegistry;
    this.fingerprintRegistry = options.fingerprintRegistry;
    this.sandboxesDir = options.sandboxesDir;
    this.allowEnvRefs = options.allowEnvRefs;
    this.allowCustomSandbox = options.allowCustomSandbox ?? false;
  }

  async plan(
    rawInput: RunPlanInput,
    opts?: { explicitKeys?: ReadonlySet<string> },
  ): Promise<PlannedRun> {
    const rawKeys = inferExplicitKeys(rawInput, opts?.explicitKeys);
    const parsed = RunPlanInputSchema.parse(rawInput);
    const { plan: input } = resolveTestSetForRunPlan(
      parsed,
      this.testSetService,
      rawKeys,
    );
    const label =
      input.targetName ??
      (input.baseUrl ? new URL(input.baseUrl).host : "ad-hoc");
    const savedTarget = input.targetName
      ? this.store.getTargetByName(input.targetName)
      : null;
    const overridesUrl =
      Boolean(savedTarget && input.baseUrl) &&
      normalizeBaseUrlForComparison(input.baseUrl!) !==
        normalizeBaseUrlForComparison(savedTarget!.baseUrl);
    const targetPricing = overridesUrl ? undefined : savedTarget?.pricing;
    const pricingContext: PricingContext | undefined =
      targetPricing || input.pricing
        ? { target: targetPricing, run: input.pricing }
        : undefined;
    return buildPlannedRun(label, input, {
      pricingContext,
      resolveTargetPricing: (name) => this.store.getTargetByName(name),
    });
  }

  async startRun(
    rawInput: RunPlanInput,
    opts?: { allowEnvRefs?: boolean; explicitKeys?: ReadonlySet<string> },
  ): Promise<RunHandle> {
    const rawKeys = inferExplicitKeys(rawInput, opts?.explicitKeys);
    const parsed = RunPlanInputSchema.parse(rawInput);
    this.sweepIdempotencyCache();

    // Synchronous promise-level idempotency deduplication BEFORE resolving TestSet
    // snapshot so retries after TestSet edits still hit the original run cleanly.
    const effectiveAllowEnvRefs = opts?.allowEnvRefs ?? this.allowEnvRefs;
    const idemKey = parsed.idempotencyKey;
    const payloadHash = idemKey
      ? computeIdempotencyPayloadHash(parsed, {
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

    const { plan: input, snapshot } = resolveTestSetForRunPlan(
      parsed,
      this.testSetService,
      rawKeys,
    );

    const startPromise = this.launchNewRun(input, {
      allowEnvRefs: effectiveAllowEnvRefs,
      snapshot,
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
    opts?: { allowEnvRefs?: boolean; snapshot?: TestSetSnapshot },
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
      const pricingContext: PricingContext | undefined =
        conn.pricing || input.pricing
          ? { target: conn.pricing, run: input.pricing }
          : undefined;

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
        ...(safeConfig.testSet
          ? { testSet: redactUnknownValue(safeConfig.testSet, knownSecrets) }
          : {}),
        ...(safeConfig.testSetSnapshot
          ? {
              testSetSnapshot: redactUnknownValue(
                safeConfig.testSetSnapshot,
                knownSecrets,
              ),
            }
          : {}),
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

      const snapshot = opts?.snapshot ?? input.testSetSnapshot;
      this.store.createRun({
        id: runId,
        targetId: conn.targetId,
        targetName: conn.targetName,
        config: redactedConfig,
        testSetId: snapshot?.id,
        testSetName: snapshot?.name,
        testSetVersion: snapshot?.version,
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

      if (budgetCfg.timeoutMs !== undefined) {
        timeoutTimer = setTimeout(() => {
          abortController.abort(
            new Error(`Run timed out after ${budgetCfg.timeoutMs}ms`),
          );
        }, budgetCfg.timeoutMs);
      }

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
        pricingContext,
      );

      const donePromise = (async (): Promise<RunSummary> => {
        const results: CaseResult[] = [];
        const fingerprintReports: FingerprintReport[] = [];
        const judgeTotals = { costUsd: 0, inputTokens: 0, outputTokens: 0 };
        let caseSeq = 0;
        let finalized = false;
        let finalizedSummary: RunSummary | undefined;

        const finalizeAndEmit = (finalization: {
          status: RunStatus;
          scorecard?: Scorecard;
          evaluation?: EvaluationReport;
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
          const summaryMetrics = computeRunSummaryMetrics(
            results,
            budgetSnap,
            judgeTotals,
            pricingContext,
          );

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
            evaluation: finalization.evaluation,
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
            budgetLimitUsd: budgetCfg.maxUsd,
            ...(input.testSetName ? { testSetName: input.testSetName } : {}),
            plannedCases: caseDefs.map((d) => ({
              caseId: d.caseId,
              suiteId: d.suiteId,
              protocol: d.protocol,
              driver: d.driver,
              model: d.model,
              title: d.title,
              ...(d.totalSteps ? { totalSteps: d.totalSteps } : {}),
            })),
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
                  connectionResolver: this.connectionResolver,
                  allowEnvRefs: opts?.allowEnvRefs ?? this.allowEnvRefs,
                  allowCustomSandbox: this.allowCustomSandbox,
                  onJudgeUsage: (usd, usage, judgeProtocol) => {
                    judgeTotals.costUsd += usd;
                    judgeTotals.inputTokens += effectiveInputTokens(
                      usage,
                      judgeProtocol,
                    );
                    judgeTotals.outputTokens += effectiveOutputTokens(
                      usage,
                      judgeProtocol,
                    );
                  },
                  driverRegistry: this.driverRegistry,
                  fingerprintRegistry: this.fingerprintRegistry,
                  pricingContext,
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

          let evaluation: EvaluationReport | undefined;
          const gateFailures = [...gateEval.failures];
          const gateFailureCodes: string[] = [...gateEval.failureCodes];
          let gatePassed = gateEval.passed;

          if (snapshot) {
            const baselineName = snapshot.definition.standard?.baselineName;
            const baselineRec = baselineName
              ? this.store.getBaseline(baselineName)
              : null;
            const baselineDetail = baselineRec
              ? this.store.getRunDetail(baselineRec.runId)
              : null;
            const summaryMetricsPreview = computeRunSummaryMetrics(
              results,
              budgetGuard.snapshot(),
              judgeTotals,
              pricingContext,
            );
            evaluation = evaluateTestSetStandard({
              snapshot,
              cases: results,
              summaryMetrics: summaryMetricsPreview,
              scorecard,
              fingerprintReports,
              pricingContext,
              baselineDetail,
              baselineName,
            });
            if (evaluation.verdict === "fail") {
              gatePassed = false;
              gateFailureCodes.push("TESTSET_STANDARD_FAILED");
              const failedMsgs = evaluation.ruleResults
                .filter((r) => r.status === "fail")
                .map((r) => r.message);
              if (failedMsgs.length > 0) {
                gateFailures.push(...failedMsgs);
              } else {
                gateFailures.push(evaluation.summary);
              }
            }
          }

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
            evaluation,
            gatePassed: gatePassed && finalStatus === "completed",
            gateFailures,
            gateFailureCodes,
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

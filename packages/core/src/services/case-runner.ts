import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import type { DriverRegistry } from "@llmcheck/drivers";
import type { FingerprintProfileRegistry } from "@llmcheck/fingerprint";
import {
  diagnoseResponseIssue,
  effectiveInputTokens,
  estimateCostUsd,
  estimateLocalUsageFromWires,
  extractUsageFromWires,
  getProtocolAdapter,
  mergeUsage,
  type PricingContext,
} from "@llmcheck/protocols";
import {
  LLMCheckError,
  UsageMetricsSchema,
  type AiJudgeRef,
  type AuthScheme,
  type CaseResult,
  type ErrorDiagnostic,
  type FingerprintReport,
  type LatencyWaterfall,
  type ProtocolId,
  type RunEvent,
  type RunPlanInput,
  type StandardRubric,
  type TraceMode,
  type UsageMetrics,
  type WireExchange,
} from "@llmcheck/spec";
import {
  findCatalogRuleForCase,
  type ResolvedJudgeEndpoint,
  type SuiteCaseDefinition,
  type SuiteCaseOutcome,
} from "@llmcheck/suites";
import {
  redactSecretsInText,
  redactUnknownValue,
  validateOutboundUrl,
} from "@llmcheck/wire-proxy";
import type { BudgetGuard } from "../budget.ts";
import type { RunEventChannel } from "../event-channel.ts";
import type { RelayStore } from "../storage/interfaces.ts";
import {
  collectConnectionSecrets,
  type ConnectionResolver,
  type ResolvedConnection,
} from "./connection-resolver.ts";
import type { ProxySessionManager } from "./proxy-session.ts";

const ALL_AUTH_HEADERS = [
  "authorization",
  "x-api-key",
  "api-key",
  "x-goog-api-key",
] as const;

function extractWireEndpointPath(urlRedacted: string): string {
  try {
    return new URL(urlRedacted).pathname || urlRedacted;
  } catch {
    return urlRedacted.slice(0, 80);
  }
}

function buildWireCapturedEvent(params: {
  seq: number;
  runId: string;
  caseId: string;
  exchange: WireExchange;
  labelSuffix?: string;
}): Extract<RunEvent, { type: "wire.captured" }> {
  const { exchange } = params;
  const usage = extractUsageFromWires([exchange]);
  const hasIn =
    usage.inputTokens !== undefined ||
    usage.cacheReadInputTokens !== undefined ||
    usage.cacheCreationInputTokens !== undefined;
  const effIn = hasIn
    ? effectiveInputTokens(usage, exchange.protocol)
    : undefined;
  const rawPath = extractWireEndpointPath(exchange.urlRedacted);
  const endpoint = params.labelSuffix
    ? `${rawPath} (${params.labelSuffix})`
    : rawPath;
  const errMsg =
    exchange.error ??
    (exchange.statusCode !== undefined && exchange.statusCode >= 400
      ? `HTTP ${exchange.statusCode}`
      : undefined);

  return {
    seq: params.seq,
    runId: params.runId,
    timestamp: new Date().toISOString(),
    type: "wire.captured",
    caseId: params.caseId,
    wireId: exchange.id,
    protocol: exchange.protocol,
    method: exchange.method,
    endpoint,
    stream: Boolean(exchange.sseStats?.isEventStream),
    statusCode: exchange.statusCode,
    ttftMs: exchange.timings.ttftMs,
    totalMs: exchange.timings.totalMs,
    ...(effIn !== undefined ? { inputTokens: effIn } : {}),
    ...(usage.outputTokens !== undefined
      ? { outputTokens: usage.outputTokens }
      : {}),
    ...(usage.reasoningTokens !== undefined && usage.reasoningTokens > 0
      ? { reasoningTokens: usage.reasoningTokens }
      : {}),
    ...(usage.cacheReadInputTokens !== undefined &&
    usage.cacheReadInputTokens > 0
      ? { cacheReadTokens: usage.cacheReadInputTokens }
      : {}),
    ...(errMsg ? { errorMessage: errMsg.slice(0, 160) } : {}),
  };
}

function hasUsageData(usage: UsageMetrics | undefined): boolean {
  if (!usage) return false;
  return (
    (usage.inputTokens ?? 0) > 0 ||
    (usage.outputTokens ?? 0) > 0 ||
    (usage.reasoningTokens ?? 0) > 0 ||
    (usage.cacheReadInputTokens ?? 0) > 0 ||
    (usage.cacheCreationInputTokens ?? 0) > 0 ||
    (usage.totalTokens ?? 0) > 0
  );
}

function successfulWires(wires: readonly WireExchange[]): WireExchange[] {
  return wires.filter(
    (wire) =>
      wire.statusCode !== undefined &&
      wire.statusCode >= 200 &&
      wire.statusCode < 300,
  );
}

function resolveCaseUsage(
  reported: UsageMetrics | undefined,
  wires: readonly WireExchange[],
  suiteId?: string,
): UsageMetrics | undefined {
  const wireUsage = extractUsageFromWires(successfulWires(wires));
  const hasWire = hasUsageData(wireUsage);
  if (!hasUsageData(reported)) {
    return hasWire ? wireUsage : reported;
  }
  if (!hasWire || !reported) return reported;
  // Never overwrite usage-suite audits, and only enrich omitted/zero cache & reasoning
  // details when inputTokens matches the 2xx wire total (same scope & accounting basis).
  if (
    suiteId === "usage" ||
    reported.inputTokens === undefined ||
    reported.inputTokens <= 0 ||
    reported.inputTokens !== wireUsage.inputTokens
  ) {
    return reported;
  }
  return {
    ...reported,
    ...((reported.cacheReadInputTokens ?? 0) === 0 &&
    (wireUsage.cacheReadInputTokens ?? 0) > 0
      ? { cacheReadInputTokens: wireUsage.cacheReadInputTokens }
      : {}),
    ...((reported.cacheCreationInputTokens ?? 0) === 0 &&
    (wireUsage.cacheCreationInputTokens ?? 0) > 0
      ? { cacheCreationInputTokens: wireUsage.cacheCreationInputTokens }
      : {}),
    ...((reported.reasoningTokens ?? 0) === 0 &&
    (wireUsage.reasoningTokens ?? 0) > 0
      ? { reasoningTokens: wireUsage.reasoningTokens }
      : {}),
  };
}

function backfillStepUsagesFromWires(
  metrics: Record<string, unknown> | undefined,
  wires: readonly WireExchange[],
  suiteId?: string,
): Record<string, unknown> {
  const base = metrics ?? {};
  const rawSteps = base.steps;
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) return base;

  const okWires = successfulWires(wires);
  const anyStepHasUsage = rawSteps.some(
    (step) =>
      Boolean(step) &&
      typeof step === "object" &&
      hasUsageData((step as { usage?: UsageMetrics }).usage),
  );
  if (anyStepHasUsage) {
    if (rawSteps.length === 1) {
      const only = rawSteps[0];
      if (only && typeof only === "object") {
        const rec = only as Record<string, unknown>;
        const enriched = resolveCaseUsage(
          rec.usage as UsageMetrics | undefined,
          okWires,
          suiteId,
        );
        if (enriched !== rec.usage) {
          return { ...base, steps: [{ ...rec, usage: enriched }] };
        }
      }
    }
    return base;
  }

  const perWireUsages = okWires
    .map((wire) => extractUsageFromWires([wire]))
    .filter(hasUsageData);

  if (perWireUsages.length < rawSteps.length) return base;

  const extra = perWireUsages.length - rawSteps.length;
  const updatedSteps = rawSteps.map((step, index) => {
    if (!step || typeof step !== "object") return step;
    const stepUsage =
      index === 0 && extra > 0
        ? perWireUsages.slice(0, extra + 1).reduce(mergeUsage)
        : perWireUsages[extra + index]!;
    return {
      ...(step as Record<string, unknown>),
      usage: stepUsage,
    };
  });

  return {
    ...base,
    steps: updatedSteps,
  };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function avgDefined(
  values: readonly (number | undefined)[],
): number | undefined {
  const valid = values.filter(
    (v): v is number => v !== undefined && Number.isFinite(v) && v >= 0,
  );
  if (valid.length === 0) return undefined;
  return round2(valid.reduce((a, b) => a + b, 0) / valid.length);
}

function maxDefined(
  values: readonly (number | undefined)[],
): number | undefined {
  const valid = values.filter(
    (v): v is number => v !== undefined && Number.isFinite(v) && v >= 0,
  );
  if (valid.length === 0) return undefined;
  return round2(Math.max(...valid));
}

function p95Defined(
  values: readonly (number | undefined)[],
): number | undefined {
  const valid = values
    .filter((v): v is number => v !== undefined && Number.isFinite(v) && v >= 0)
    .sort((a, b) => a - b);
  if (valid.length === 0) return undefined;
  const idx = Math.min(
    valid.length - 1,
    Math.max(0, Math.ceil(0.95 * valid.length) - 1),
  );
  return round2(valid[idx]!);
}

function extractCompleteWireItlSamples(
  wires: readonly WireExchange[],
): number[] | undefined {
  const samples: number[] = [];
  for (const w of wires) {
    const frames = w.sseFrames ?? [];
    if (w.sseStats && w.sseStats.frameCount > frames.length) {
      // Compact 500-frame truncation dropped later frames; preserve exact uncapped timings.p95ItlMs
      return undefined;
    }
    let seenFirst = false;
    for (const fr of frames) {
      if (fr.isComment) continue;
      if (!seenFirst) {
        seenFirst = true;
        continue;
      }
      if (Number.isFinite(fr.deltaMs) && fr.deltaMs >= 0) {
        samples.push(fr.deltaMs);
      }
    }
  }
  return samples;
}

/**
 * Synthesizes an aggregated LatencyWaterfall from captured HTTP 2xx wire exchanges
 * for multi-request suites (e.g. `long-task`, `fingerprint`) that do not return a
 * single-turn waterfall from their driver.
 */
function synthesizeWaterfallFromWires(
  wires: readonly WireExchange[],
  durationMs: number,
  usage: UsageMetrics | undefined,
  protocol: ProtocolId,
): LatencyWaterfall | undefined {
  const okWires = wires.filter(
    (w) =>
      w.statusCode !== undefined && w.statusCode >= 200 && w.statusCode < 300,
  );
  if (okWires.length === 0) return undefined;

  const ttfbMs = avgDefined(okWires.map((w) => w.timings.ttfbMs));
  const ttftMs = avgDefined(
    okWires.map((w) => w.timings.ttftMs ?? w.timings.ttfbMs),
  );
  const maxItlMs = maxDefined(okWires.map((w) => w.timings.maxItlMs));
  const itlAvgMs = avgDefined(okWires.map((w) => w.timings.avgItlMs));
  const itlP50Ms = avgDefined(okWires.map((w) => w.timings.p50ItlMs));
  const singleWireP95 =
    okWires.length === 1 ? okWires[0]!.timings.p95ItlMs : undefined;
  const wireItlSamples =
    singleWireP95 === undefined
      ? extractCompleteWireItlSamples(okWires)
      : undefined;
  const itlP95Ms =
    singleWireP95 !== undefined
      ? round2(singleWireP95)
      : wireItlSamples && wireItlSamples.length > 0
        ? p95Defined(wireItlSamples)
        : p95Defined(okWires.map((w) => w.timings.p95ItlMs));
  const stallCount = okWires.reduce(
    (sum, w) => sum + (w.sseStats?.stallCount ?? 0),
    0,
  );
  const totalStallMs = round2(
    okWires.reduce((sum, w) => sum + (w.sseStats?.totalStallMs ?? 0), 0),
  );
  const frameCount = okWires.reduce(
    (sum, w) => sum + (w.sseStats?.frameCount ?? 0),
    0,
  );

  const sumWireMs = okWires.reduce(
    (sum, w) => sum + Math.max(0, w.timings.totalMs),
    0,
  );
  const sumTtftMs = okWires.reduce(
    (sum, w) => sum + Math.max(0, w.timings.ttftMs ?? w.timings.ttfbMs ?? 0),
    0,
  );
  const totalMs = round2(Math.max(durationMs, sumWireMs));
  const outTokens = usage?.outputTokens ?? 0;
  const effIn = usage ? effectiveInputTokens(usage, protocol) : 0;
  const e2eTps =
    outTokens > 0 && sumWireMs > 0
      ? round2(outTokens / (sumWireMs / 1000))
      : undefined;
  const prefillTps =
    effIn > 0 && sumTtftMs > 0 ? round2(effIn / (sumTtftMs / 1000)) : undefined;
  const decodeMs = Math.max(0, sumWireMs - sumTtftMs);
  const decodeTps =
    outTokens > 0 && decodeMs >= 10 && frameCount >= 2
      ? round2(outTokens / (decodeMs / 1000))
      : undefined;
  const tpotMs =
    outTokens > 1 && decodeMs >= 10 && frameCount >= 2
      ? round2(decodeMs / (outTokens - 1))
      : undefined;

  return {
    ttfbMs,
    ttftMs,
    decodeDurationMs: decodeMs > 0 ? round2(decodeMs) : undefined,
    totalMs,
    decodeTps,
    e2eTps,
    prefillTps,
    tpotMs,
    itlAvgMs,
    itlP50Ms,
    itlP95Ms,
    maxItlMs,
    stallCount,
    totalStallMs,
    frameCount,
    fakeStreamingDetected: false,
  };
}

function buildAgentAuthInjection(
  protocol: ProtocolId,
  apiKey: string,
  authScheme: AuthScheme | undefined,
  baseQueryParams: Record<string, string>,
): {
  overrideHeaders?: Record<string, string>;
  stripHeaders: readonly string[];
  queryParams: Record<string, string>;
} {
  const scheme = authScheme ?? getProtocolAdapter(protocol).defaultAuthScheme;
  if (scheme === "query-key") {
    return {
      overrideHeaders: undefined,
      stripHeaders: ALL_AUTH_HEADERS,
      queryParams: { ...baseQueryParams, key: apiKey },
    };
  }
  const overrideHeaders: Record<string, string> =
    scheme === "x-api-key"
      ? { "x-api-key": apiKey }
      : scheme === "api-key"
        ? { "api-key": apiKey }
        : scheme === "x-goog-api-key"
          ? { "x-goog-api-key": apiKey }
          : { authorization: `Bearer ${apiKey}` };
  return {
    overrideHeaders,
    stripHeaders: ALL_AUTH_HEADERS.filter((h) => !(h in overrideHeaders)),
    queryParams: baseQueryParams,
  };
}

export interface ExecuteSingleCaseParams {
  readonly runId: string;
  readonly seq: number;
  readonly def: SuiteCaseDefinition;
  readonly input: RunPlanInput;
  readonly conn: ResolvedConnection;
  readonly knownSecrets: readonly string[];
  readonly rubric: StandardRubric;
  readonly traceMode: TraceMode;
  readonly flakeRetries: number;
  readonly sandboxesDir: string;
  readonly store: Pick<
    RelayStore,
    | "dataDir"
    | "saveWireExchange"
    | "saveImage"
    | "saveCaseArtifact"
    | "getTargetByName"
  >;
  readonly proxySession: ProxySessionManager;
  readonly connectionResolver?: ConnectionResolver;
  readonly allowEnvRefs?: boolean;
  readonly allowCustomSandbox?: boolean;
  readonly onJudgeUsage?: (
    usd: number,
    usage: UsageMetrics,
    protocol?: ProtocolId,
  ) => void;
  readonly driverRegistry: DriverRegistry;
  readonly fingerprintRegistry: FingerprintProfileRegistry;
  readonly pricingContext?: PricingContext;
  readonly budgetGuard: BudgetGuard;
  readonly abortController: AbortController;
  readonly channel: RunEventChannel;
  readonly emitEvent: (event: RunEvent) => void;
  readonly onFingerprintReport: (report: FingerprintReport) => void;
}

export async function executeSingleCase(
  params: ExecuteSingleCaseParams,
): Promise<CaseResult> {
  const {
    runId,
    seq,
    def,
    input,
    conn,
    knownSecrets,
    rubric,
    traceMode,
    flakeRetries,
    sandboxesDir,
    store,
    proxySession,
    connectionResolver,
    allowEnvRefs,
    allowCustomSandbox,
    onJudgeUsage,
    driverRegistry,
    fingerprintRegistry,
    pricingContext,
    budgetGuard,
    abortController,
    channel,
    emitEvent,
    onFingerprintReport,
  } = params;

  emitEvent({
    seq: channel.nextSeq(),
    runId,
    timestamp: new Date().toISOString(),
    type: "case.started",
    caseId: def.caseId,
    suiteId: def.suiteId,
    protocol: def.protocol,
    driver: def.driver,
    model: def.model,
    title: def.title,
    ...(def.totalSteps ? { totalSteps: def.totalSteps } : {}),
  });

  const caseWires: WireExchange[] = [];
  const captured = new EventEmitter();
  const caseWireIds: string[] = [];
  const authScheme = conn.authOverrides[def.protocol];

  // Inject real credentials in memory at WireAuditProxy for ALL Agent SDK drivers
  // so subprocesses and disk configs never receive real API keys.
  const isAgentDriver = driverRegistry.get(def.driver).kind === "agent-sdk";
  const agentAuth = isAgentDriver
    ? buildAgentAuthInjection(
        def.protocol,
        conn.apiKey,
        authScheme,
        conn.queryParams,
      )
    : undefined;

  // Built-in forensic, boundary, thinking, long-context, prompt-integrity, and safety suites
  // intentionally craft probe-specific token budgets (e.g. 2048-16384 reasoning-truncation
  // retries, highBudget+1024 thinking caps, and oversized negative boundary checks) that must
  // not be clamped by generic TestSet/run `modelParams.maxTokens`.
  const UNCLAMPED_PROBE_SUITES = new Set([
    "negative",
    "fingerprint",
    "thinking",
    "long-context",
    "prompt-integrity",
    "safety",
  ]);
  const effectiveMaxOutputTokens =
    def.maxOutputTokens === null
      ? undefined
      : def.maxOutputTokens !== undefined
        ? def.maxOutputTokens
        : UNCLAMPED_PROBE_SUITES.has(def.suiteId)
          ? undefined
          : input.modelParams?.maxTokens;
  let meterExchange: ((wire: WireExchange) => void) | undefined;
  const { routeId, proxyBaseUrl } = proxySession.registerRoute({
    signal: abortController.signal,
    maxOutputTokens: effectiveMaxOutputTokens,
    runId,
    caseId: def.caseId,
    protocol: def.protocol,
    upstreamBaseUrl: conn.baseUrl,
    knownSecrets,
    extraHeaders: conn.headers,
    extraQueryParams: agentAuth ? agentAuth.queryParams : conn.queryParams,
    overrideHeaders: agentAuth?.overrideHeaders,
    stripHeaders: agentAuth?.stripHeaders,
    blockPrivateNetwork: proxySession.blockPrivateNetwork,
    traceMode,
    onExchange: (exchange) => {
      caseWires.push(exchange);
      caseWireIds.push(exchange.id);
      captured.emit("wire");
      store.saveWireExchange(exchange);
      meterExchange?.(exchange);
      emitEvent(
        buildWireCapturedEvent({
          seq: channel.nextSeq(),
          runId,
          caseId: def.caseId,
          exchange,
        }),
      );
    },
  });

  const started = performance.now();
  const priorDiagnostics: ErrorDiagnostic[] = [];
  const judgeRouteIds: string[] = [];
  const dynamicKnownSecrets: string[] = [...knownSecrets];
  let attempts = 0;
  let hadPriorFailure = false;
  let currentAttemptWireStart = 0;

  const resolveJudgeEndpoint = async (
    ref: AiJudgeRef,
  ): Promise<ResolvedJudgeEndpoint> => {
    const mode = ref.mode ?? (ref.targetName ? "target" : "self");
    if (mode === "self") {
      // Dedicated ::judge route isolates candidate wires, diagnostics, usage, and maxOutputTokens!
      const judgeProto: ProtocolId = ref.protocol ?? def.protocol;
      const judgeReg = proxySession.registerRoute({
        signal: abortController.signal,
        runId,
        caseId: `${def.caseId}::judge`,
        protocol: judgeProto,
        upstreamBaseUrl: conn.baseUrl,
        knownSecrets: dynamicKnownSecrets,
        extraHeaders: conn.headers,
        extraQueryParams: conn.queryParams,
        blockPrivateNetwork: proxySession.blockPrivateNetwork,
        traceMode,
        onExchange: (exchange) => {
          caseWireIds.push(exchange.id);
          store.saveWireExchange(exchange);
          emitEvent(
            buildWireCapturedEvent({
              seq: channel.nextSeq(),
              runId,
              caseId: def.caseId,
              exchange,
              labelSuffix: "AI judge",
            }),
          );
        },
      });
      judgeRouteIds.push(judgeReg.routeId);
      return {
        proxyBaseUrl: judgeReg.proxyBaseUrl,
        apiKey: conn.apiKey,
        protocol: judgeProto,
        authScheme: conn.authOverrides[judgeProto],
        model: ref.model ?? def.model,
        targetName: conn.targetName,
        pricingContext,
      };
    }
    if (!connectionResolver || !ref.targetName) {
      throw new LLMCheckError(
        "VALIDATION_ERROR",
        `Cannot resolve AI judge target "${ref.targetName ?? ""}"`,
      );
    }
    const savedJudgeTarget = store.getTargetByName(ref.targetName);
    const judgeProto: ProtocolId =
      ref.protocol ?? savedJudgeTarget?.protocols[0] ?? "openai-chat";
    const judgeModel = ref.model ?? savedJudgeTarget?.defaultModel ?? def.model;
    const judgePricing: PricingContext | undefined = savedJudgeTarget?.pricing
      ? { target: savedJudgeTarget.pricing }
      : undefined;
    const judgeConn = connectionResolver.resolve(
      { targetName: ref.targetName },
      { allowEnvRefs: allowEnvRefs ?? false },
    );
    const judgeSecrets = collectConnectionSecrets(judgeConn);
    for (const s of judgeSecrets) dynamicKnownSecrets.push(s);
    await validateOutboundUrl(judgeConn.baseUrl, {
      blockPrivateNetwork: proxySession.blockPrivateNetwork,
    });
    const judgeReg = proxySession.registerRoute({
      signal: abortController.signal,
      runId,
      caseId: `${def.caseId}::judge`,
      protocol: judgeProto,
      upstreamBaseUrl: judgeConn.baseUrl,
      knownSecrets: dynamicKnownSecrets,
      extraHeaders: judgeConn.headers,
      extraQueryParams: judgeConn.queryParams,
      blockPrivateNetwork: proxySession.blockPrivateNetwork,
      traceMode,
      onExchange: (exchange) => {
        caseWireIds.push(exchange.id);
        store.saveWireExchange(exchange);
        emitEvent(
          buildWireCapturedEvent({
            seq: channel.nextSeq(),
            runId,
            caseId: def.caseId,
            exchange,
            labelSuffix: "AI judge",
          }),
        );
      },
    });
    judgeRouteIds.push(judgeReg.routeId);
    return {
      proxyBaseUrl: judgeReg.proxyBaseUrl,
      apiKey: judgeConn.apiKey,
      protocol: judgeProto,
      authScheme: judgeConn.authOverrides[judgeProto],
      model: judgeModel,
      targetName: judgeConn.targetName,
      pricingContext: judgePricing,
    };
  };

  try {
    let finalOutcome: SuiteCaseOutcome | undefined;
    let finalAttemptWireStart = 0;
    let finalAttemptDurationMs = 0;

    for (let attempt = 1; attempt <= 1 + flakeRetries; attempt++) {
      attempts = attempt;
      const attemptStarted = performance.now();
      const charge = budgetGuard.beginAttempt(def.model, def.protocol);
      const wiresBeforeAttempt = caseWires.length;
      currentAttemptWireStart = wiresBeforeAttempt;
      if (
        def.suiteId === "long-task" &&
        (def.driver === "codex-sdk" || def.driver === "claude-agent-sdk")
      ) {
        let cumulative: UsageMetrics = {};
        meterExchange = (wire) => {
          cumulative = mergeUsage(cumulative, extractUsageFromWires([wire]));
          charge.reconcile(cumulative);
        };
      }

      let outcome: SuiteCaseOutcome;
      try {
        outcome = await def.run({
          runId,
          caseId: def.caseId,
          proxyBaseUrl,
          apiKey: conn.apiKey,
          protocol: def.protocol,
          authScheme,
          driverId: def.driver,
          model: def.model,
          dataDir: store.dataDir,
          sandboxesDir,
          plan: input,
          rubric,
          timeoutMs: def.timeoutMs,
          driverRegistry,
          fingerprintRegistry,
          pricingContext,
          signal: abortController.signal,
          onStep: (step) => {
            if (step.usage && !meterExchange) {
              charge.record(def.model, step.usage);
            }
            emitEvent({
              seq: channel.nextSeq(),
              runId,
              timestamp: new Date().toISOString(),
              type: "step.completed",
              caseId: def.caseId,
              stepIndex: step.stepIndex,
              totalSteps: def.totalSteps ?? input.longTask?.steps ?? 5,
              summary: redactSecretsInText(step.summary, dynamicKnownSecrets),
              durationMs: step.durationMs,
            });
          },
          recordUsage: (model, usage) => {
            charge.record(model, usage);
          },
          recordFixedCall: (model, fallbackUsd) => {
            charge.recordFixedCall(model, fallbackUsd);
          },
          recordJudgeUsage: (
            judgeModel,
            usage,
            judgeProtocol,
            judgePricing,
          ) => {
            budgetGuard.record(judgeModel, usage, judgeProtocol, judgePricing);
            const judgeUsd = estimateCostUsd(
              judgeModel,
              usage,
              judgeProtocol,
              judgePricing,
            );
            onJudgeUsage?.(judgeUsd, usage, judgeProtocol);
          },
          resolveJudgeEndpoint,
          allowCustomSandbox,
          saveImage: (bytes) => store.saveImage(runId, bytes),
          saveArtifact: (artifact) => {
            store.saveCaseArtifact(
              redactUnknownValue(artifact, dynamicKnownSecrets),
            );
          },
          getWireExchanges: () => [...caseWires],
          waitForWire: async (before, signal) => {
            if (caseWires.length <= before) {
              await once(captured, "wire", { signal });
            }
          },
        });

        charge.reconcile(outcome.usage);
      } catch (err) {
        if (err instanceof LLMCheckError) {
          const parsed = UsageMetricsSchema.safeParse(err.details?.usage);
          if (parsed.success) charge.reconcile(parsed.data);
        }
        throw err;
      } finally {
        meterExchange = undefined;
        const attemptWires = caseWires.slice(wiresBeforeAttempt);
        charge.reconcile(extractUsageFromWires(attemptWires));
        if (!charge.hasRecordedCharge()) {
          const localUsage = estimateLocalUsageFromWires(
            successfulWires(attemptWires),
            def.model,
          );
          if (localUsage) {
            charge.recordLocalFallback(def.model, localUsage);
          }
        }
      }

      finalOutcome = outcome;
      finalAttemptWireStart = wiresBeforeAttempt;
      finalAttemptDurationMs =
        Math.round((performance.now() - attemptStarted) * 100) / 100;
      const failedThisAttempt =
        outcome.status === "failed" || outcome.status === "error";
      const attemptWires = caseWires.slice(wiresBeforeAttempt);
      const hadTransientWireFailure = attemptWires.some(
        (w) =>
          Boolean(w.error) ||
          w.statusCode === 429 ||
          (w.statusCode !== undefined && w.statusCode >= 500),
      );
      const isDeterministicForensicTamper =
        def.suiteId === "fingerprint" &&
        outcome.fingerprintReport?.verdict ===
          "confirmed_tampered_or_substituted" &&
        outcome.fingerprintReport.layers.some((l) => l.status !== "skipped") &&
        !hadTransientWireFailure;
      if (
        failedThisAttempt &&
        !isDeterministicForensicTamper &&
        attempt <= flakeRetries &&
        !abortController.signal.aborted
      ) {
        hadPriorFailure = true;
        if (outcome.diagnostics) {
          priorDiagnostics.push(...outcome.diagnostics);
        }
        continue;
      }
      break;
    }

    const outcome = finalOutcome!;
    const durationMs = Math.round((performance.now() - started) * 100) / 100;
    if (outcome.fingerprintReport) {
      onFingerprintReport(
        redactUnknownValue(outcome.fingerprintReport, dynamicKnownSecrets),
      );
    }

    const lastWire = caseWires[caseWires.length - 1];
    const reproCurl = lastWire?.reproCurl;
    const resolvedRuleId =
      outcome.ruleId ?? findCatalogRuleForCase(def.caseId)?.ruleId;

    const mergedDiagnostics: ErrorDiagnostic[] = [
      ...priorDiagnostics,
      ...(outcome.diagnostics ?? []),
    ].map((d) => ({
      ...d,
      linkedWireId: d.linkedWireId ?? lastWire?.id,
      reproCurl: d.reproCurl ?? reproCurl,
    }));

    // Synthesize root-cause diagnostic from failing wire if case failed without explicit diagnostic
    if (
      mergedDiagnostics.length === 0 &&
      (outcome.status === "failed" || outcome.status === "error") &&
      lastWire &&
      ((lastWire.statusCode !== undefined && lastWire.statusCode >= 400) ||
        lastWire.error)
    ) {
      const synth = diagnoseResponseIssue({
        protocol: def.protocol,
        wire: lastWire,
        networkError: lastWire.error,
      });
      if (synth) {
        mergedDiagnostics.push({
          ...synth,
          linkedWireId: lastWire.id,
          reproCurl,
        });
      }
    }

    const finalStatus =
      hadPriorFailure &&
      (outcome.status === "passed" || outcome.status === "warning")
        ? "flaky"
        : outcome.status;

    const enrichedAssertions = outcome.assertions.map((a) => ({
      ...a,
      ruleId: a.ruleId ?? resolvedRuleId,
      linkedWireIds:
        a.linkedWireIds ??
        (!a.passed && caseWireIds.length > 0
          ? caseWireIds.slice(-3)
          : undefined),
      reproCurl: a.reproCurl ?? (!a.passed ? reproCurl : undefined),
    }));

    const highestSev = enrichedAssertions.some(
      (a) => !a.passed && a.severity === "critical",
    )
      ? "critical"
      : enrichedAssertions.some((a) => !a.passed && a.severity === "error")
        ? "error"
        : enrichedAssertions.some(
              (a) => !a.passed && a.severity === "warning",
            ) || finalStatus === "flaky"
          ? "warning"
          : "info";

    const finalAttemptWires = caseWires.slice(finalAttemptWireStart);
    const resolvedUsage = resolveCaseUsage(
      outcome.usage,
      finalAttemptWires,
      def.suiteId,
    );
    const resolvedMetrics = {
      ...(def.probeId ? { probeId: def.probeId } : {}),
      ...(def.required !== undefined ? { required: def.required } : {}),
      ...(def.weight !== undefined ? { weight: def.weight } : {}),
      ...(def.tags && def.tags.length > 0 ? { tags: [...def.tags] } : {}),
      ...backfillStepUsagesFromWires(
        outcome.metrics,
        finalAttemptWires,
        def.suiteId,
      ),
    };
    const resolvedWaterfall =
      outcome.waterfall ??
      synthesizeWaterfallFromWires(
        finalAttemptWires,
        finalAttemptDurationMs || durationMs,
        resolvedUsage,
        def.protocol,
      );

    return redactUnknownValue(
      {
        id: `case_${randomUUID().slice(0, 10)}`,
        runId,
        seq,
        suiteId: def.suiteId,
        caseId: def.caseId,
        title: def.title,
        protocol: def.protocol,
        driver: def.driver,
        model: def.model,
        status: finalStatus,
        severity: highestSev,
        attempts,
        ruleId: resolvedRuleId,
        durationMs,
        ttftMs: outcome.ttftMs ?? resolvedWaterfall?.ttftMs,
        maxItlMs: outcome.maxItlMs ?? resolvedWaterfall?.maxItlMs,
        tps: outcome.tps ?? resolvedWaterfall?.decodeTps,
        waterfall: resolvedWaterfall,
        usage: resolvedUsage,
        usageAudit: outcome.usageAudit,
        assertions: enrichedAssertions,
        diagnostics: mergedDiagnostics,
        metrics: resolvedMetrics,
        wireIds: caseWireIds,
        artifactId: outcome.artifactId,
        reproCurl,
        error: outcome.error,
        createdAt: new Date().toISOString(),
      },
      dynamicKnownSecrets,
    );
  } catch (err) {
    const durationMs = Math.round((performance.now() - started) * 100) / 100;
    const rawMsg = err instanceof Error ? err.message : String(err);
    const message = redactSecretsInText(rawMsg, dynamicKnownSecrets);
    const interruptedByRunAbort = abortController.signal.aborted;
    const code = interruptedByRunAbort
      ? budgetGuard.isExceeded()
        ? "BUDGET_EXCEEDED"
        : "CANCELLED"
      : err instanceof LLMCheckError
        ? err.code
        : "CASE_EXECUTION_ERROR";
    const isHealthyCompletedWire = (w: WireExchange): boolean =>
      !w.error &&
      w.statusCode !== undefined &&
      w.statusCode >= 200 &&
      w.statusCode < 300 &&
      !w.sseStats?.abortedByClient &&
      !w.sseStats?.abortedMidStream &&
      (!w.sseStats?.isEventStream || w.sseStats.hasDoneSentinel);

    const beforeWaitCount = caseWires.length;
    const prevLatest =
      beforeWaitCount > currentAttemptWireStart
        ? caseWires[beforeWaitCount - 1]
        : undefined;
    if (
      !interruptedByRunAbort &&
      (beforeWaitCount <= currentAttemptWireStart ||
        (prevLatest !== undefined && isHealthyCompletedWire(prevLatest)))
    ) {
      try {
        await once(captured, "wire", { signal: AbortSignal.timeout(300) });
      } catch {
        // No proxy wire finalized within 300ms (e.g. error occurred before sending a request)
      }
    }
    const candidateWire =
      caseWires.length > currentAttemptWireStart
        ? caseWires[caseWires.length - 1]
        : undefined;
    const failingWire =
      candidateWire &&
      (!isHealthyCompletedWire(candidateWire) ||
        caseWires.length > beforeWaitCount)
        ? candidateWire
        : undefined;
    const resolvedRuleId = findCatalogRuleForCase(def.caseId)?.ruleId;
    const diag = !interruptedByRunAbort
      ? diagnoseResponseIssue({
          protocol: def.protocol,
          wire: failingWire,
          networkError: message,
        })
      : undefined;
    const partialWaterfall =
      !interruptedByRunAbort &&
      failingWire?.statusCode !== undefined &&
      failingWire.statusCode >= 200 &&
      failingWire.statusCode < 300 &&
      (failingWire.sseStats?.frameCount ?? failingWire.sseFrames.length) > 0
        ? synthesizeWaterfallFromWires(
            [failingWire],
            failingWire.timings.totalMs,
            extractUsageFromWires([failingWire]),
            def.protocol,
          )
        : undefined;

    return redactUnknownValue(
      {
        id: `case_${randomUUID().slice(0, 10)}`,
        runId,
        seq,
        suiteId: def.suiteId,
        caseId: def.caseId,
        title: def.title,
        protocol: def.protocol,
        driver: def.driver,
        model: def.model,
        status: interruptedByRunAbort ? "skipped" : "error",
        severity: interruptedByRunAbort ? "info" : "error",
        attempts: Math.max(1, attempts),
        ruleId: resolvedRuleId,
        durationMs,
        ...(partialWaterfall
          ? {
              waterfall: partialWaterfall,
              maxItlMs: partialWaterfall.maxItlMs,
            }
          : {}),
        assertions: [
          {
            id: "execution",
            ruleId: resolvedRuleId,
            name: "Case execution completed",
            passed: interruptedByRunAbort,
            severity: interruptedByRunAbort ? "info" : "error",
            reproCurl: failingWire?.reproCurl,
            message: interruptedByRunAbort
              ? `Interrupted (${code}): ${message}`
              : message,
          },
        ],
        diagnostics: diag
          ? [
              {
                ...diag,
                linkedWireId: failingWire?.id,
                reproCurl: failingWire?.reproCurl,
              },
            ]
          : [],
        metrics: {
          ...(def.probeId ? { probeId: def.probeId } : {}),
          ...(def.required !== undefined ? { required: def.required } : {}),
          ...(def.weight !== undefined ? { weight: def.weight } : {}),
          ...(def.tags && def.tags.length > 0 ? { tags: [...def.tags] } : {}),
        },
        wireIds: caseWireIds,
        reproCurl: failingWire?.reproCurl,
        error: { code, message },
        createdAt: new Date().toISOString(),
      },
      dynamicKnownSecrets,
    );
  } finally {
    proxySession.unregisterRoute(routeId);
    for (const jid of judgeRouteIds) {
      proxySession.unregisterRoute(jid);
    }
  }
}

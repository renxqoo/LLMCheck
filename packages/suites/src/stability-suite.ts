import {
  mergeUsage,
  type AssertionResult,
  type ErrorDiagnostic,
  type ProtocolId,
  type RunPlanInput,
  type UsageMetrics,
} from "@llmcheck/spec";
import {
  computeLinearRegression,
  generateHighEntropyCorpus,
} from "@llmcheck/fingerprint";
import {
  computeLatencyDistribution,
  diagnoseResponseIssue,
} from "@llmcheck/protocols";
import { sendRaw } from "./helpers/raw-client.ts";
import {
  deriveStatusFromAssertions,
  type SuiteCaseDefinition,
} from "./types.ts";

interface BatchStats {
  total: number;
  ok: number;
  ttfts: number[];
  latencies: number[];
  usage: UsageMetrics;
  durationMs: number;
  statusCounts: Record<string, number>;
  errorBreakdown: Record<string, number>;
  sampleDiagnostics: ErrorDiagnostic[];
}

async function runConcurrentBatch(params: {
  readonly concurrency: number;
  readonly requestCount: number;
  readonly promptPrefix: string;
  readonly tag: string;
  readonly signal?: AbortSignal;
  readonly ctx: Parameters<SuiteCaseDefinition["run"]>[0];
}): Promise<BatchStats> {
  const { concurrency, requestCount, promptPrefix, tag, ctx } = params;
  const effSignal = params.signal ?? ctx.signal;
  const started = performance.now();
  const ttfts: number[] = [];
  const latencies: number[] = [];
  let ok = 0;
  let total = 0;
  let batchUsage: UsageMetrics = {};
  const statusCounts: Record<string, number> = {};
  const errorBreakdown: Record<string, number> = {};
  const sampleDiagnostics: ErrorDiagnostic[] = [];
  const seenDiagCats = new Set<string>();

  let nextIdx = 0;
  const worker = async () => {
    while (nextIdx < requestCount && !effSignal.aborted) {
      const idx = nextIdx++;
      total += 1;
      try {
        const resp = await sendRaw(
          ctx,
          {
            messages: [
              {
                role: "user",
                content: promptPrefix
                  ? `${promptPrefix}\n\nEcho token ${tag}_${idx}`
                  : `Echo token ${tag}_${idx}`,
              },
            ],
            maxTokens: ctx.plan.modelParams?.maxTokens ?? 512,
            temperature: ctx.plan.modelParams?.temperature,
            stream: true,
          },
          { signal: effSignal, timeoutMs: 30_000 },
        );
        batchUsage = mergeUsage(batchUsage, resp.usage, ctx.protocol);

        const codeKey = String(resp.statusCode);
        statusCounts[codeKey] = (statusCounts[codeKey] ?? 0) + 1;
        if (resp.ok && resp.text.trim().length > 0) {
          ok += 1;
          latencies.push(resp.totalMs);
          const effectiveTtft = resp.waterfall?.ttftMs ?? resp.ttftMs;
          if (effectiveTtft !== undefined) ttfts.push(effectiveTtft);
        } else if (resp.diagnostic) {
          const cat = resp.diagnostic.category;
          errorBreakdown[cat] = (errorBreakdown[cat] ?? 0) + 1;
          if (!seenDiagCats.has(cat) && sampleDiagnostics.length < 5) {
            seenDiagCats.add(cat);
            sampleDiagnostics.push(resp.diagnostic);
          }
        }
      } catch (err) {
        if (effSignal.aborted) {
          total = Math.max(0, total - 1);
          break;
        }
        statusCounts.ERR = (statusCounts.ERR ?? 0) + 1;
        const errMsg = err instanceof Error ? err.message : String(err);
        const diag = diagnoseResponseIssue({
          protocol: ctx.protocol,
          networkError: errMsg,
        });
        const cat = diag?.category ?? "NETWORK_TIMEOUT_OR_RESET";
        errorBreakdown[cat] = (errorBreakdown[cat] ?? 0) + 1;
        if (diag && !seenDiagCats.has(cat) && sampleDiagnostics.length < 5) {
          seenDiagCats.add(cat);
          sampleDiagnostics.push(diag);
        }
      }
    }
  };

  await Promise.all(
    Array.from(
      { length: Math.min(concurrency, Math.max(1, requestCount)) },
      () => worker(),
    ),
  );

  return {
    total,
    ok,
    ttfts,
    latencies,
    usage: batchUsage,
    durationMs: Math.max(1, performance.now() - started),
    statusCounts,
    errorBreakdown,
    sampleDiagnostics,
  };
}

function mergeCounts(
  target: Record<string, number>,
  source: Record<string, number>,
): void {
  for (const [k, v] of Object.entries(source)) {
    target[k] = (target[k] ?? 0) + v;
  }
}

function estimateStabilityTokens(plan?: RunPlanInput): {
  estimatedTokens: number;
  estimatedOutputTokens: number;
} {
  const opts = plan?.stability;
  const mode = opts?.mode ?? "waves";
  const pressure = opts?.contextPressureTokens ?? 0;
  let totalReqs: number;
  if (mode === "ramp-up") {
    const steps =
      opts?.rampConcurrencySteps && opts.rampConcurrencySteps.length > 0
        ? opts.rampConcurrencySteps
        : [2, 4, 8, 16];
    totalReqs = steps.reduce(
      (sum, c) => sum + Math.max(c, opts?.requestsPerWave ?? c * 2),
      0,
    );
  } else if (mode === "soak") {
    const concurrency = opts?.concurrency ?? 4;
    const perWave = Math.max(concurrency, opts?.requestsPerWave ?? 4);
    const estWaves = Math.max(
      1,
      Math.ceil((opts?.soakDurationMs ?? 3000) / 1000),
    );
    totalReqs = perWave * estWaves;
  } else {
    totalReqs = (opts?.requestsPerWave ?? 6) * (opts?.waves ?? 1);
  }
  const perReqIn = 40 + pressure;
  const perReqOut = Math.min(plan?.modelParams?.maxTokens ?? 128, 128);
  const estimatedOutputTokens = totalReqs * perReqOut;
  return {
    estimatedTokens: totalReqs * (perReqIn + perReqOut),
    estimatedOutputTokens,
  };
}

export function buildStabilitySuiteCases(params: {
  protocol: ProtocolId;
  model: string;
  plan?: RunPlanInput;
}): SuiteCaseDefinition[] {
  const { protocol, model, plan } = params;
  const est = estimateStabilityTokens(plan);
  return [
    {
      suiteId: "stability",
      caseId: `stability.${protocol}.concurrent_waves`,
      title: `[${protocol}] Concurrent wave / ramp-up knee / soak SLA availability & P50/P95/P99 latency`,
      protocol,
      driver: "raw",
      model,
      estimatedTokens: est.estimatedTokens,
      estimatedOutputTokens: est.estimatedOutputTokens,
      run: async (ctx) => {
        const opts = ctx.plan.stability;
        const mode = opts?.mode ?? "waves";
        const maxP95TtftMs =
          opts?.maxP95TtftMs ?? ctx.rubric.thresholds.maxP95TtftMs;
        const minSla = ctx.rubric.thresholds.minSlaAvailability;
        const contextPressureTokens = opts?.contextPressureTokens ?? 0;
        const promptPrefix =
          contextPressureTokens > 0
            ? generateHighEntropyCorpus({
                targetTokens: contextPressureTokens,
                model: ctx.model,
                seed: 0x57ab1117,
              }).text
            : "";

        const ttfts: number[] = [];
        const latencies: number[] = [];
        let okCount = 0;
        let totalCount = 0;
        let totalUsage: UsageMetrics = {};
        const statusCounts: Record<string, number> = {};
        const errorBreakdown: Record<string, number> = {};
        const sampleDiagnostics: ErrorDiagnostic[] = [];

        const recordBatch = (b: BatchStats) => {
          okCount += b.ok;
          totalCount += b.total;
          totalUsage = mergeUsage(totalUsage, b.usage, ctx.protocol);
          ttfts.push(...b.ttfts);
          latencies.push(...b.latencies);
          mergeCounts(statusCounts, b.statusCounts);
          mergeCounts(errorBreakdown, b.errorBreakdown);
          for (const d of b.sampleDiagnostics) {
            if (sampleDiagnostics.length < 5) sampleDiagnostics.push(d);
          }
        };

        // Mode-specific telemetry
        const rampSteps: Array<{
          concurrency: number;
          total: number;
          ok: number;
          availability: number;
          p95TtftMs?: number;
          rps: number;
          rateLimited: number;
        }> = [];
        let kneeConcurrency: number | null = null;
        let soakLatencyDriftSlope: number | undefined;
        let soakBuckets = 0;

        if (mode === "ramp-up") {
          const steps =
            opts?.rampConcurrencySteps && opts.rampConcurrencySteps.length > 0
              ? opts.rampConcurrencySteps
              : [2, 4, 8, 16];
          let baselineP95: number | undefined;
          for (let sIdx = 0; sIdx < steps.length; sIdx++) {
            if (ctx.signal.aborted) break;
            const cLevel = steps[sIdx]!;
            const reqs = Math.max(cLevel, opts?.requestsPerWave ?? cLevel * 2);
            const batch = await runConcurrentBatch({
              concurrency: cLevel,
              requestCount: reqs,
              promptPrefix,
              tag: `RAMP_C${cLevel}`,
              ctx,
            });
            recordBatch(batch);
            // Never record an aborted/empty partial step as a saturation knee
            if (ctx.signal.aborted && batch.total === 0) break;

            const stepAvail =
              batch.total > 0
                ? Math.round((batch.ok / batch.total) * 10_000) / 10_000
                : 0;
            const stepTtftDist = computeLatencyDistribution(batch.ttfts);
            const stepP95 = stepTtftDist.p95Ms;
            if (
              baselineP95 === undefined &&
              stepP95 !== undefined &&
              stepP95 > 0
            ) {
              baselineP95 = stepP95;
            }
            const rps =
              Math.round((batch.ok / (batch.durationMs / 1000)) * 100) / 100;
            const rateLimited = batch.statusCounts["429"] ?? 0;

            rampSteps.push({
              concurrency: cLevel,
              total: batch.total,
              ok: batch.ok,
              availability: stepAvail,
              p95TtftMs: stepP95,
              rps,
              rateLimited,
            });

            const p95Spiked =
              baselineP95 !== undefined &&
              stepP95 !== undefined &&
              stepP95 > Math.max(maxP95TtftMs, baselineP95 * 2.5);
            if (
              !ctx.signal.aborted &&
              kneeConcurrency === null &&
              (stepAvail < minSla || rateLimited > 0 || p95Spiked)
            ) {
              kneeConcurrency = cLevel;
            }
          }
        } else if (mode === "soak") {
          const concurrency = opts?.concurrency ?? 4;
          const soakDurationMs = opts?.soakDurationMs ?? 3000;
          const deadline = Date.now() + soakDurationMs;
          const soakSignal = AbortSignal.any([
            ctx.signal,
            AbortSignal.timeout(soakDurationMs),
          ]);
          const bucketAvgLatencies: Array<{ x: number; y: number }> = [];
          let waveIdx = 0;

          while (Date.now() < deadline && !soakSignal.aborted) {
            const batch = await runConcurrentBatch({
              concurrency,
              requestCount: Math.max(concurrency, opts?.requestsPerWave ?? 4),
              promptPrefix,
              tag: `SOAK_B${waveIdx}`,
              signal: soakSignal,
              ctx,
            });
            recordBatch(batch);
            if (batch.latencies.length > 0) {
              const avg =
                batch.latencies.reduce((a, b) => a + b, 0) /
                batch.latencies.length;
              bucketAvgLatencies.push({ x: waveIdx, y: avg });
            }
            if (batch.total > 0) waveIdx += 1;
            if (waveIdx >= 2000) break;
          }
          soakBuckets = waveIdx;
          soakLatencyDriftSlope =
            computeLinearRegression(bucketAvgLatencies)?.slope;
        } else {
          const concurrency = opts?.concurrency ?? 4;
          const requestsPerWave = opts?.requestsPerWave ?? 6;
          const waves = opts?.waves ?? 1;
          for (let w = 0; w < waves; w++) {
            if (ctx.signal.aborted) break;
            const batch = await runConcurrentBatch({
              concurrency,
              requestCount: requestsPerWave,
              promptPrefix,
              tag: `STAB_${w}`,
              ctx,
            });
            recordBatch(batch);
          }
        }

        if (ctx.signal.aborted && totalCount === 0) {
          return {
            status: "skipped",
            ruleId: "LC-STAB-001",
            assertions: [
              {
                id: "stability_aborted",
                ruleId: "LC-STAB-001",
                name: `Stability ${mode} probe aborted before completing any request`,
                passed: true,
                severity: "info",
                message: "Aborted before executing requests",
              },
            ],
            metrics: { mode, totalCount: 0, okCount: 0 },
          };
        }

        const ttftDist = computeLatencyDistribution(ttfts);
        const totalDist = computeLatencyDistribution(latencies);
        const availability =
          totalCount > 0
            ? Math.round((okCount / totalCount) * 10_000) / 10_000
            : 0;
        const p50Ttft = ttftDist.p50Ms;
        const p95Ttft = ttftDist.p95Ms;
        const p99Latency = totalDist.p99Ms;
        const minSlaPct = Math.round(minSla * 1000) / 10;

        const fmtMs = (v: number | undefined): string =>
          v !== undefined ? `${v}ms` : "n/a";
        const assertions: AssertionResult[] = [
          {
            id: "sla_availability",
            ruleId: "LC-STAB-001",
            name: `Concurrent availability >= ${minSlaPct}% (${mode})`,
            passed: availability >= minSla,
            severity: availability < 0.8 ? "critical" : "error",
            formula: "okCount / totalCount >= rubric.minSlaAvailability",
            threshold: `>= ${minSlaPct}%`,
            observedValue: `${Math.round(availability * 1000) / 10}%`,
            expected: `>= ${minSlaPct}%`,
            actual: `${Math.round(availability * 1000) / 10}% (${okCount}/${totalCount})`,
            message: `Completed ${okCount}/${totalCount} concurrent streaming requests in ${mode} mode (${JSON.stringify(statusCounts)})${kneeConcurrency !== null ? `, saturation knee at concurrency=${kneeConcurrency}` : ""}`,
          },
          {
            id: "p95_ttft_sla",
            ruleId: "LC-STAB-001",
            name: `P95 TTFT <= ${maxP95TtftMs}ms`,
            passed:
              ttftDist.count > 0 &&
              p95Ttft !== undefined &&
              p95Ttft <= maxP95TtftMs,
            severity: "warning",
            formula: "count(ttftMs) > 0 && p95(ttftMs) <= rubric.maxP95TtftMs",
            threshold: `<= ${maxP95TtftMs}ms`,
            observedValue: p95Ttft ?? "n/a",
            expected: `<= ${maxP95TtftMs}ms`,
            actual: `P50=${fmtMs(p50Ttft)}, P95=${fmtMs(p95Ttft)}, P99=${fmtMs(ttftDist.p99Ms)}`,
            message:
              ttftDist.count > 0
                ? `TTFT distribution: P50=${fmtMs(p50Ttft)}, P95=${fmtMs(p95Ttft)}, P99=${fmtMs(ttftDist.p99Ms)}`
                : "No valid TTFT samples recorded",
          },
        ];

        return {
          status: deriveStatusFromAssertions(assertions),
          ruleId: "LC-STAB-001",
          assertions,
          ttftMs: p50Ttft,
          diagnostics: sampleDiagnostics,
          usage: Object.keys(totalUsage).length > 0 ? totalUsage : undefined,
          metrics: {
            mode,
            availability,
            okCount,
            totalCount,
            contextPressureTokens,
            p50TtftMs: p50Ttft,
            p95TtftMs: p95Ttft,
            p99LatencyMs: p99Latency,
            ttftDistribution: ttftDist,
            totalLatencyDistribution: totalDist,
            statusCounts,
            errorBreakdown,
            ...(mode === "ramp-up" ? { rampSteps, kneeConcurrency } : {}),
            ...(mode === "soak" ? { soakBuckets, soakLatencyDriftSlope } : {}),
          },
        };
      },
    },
  ];
}

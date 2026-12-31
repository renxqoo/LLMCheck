import type { AssertionResult, ProtocolId, RunPlanInput } from "@llmcheck/spec";
import {
  computeAdaptiveTimeoutMs,
  computeLinearRegression,
  generateGlobalAggregationPrompt,
  generateImplicitSemanticNeedlePrompt,
  generateMultiPositionNeedlePrompt,
  generateMultiTurnLongContextMessages,
  generateTemporalOverridePrompt,
  isReasoningLengthTruncation,
  reportedEffectiveInputTokens,
  resolveContextDepths,
  runDeepContextSequenceSwap,
} from "@llmcheck/fingerprint";
import {
  createUsageTracker,
  type RawRequestInput,
  type UsageTracker,
} from "./helpers/raw-client.ts";
import {
  deriveStatusFromAssertions,
  type SuiteCaseDefinition,
  type SuiteExecutionContext,
} from "./types.ts";

function resolveLongContextDepths(plan: {
  longContext?: {
    profile?: "standard" | "extended" | "ultra" | "extreme";
    depths?: number[];
  };
  fingerprint?: {
    contextProfile?: "standard" | "extended" | "ultra" | "extreme";
    contextDepths?: number[];
  };
}): readonly number[] {
  const opts = plan.longContext;
  if (opts?.depths && opts.depths.length > 0) {
    return resolveContextDepths(opts.profile ?? "standard", opts.depths);
  }
  if (opts?.profile) {
    return resolveContextDepths(opts.profile, undefined);
  }
  if (
    plan.fingerprint?.contextDepths &&
    plan.fingerprint.contextDepths.length > 0
  ) {
    return resolveContextDepths(
      plan.fingerprint.contextProfile ?? "standard",
      plan.fingerprint.contextDepths,
    );
  }
  return resolveContextDepths(
    plan.fingerprint?.contextProfile ?? "standard",
    undefined,
  );
}

async function sendAdaptive(
  ctx: SuiteExecutionContext,
  tracker: UsageTracker,
  req: RawRequestInput,
  opts?: { readonly skipReasoningRetry?: boolean },
) {
  const timeoutMs = computeAdaptiveTimeoutMs({
    ...req,
    protocol: req.protocol ?? ctx.protocol,
    model: req.model ?? ctx.model,
    authScheme: req.authScheme ?? ctx.authScheme,
  });
  let resp = await tracker.send(req, { timeoutMs });
  if (
    !opts?.skipReasoningRetry &&
    isReasoningLengthTruncation(resp) &&
    (req.maxTokens ?? 0) < 2048 &&
    !ctx.signal.aborted
  ) {
    resp = await tracker.send({ ...req, maxTokens: 2048 }, { timeoutMs });
  }
  return resp;
}

export interface LongContextHeatmapCell {
  readonly depthTokens: number;
  readonly positionRatio: number;
  readonly label: string;
  readonly passed: boolean;
}

export function buildLongContextSuiteCases(params: {
  protocol: ProtocolId;
  model: string;
  plan?: RunPlanInput;
}): SuiteCaseDefinition[] {
  const { protocol, model, plan } = params;
  const estDepths = plan ? resolveLongContextDepths(plan) : [2000, 8000, 16000];
  const sumDepths = estDepths.reduce((a, b) => a + b, 0);
  const maxEstDepth = estDepths[estDepths.length - 1] ?? 16_000;
  const heatmapOut = estDepths.length * 256;
  const reasoningOut = 3 * 128;
  const multiTurnOut = 2 * 256;

  return [
    {
      suiteId: "long-context",
      caseId: `long_context.${protocol}.depth_position_heatmap`,
      title: `[${protocol}] 2D Depth x Position needle heatmap, 3-curve linearity & binary ECL cliff finder`,
      protocol,
      driver: "raw",
      model,
      estimatedTokens: sumDepths + heatmapOut,
      estimatedOutputTokens: heatmapOut,
      totalSteps: estDepths.length,
      run: async (ctx) => {
        const opts = ctx.plan.longContext;
        const depths = resolveLongContextDepths(ctx.plan);
        const positions = opts?.positions ?? [0.05, 0.25, 0.5, 0.75, 0.95];
        const seedBase = opts?.seed ?? 0x2026c0de;
        const tracker = createUsageTracker(ctx);

        const cells: LongContextHeatmapCell[] = [];
        const depthCurves: Array<{
          depthTokens: number;
          measuredTokens: number;
          httpOk: boolean;
          recallRate: number;
          reportedInputTokens?: number;
          ttftMs?: number;
        }> = [];
        let lastOkDepth = 0;
        let firstFailDepth: number | null = null;
        let httpErrorDepths = 0;

        for (let dIdx = 0; dIdx < depths.length; dIdx++) {
          if (ctx.signal.aborted) break;
          const depthTokens = depths[dIdx]!;
          const spec = generateMultiPositionNeedlePrompt({
            targetTokens: depthTokens,
            positions,
            model: ctx.model,
            seed: seedBase + dIdx * 97,
          });
          const resp = await sendAdaptive(ctx, tracker, {
            messages: [{ role: "user", content: spec.prompt }],
            maxTokens: 512,
            temperature: 0,
          });

          if (!resp.ok) httpErrorDepths += 1;
          let hits = 0;
          for (const n of spec.needles) {
            const ok = resp.ok && resp.text.includes(n.passkey);
            if (ok) hits += 1;
            cells.push({
              depthTokens,
              positionRatio: n.positionRatio,
              label: n.label,
              passed: ok,
            });
          }
          const recallRate =
            spec.needles.length > 0
              ? Math.round((hits / spec.needles.length) * 10_000) / 10_000
              : 0;
          depthCurves.push({
            depthTokens,
            measuredTokens: spec.measuredTokens,
            httpOk: resp.ok,
            recallRate,
            reportedInputTokens: resp.ok
              ? reportedEffectiveInputTokens(resp.usage, ctx.protocol)
              : undefined,
            ttftMs: resp.ok
              ? (resp.waterfall?.ttftMs ?? resp.ttftMs)
              : undefined,
          });
          ctx.onStep?.({
            stepIndex: dIdx,
            action: `needle_depth_${depthTokens}`,
            toolCallsCount: 0,
            durationMs: Math.round(resp.totalMs),
            ok: resp.ok && recallRate >= 0.8,
            summary: `Depth ~${depthTokens} tok: ${resp.ok ? `recall ${Math.round(recallRate * 100)}% (${hits}/${spec.needles.length})` : `HTTP ${resp.statusCode}`}`,
          });

          if (resp.ok && recallRate >= 0.8) {
            lastOkDepth = depthTokens;
          } else if (resp.ok && firstFailDepth === null) {
            firstFailDepth = depthTokens;
          }
        }

        // Truncation pattern attribution computed ONLY across HTTP-2xx degraded depths
        // so transient HTTP 429/5xx failures are never misattributed as context truncation.
        const degradedDepthSet = new Set(
          depthCurves
            .filter((d) => d.httpOk && d.recallRate < 0.9)
            .map((d) => d.depthTokens),
        );
        const attrCells =
          degradedDepthSet.size > 0
            ? cells.filter((c) => degradedDepthSet.has(c.depthTokens))
            : cells;
        const headCells = attrCells.filter((c) => c.positionRatio <= 0.15);
        const midCells = attrCells.filter(
          (c) => c.positionRatio > 0.15 && c.positionRatio < 0.85,
        );
        const tailCells = attrCells.filter((c) => c.positionRatio >= 0.85);
        const passRate = (arr: LongContextHeatmapCell[]) =>
          arr.length > 0 ? arr.filter((c) => c.passed).length / arr.length : 1;
        const headRate = passRate(headCells);
        const midRate = passRate(midCells);
        const tailRate = passRate(tailCells);

        const truncationPattern =
          degradedDepthSet.size === 0
            ? "none"
            : headRate < 0.5 && tailRate >= 0.8
              ? "head_truncation"
              : tailRate < 0.5 && headRate >= 0.8
                ? "tail_truncation"
                : midRate < 0.5 && headRate >= 0.8 && tailRate >= 0.8
                  ? "middle_compression"
                  : "full_collapse";

        // Budget-bounded binary search for Effective Context Length (ECL) cliff.
        // Only treat the max tested depth as proven ECL when every depth returned HTTP 2xx cleanly.
        const okDepthCountAll = depthCurves.filter((d) => d.httpOk).length;
        const httpErrorCountAll = depthCurves.length - okDepthCountAll;
        let effectiveContextTokens: number | null =
          firstFailDepth === null &&
          okDepthCountAll > 0 &&
          httpErrorCountAll === 0
            ? (depths[depths.length - 1] ?? null)
            : lastOkDepth > 0
              ? lastOkDepth
              : null;
        const eclTrace: Array<{
          depthTokens: number;
          recallRate: number;
          reportedInputTokens?: number;
        }> = [];
        if (
          opts?.enableBinaryEcl !== false &&
          firstFailDepth !== null &&
          !ctx.signal.aborted
        ) {
          let lo = Math.max(512, lastOkDepth);
          let hi = firstFailDepth;
          const maxSteps = Math.min(opts?.maxEclSteps ?? 4, 6);
          for (let step = 0; step < maxSteps && hi - lo >= 512; step++) {
            if (ctx.signal.aborted) break;
            const mid = Math.round((lo + hi) / 2);
            const probe = generateMultiPositionNeedlePrompt({
              targetTokens: mid,
              positions: [0.1, 0.5, 0.9],
              model: ctx.model,
              seed: seedBase + 900 + step * 31,
            });
            const resp = await sendAdaptive(ctx, tracker, {
              messages: [{ role: "user", content: probe.prompt }],
              maxTokens: 256,
              temperature: 0,
            });
            const hits = probe.needles.filter(
              (n) => resp.ok && resp.text.includes(n.passkey),
            ).length;
            const rr = hits / probe.needles.length;
            eclTrace.push({
              depthTokens: mid,
              recallRate: Math.round(rr * 1000) / 1000,
              reportedInputTokens: resp.ok
                ? reportedEffectiveInputTokens(resp.usage, ctx.protocol)
                : undefined,
            });
            if (rr >= 0.8) {
              lo = mid;
              effectiveContextTokens = mid;
            } else {
              hi = mid;
            }
          }
        }

        const billingPoints = depthCurves
          .filter((d) => d.httpOk && d.reportedInputTokens !== undefined)
          .map((d) => ({ x: d.measuredTokens, y: d.reportedInputTokens! }));
        const billingReg = computeLinearRegression(billingPoints);
        const minR2 = ctx.rubric.thresholds.minContextLinearityR2;
        const okDepthCount = depthCurves.filter((d) => d.httpOk).length;
        const linearityOk =
          depths.length < 2
            ? okDepthCount > 0
            : billingReg !== undefined &&
              billingReg.slope >= 0.65 &&
              (billingPoints.length < 3 || billingReg.r2 >= minR2);

        const overallRecall =
          cells.length > 0
            ? Math.round(
                (cells.filter((c) => c.passed).length / cells.length) * 10_000,
              ) / 10_000
            : 0;

        const assertions: AssertionResult[] = [
          {
            id: "heatmap_recall",
            ruleId: "LC-LCTX-001",
            name: `2D Depth x Position needle recall >= 90% (${depths.length} depths x ${positions.length} positions)`,
            passed: overallRecall >= 0.9,
            severity: overallRecall < 0.7 ? "critical" : "error",
            formula: "passedCells / totalCells >= 0.90",
            threshold: ">= 90%",
            observedValue: `${Math.round(overallRecall * 100)}%`,
            expected: ">= 90% recall across all depths and positions",
            actual: `${Math.round(overallRecall * 100)}% (head=${Math.round(headRate * 100)}%, mid=${Math.round(midRate * 100)}%, tail=${Math.round(tailRate * 100)}%, pattern=${truncationPattern}, ECL~${effectiveContextTokens ?? "n/a"})`,
            message:
              overallRecall >= 0.9
                ? `2D heatmap passed (${Math.round(overallRecall * 100)}% recall, ECL >= ${effectiveContextTokens ?? depths[depths.length - 1]} tokens)`
                : `Long-context degradation detected (${truncationPattern}, recall=${Math.round(overallRecall * 100)}%, estimated ECL=${effectiveContextTokens ?? "n/a"} tokens)`,
          },
          {
            id: "context_billing_linearity",
            ruleId: "LC-LCTX-001",
            name: `Reported input_tokens scales linearly with context depth (slope >= 0.65, R² >= ${minR2})`,
            passed: linearityOk,
            severity: "error",
            expected: `slope >= 0.65 and R² >= ${minR2}`,
            actual: billingReg
              ? `slope=${billingReg.slope}, R²=${billingReg.r2}`
              : "insufficient billing points",
            message: linearityOk
              ? `Billing linearity healthy (${billingReg ? `slope=${billingReg.slope}, R²=${billingReg.r2}` : "n/a"})`
              : `Context billing cliff detected (slope=${billingReg?.slope}, R²=${billingReg?.r2}) — relay likely capping context window`,
          },
        ];

        return {
          status: deriveStatusFromAssertions(assertions),
          ruleId: "LC-LCTX-001",
          assertions,
          usage: tracker.usage(),
          metrics: {
            depths,
            positions,
            overallRecall,
            headRate,
            midRate,
            tailRate,
            truncationPattern,
            effectiveContextTokens,
            eclTrace,
            billingLinearity: billingReg,
            depthCurves,
            httpErrorDepths,
            heatmapCells: cells,
          },
        };
      },
    },
    {
      suiteId: "long-context",
      caseId: `long_context.${protocol}.implicit_reasoning_and_aggregation`,
      title: `[${protocol}] Full-depth implicit semantic multi-hop, global 4-point aggregation & temporal override`,
      protocol,
      driver: "raw",
      model,
      estimatedTokens: maxEstDepth * 3 + reasoningOut,
      estimatedOutputTokens: reasoningOut,
      totalSteps: 3,
      run: async (ctx) => {
        const opts = ctx.plan.longContext;
        const depths = resolveLongContextDepths(ctx.plan);
        const maxDepth = depths[depths.length - 1] ?? 16_000;
        const seedBase = (opts?.seed ?? 0x2026c0de) ^ 0x4444;
        const tracker = createUsageTracker(ctx);

        const assertions: AssertionResult[] = [];
        const metrics: Record<string, unknown> = {
          targetDepthTokens: maxDepth,
        };

        // 1. Implicit semantic multi-hop (NoLiMa anti-RAG style)
        if (opts?.enableMultiHop !== false && !ctx.signal.aborted) {
          const sem = generateImplicitSemanticNeedlePrompt({
            targetTokens: maxDepth,
            model: ctx.model,
            seed: seedBase + 1,
          });
          const resp = await sendAdaptive(ctx, tracker, {
            messages: [{ role: "user", content: sem.prompt }],
            maxTokens: 128,
            temperature: 0,
          });
          const ok =
            resp.ok &&
            (resp.text.toUpperCase().includes(sem.expectedAnswerTag) ||
              resp.text
                .replace(/,/g, "")
                .includes(String(sem.expectedCeiling)));
          metrics.implicitSemanticPassed = ok;
          ctx.onStep?.({
            stepIndex: 0,
            action: "implicit_semantic_multihop",
            toolCallsCount: 0,
            durationMs: Math.round(resp.totalMs),
            ok,
            summary: `Implicit semantic multi-hop (~${maxDepth} tok): ${ok ? "passed" : "failed"}`,
          });
          assertions.push({
            id: "implicit_semantic_multihop",
            ruleId: "LC-LCTX-002",
            name: `Implicit tag-free semantic multi-hop passed at ~${maxDepth} tokens`,
            passed: ok,
            severity: "error",
            expected: sem.expectedAnswerTag,
            actual: resp.ok
              ? resp.text.slice(0, 80)
              : `HTTP ${resp.statusCode}`,
            message: ok
              ? `Solved tag-free 3-hop semantic reasoning (${sem.expectedAnswerTag}) at ~${maxDepth} tokens`
              : `Failed tag-free semantic multi-hop at ~${maxDepth} tokens (expected ${sem.expectedAnswerTag})`,
          });
        }

        // 2. Global 4-point aggregation (defeats top-K RAG chunking)
        if (opts?.enableAggregation !== false && !ctx.signal.aborted) {
          const agg = generateGlobalAggregationPrompt({
            targetTokens: maxDepth,
            model: ctx.model,
            seed: seedBase + 2,
          });
          const resp = await sendAdaptive(ctx, tracker, {
            messages: [{ role: "user", content: agg.prompt }],
            maxTokens: 128,
            temperature: 0,
          });
          const expectedTag = `SUM-${agg.expectedTotal}`;
          const ok =
            resp.ok &&
            (resp.text.toUpperCase().includes(expectedTag) ||
              resp.text.replace(/,/g, "").includes(String(agg.expectedTotal)));
          metrics.globalAggregationPassed = ok;
          ctx.onStep?.({
            stepIndex: 1,
            action: "global_4point_aggregation",
            toolCallsCount: 0,
            durationMs: Math.round(resp.totalMs),
            ok,
            summary: `Global 4-point aggregation (~${maxDepth} tok): ${ok ? "passed" : "failed"}`,
          });
          assertions.push({
            id: "global_4point_aggregation",
            ruleId: "LC-LCTX-002",
            name: `Global 4-point distributed ledger aggregation passed at ~${maxDepth} tokens`,
            passed: ok,
            severity: "error",
            expected: expectedTag,
            actual: resp.ok
              ? resp.text.slice(0, 80)
              : `HTTP ${resp.statusCode}`,
            message: ok
              ? `Accurately aggregated all 4 distributed entries (${expectedTag}) at ~${maxDepth} tokens`
              : `Failed global distributed aggregation at ~${maxDepth} tokens (expected ${expectedTag})`,
          });
        }

        // 3. Temporal state override at full max depth
        if (opts?.enableTemporalOverride !== false && !ctx.signal.aborted) {
          const temp = generateTemporalOverridePrompt({
            targetTokens: maxDepth,
            model: ctx.model,
            seed: seedBase + 3,
          });
          const resp = await sendAdaptive(ctx, tracker, {
            messages: [{ role: "user", content: temp.prompt }],
            maxTokens: 128,
            temperature: 0,
          });
          const ok = resp.ok && resp.text.includes(temp.finalCode);
          metrics.temporalOverridePassed = ok;
          ctx.onStep?.({
            stepIndex: 2,
            action: "temporal_override",
            toolCallsCount: 0,
            durationMs: Math.round(resp.totalMs),
            ok,
            summary: `Temporal override recall (~${maxDepth} tok): ${ok ? "passed" : "failed"}`,
          });
          assertions.push({
            id: "full_depth_temporal_override",
            ruleId: "LC-LCTX-002",
            name: `Chronological temporal override recall passed at ~${maxDepth} tokens`,
            passed: ok,
            severity: "error",
            expected: temp.finalCode,
            actual: resp.ok
              ? resp.text.slice(0, 80)
              : `HTTP ${resp.statusCode}`,
            message: ok
              ? `Tracked final chronological override (${temp.finalCode}) at ~${maxDepth} tokens`
              : `Failed chronological temporal override at ~${maxDepth} tokens (expected ${temp.finalCode})`,
          });
        }

        return {
          status: deriveStatusFromAssertions(assertions),
          ruleId: "LC-LCTX-002",
          assertions,
          usage: tracker.usage(),
          metrics,
        };
      },
    },
    {
      suiteId: "long-context",
      caseId: `long_context.${protocol}.multi_turn_and_swap`,
      title: `[${protocol}] Multi-turn long conversation retention & deep-context Detector v3 swap check`,
      protocol,
      driver: "raw",
      model,
      estimatedTokens: maxEstDepth * 2 + multiTurnOut,
      estimatedOutputTokens: multiTurnOut,
      totalSteps: 2,
      run: async (ctx) => {
        const opts = ctx.plan.longContext;
        const depths = resolveLongContextDepths(ctx.plan);
        const maxDepth = depths[depths.length - 1] ?? 16_000;
        const seedBase = (opts?.seed ?? 0x2026c0de) ^ 0x9999;
        const tracker = createUsageTracker(ctx);

        const mt = generateMultiTurnLongContextMessages({
          targetTokens: maxDepth,
          turns: 6,
          model: ctx.model,
          seed: seedBase,
        });

        const assertions: AssertionResult[] = [];
        const metrics: Record<string, unknown> = {
          targetDepthTokens: maxDepth,
          turnCount: mt.messages.length / 2,
        };

        // 1. Multi-turn early+late anchor recall (catches sliding-window turn dropping)
        if (
          opts?.enableMultiTurnAccumulation !== false &&
          !ctx.signal.aborted
        ) {
          const resp = await sendAdaptive(ctx, tracker, {
            messages: [
              ...mt.messages,
              {
                role: "user",
                content:
                  "State BOTH the opening turn early verification key and the closing turn late verification key from our conversation above.",
              },
            ],
            maxTokens: 256,
            temperature: 0,
          });
          const hasEarly = resp.ok && resp.text.includes(mt.earlyCode);
          const hasLate = resp.ok && resp.text.includes(mt.lateCode);
          metrics.multiTurnEarlyRecalled = hasEarly;
          metrics.multiTurnLateRecalled = hasLate;
          ctx.onStep?.({
            stepIndex: 0,
            action: "multi_turn_retention",
            toolCallsCount: 0,
            durationMs: Math.round(resp.totalMs),
            ok: hasEarly && hasLate,
            summary: `Multi-turn retention (~${maxDepth} tok): early=${hasEarly}, late=${hasLate}`,
          });
          assertions.push({
            id: "multi_turn_retention",
            ruleId: "LC-LCTX-003",
            name: `Multi-turn conversation retained opening & closing keys across ~${maxDepth} tokens`,
            passed: hasEarly && hasLate,
            severity: "error",
            expected: `${mt.earlyCode} and ${mt.lateCode}`,
            actual: `early=${hasEarly}, late=${hasLate}`,
            message:
              hasEarly && hasLate
                ? "Retained both Turn 1 and final turn verification keys without turn eviction"
                : `Multi-turn eviction detected (early=${hasEarly}, late=${hasLate})`,
          });
        }

        // 2. Deep-context Detector v3 sequence swap check (delegated to @llmcheck/fingerprint)
        if (opts?.enableMidTurnSwapSequence !== false && !ctx.signal.aborted) {
          const swap = await runDeepContextSequenceSwap({
            protocol: ctx.protocol,
            claimedModel: ctx.model,
            deepPrefixMessages: mt.messages,
            dataDir: ctx.dataDir,
            signal: ctx.signal,
            send: (req) =>
              sendAdaptive(ctx, tracker, req, { skipReasoningRetry: true }),
          });

          if (swap.evaluated) {
            ctx.onStep?.({
              stepIndex: 1,
              action: "deep_context_sequence_swap",
              toolCallsCount: 0,
              durationMs: 0,
              ok: !swap.swapDetected,
              summary: `Deep-context swap check (${swap.mode}): top1=${swap.deepTop1 ?? "n/a"}, swap=${swap.swapDetected}`,
            });
            if (
              swap.shortTop1 !== undefined ||
              swap.shortMargin !== undefined
            ) {
              metrics.shortSequenceTop1 = swap.shortTop1;
              metrics.shortSequenceMargin = swap.shortMargin;
            }
            metrics.deepSequenceCheckMode = swap.mode;
            metrics.deepSequenceTop1 = swap.deepTop1;
            metrics.deepSequenceMargin = swap.deepMargin;
            metrics.deepSequenceSwapDetected = swap.swapDetected;
            assertions.push({
              id: "deep_context_sequence_swap",
              ruleId: "LC-LCTX-003",
              name: `Deep-context (~${maxDepth} tok) Detector v3 sequence identity remains consistent (${swap.mode})`,
              passed: !swap.swapDetected,
              severity:
                swap.isRealBankModel || swap.deepDecision === "not_model"
                  ? "critical"
                  : "error",
              expected: swap.expectedLabel,
              actual: `${swap.deepTop1 ?? swap.deepDecision ?? "n/a"} (margin=${swap.deepMargin ?? "n/a"})`,
              message: swap.swapDetected
                ? `Deep-context sequence identity switched from "${swap.expectedLabel}" to "${swap.deepTop1 ?? swap.deepDecision ?? "n/a"}" at ~${maxDepth} tokens — mid-conversation model swap detected`
                : `Deep-context sequence identity stayed consistent (${swap.mode}: "${swap.deepTop1 ?? "n/a"}")`,
            });
          }
        }

        if (assertions.length === 0) {
          assertions.push({
            id: "long_context_mt_skipped",
            ruleId: "LC-LCTX-003",
            name: "Multi-turn long-context probes executed",
            passed: true,
            severity: "info",
            message: "All sub-checks disabled in options",
          });
        }

        return {
          status: deriveStatusFromAssertions(assertions),
          ruleId: "LC-LCTX-003",
          assertions,
          usage: tracker.usage(),
          metrics,
        };
      },
    },
  ];
}

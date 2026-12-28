import type { AssertionResult, ProtocolId } from "@llmcheck/spec";
import {
  countTokensForModel,
  effectiveInputTokens,
  type NormalizedResponse,
} from "@llmcheck/protocols";
import { sendRaw } from "../helpers/raw-client.ts";
import {
  deriveStatusFromAssertions,
  type SuiteCaseDefinition,
} from "../types.ts";

export function buildPromptCacheCase(
  protocol: ProtocolId,
  model: string,
): SuiteCaseDefinition {
  return {
    suiteId: "usage",
    caseId: `usage.${protocol}.prompt_cache`,
    title: `[${protocol}] Prompt caching authenticity & 3-turn TTFT speedup`,
    protocol,
    driver: "raw",
    model,
    estimatedTokens: 9000,
    run: async (ctx) => {
      const sharedSystem =
        "SYSTEM SPECIFICATION ARCHIVE:\n" +
        Array.from(
          { length: 140 },
          (_, i) =>
            `Rule #${i + 1}: Subsystem S${i} enforces deterministic wire logging, strict UTF-8 validation, zero secret leakage, and bounded timeout budgets.`,
        ).join("\n");

      const questions = [
        "Which subsystem is mentioned in Rule #10? Reply with S9 only.",
        "Which subsystem is mentioned in Rule #25? Reply with S24 only.",
        "Which subsystem is mentioned in Rule #10? Reply with S9 only.",
      ];
      const turns: NormalizedResponse[] = [];
      for (const q of questions) {
        const resp = await sendRaw(
          ctx,
          {
            system: sharedSystem,
            messages: [{ role: "user", content: q }],
            maxTokens: ctx.plan.modelParams?.maxTokens ?? 256,
            temperature: ctx.plan.modelParams?.temperature,
            stream: true,
            promptCache: true,
          },
          { timeoutMs: 45_000 },
        );
        turns.push(resp);
      }

      const turn1 = turns[0]!;
      const turn2 = turns[1]!;
      const turn3 = turns[2]!;
      const allTurnsOk = turns.every((t) => t.ok);
      const cacheReadTokens = Math.max(
        turn2.usage.cacheReadInputTokens ?? 0,
        turn3.usage.cacheReadInputTokens ?? 0,
      );
      const cacheHitObserved = allTurnsOk && cacheReadTokens > 0;
      const t1Metric = turn1.ttftMs ?? turn1.totalMs;
      const bestWarmMetric = Math.min(
        turn2.ttftMs ?? turn2.totalMs,
        turn3.ttftMs ?? turn3.totalMs,
      );
      const speedupRatio =
        allTurnsOk && t1Metric > 0 && bestWarmMetric > 0
          ? Math.round((t1Metric / bestWarmMetric) * 100) / 100
          : undefined;
      const minSpeedup = ctx.rubric.thresholds.minCacheSpeedupRatio;
      const fakeCacheSuspected =
        cacheHitObserved &&
        speedupRatio !== undefined &&
        t1Metric >= 25 &&
        speedupRatio < minSpeedup;
      const localSys = countTokensForModel(sharedSystem, ctx.model);
      const warmTotalInput = Math.max(
        1,
        effectiveInputTokens(turn2.usage, ctx.protocol) || localSys.tokens,
      );
      const cacheSavingsPct = cacheHitObserved
        ? Math.min(
            90,
            Math.round(
              (Math.min(cacheReadTokens, warmTotalInput) / warmTotalInput) *
                90 *
                10,
            ) / 10,
          )
        : 0;

      const assertions: AssertionResult[] = [
        {
          id: "cache_turns_http_ok",
          ruleId: "LC-USAGE-002",
          name: "All 3 prompt cache turns returned HTTP 2xx",
          passed: allTurnsOk,
          severity: "critical",
          expected: "HTTP 2xx on all 3 turns",
          actual: turns.map((t, i) => `t${i + 1}=${t.statusCode}`).join(", "),
          message: allTurnsOk
            ? "All 3 prompt cache turns succeeded"
            : `One or more cache probe turns failed (${turns.map((t) => t.statusCode).join("/")})`,
        },
        {
          id: "cache_read_reported",
          ruleId: "LC-USAGE-002",
          name: "Warm identical-prefix turns report cache_read_input_tokens / cached_tokens > 0",
          passed: cacheHitObserved,
          severity: "warning",
          expected: "cacheReadInputTokens > 0 on turn 2 or 3",
          actual: `turn1_write=${turn1.usage.cacheCreationInputTokens ?? 0}, warm_read=${cacheReadTokens}`,
          message: cacheHitObserved
            ? `Observed prompt cache read hit (${cacheReadTokens} tokens)`
            : "No prompt cache hit reported across 3 repeated >2k token prefix requests",
        },
        {
          id: "cache_real_speedup",
          ruleId: "LC-USAGE-002",
          name: "Cache hit is backed by TTFT speedup (anti-fake cache field)",
          passed: !fakeCacheSuspected,
          severity: "error",
          expected: "warm TTFT faster than cold TTFT when cache read reported",
          actual: `cold=${Math.round(t1Metric)}ms, bestWarm=${Math.round(bestWarmMetric)}ms, speedup=${speedupRatio ?? "n/a"}x`,
          message: fakeCacheSuspected
            ? `Suspicious fake prompt cache: reported ${cacheReadTokens} cached tokens without TTFT speedup`
            : `TTFT profile consistent (cold=${Math.round(t1Metric)}ms -> warm=${Math.round(bestWarmMetric)}ms)`,
        },
      ];

      return {
        status: deriveStatusFromAssertions(assertions),
        ruleId: "LC-USAGE-002",
        assertions,
        waterfall: turn2.waterfall,
        diagnostics: turns
          .map((t) => t.diagnostic)
          .filter((d): d is NonNullable<typeof d> => Boolean(d)),
        usage: {
          inputTokens: turns.reduce(
            (s, r) => s + (r.usage.inputTokens ?? 0),
            0,
          ),
          outputTokens: turns.reduce(
            (s, r) => s + (r.usage.outputTokens ?? 0),
            0,
          ),
          cacheCreationInputTokens: turn1.usage.cacheCreationInputTokens,
          cacheReadInputTokens: cacheReadTokens,
        },
        usageAudit: {
          reported: turn2.usage,
          estimatedLocalInputTokens: localSys.tokens,
          estimatedLocalOutputTokens: countTokensForModel(turn2.text, ctx.model)
            .tokens,
          tokenizerMethod: localSys.method,
          tokenizerConfidence: localSys.confidence,
          cacheReadObserved: cacheHitObserved,
          cacheSpeedupRatio: speedupRatio,
          cacheSavingsPct,
          anomalies: fakeCacheSuspected
            ? ["Suspected fabricated cache_read tokens without TTFT speedup"]
            : [],
        },
      };
    },
  };
}

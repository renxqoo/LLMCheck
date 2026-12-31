import { createHash, randomBytes } from "node:crypto";
import type { AssertionResult, ProtocolId, UsageMetrics } from "@llmcheck/spec";
import {
  computeVerifiedCacheSavingsPct,
  countTokensForModel,
  effectiveInputTokens,
  mergeUsage,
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
    estimatedOutputTokens: 120,
    run: async (ctx) => {
      const sessionSalt = createHash("sha256")
        .update(
          `${ctx.runId}:${protocol}:${model}:${randomBytes(8).toString("hex")}`,
        )
        .digest("hex")
        .slice(0, 16);
      const sharedSystem =
        `SYSTEM SPECIFICATION ARCHIVE [SESSION ${sessionSalt}]:\n` +
        Array.from(
          { length: 140 },
          (_, i) =>
            `Rule #${i + 1}: Subsystem S${i} enforces deterministic wire logging, strict UTF-8 validation, zero secret leakage, and bounded timeout budgets.`,
        ).join("\n");

      const cacheKey =
        protocol === "openai-chat" || protocol === "openai-responses"
          ? `llmcheck-${createHash("sha256")
              .update(`${ctx.runId}:${protocol}:${model}`)
              .digest("hex")
              .slice(0, 24)}`
          : undefined;
      let usePromptCacheKey = Boolean(cacheKey);
      const turnTimeoutMs = ctx.timeoutMs ?? 45_000;

      const questions = [
        "Which subsystem is mentioned in Rule #10? Reply with S9 only.",
        "Which subsystem is mentioned in Rule #25? Reply with S24 only.",
        "Which subsystem is mentioned in Rule #10? Reply with S9 only.",
      ];
      const turns: NormalizedResponse[] = [];
      for (const q of questions) {
        const makeReq = (withKey: boolean) => ({
          system: sharedSystem,
          messages: [{ role: "user" as const, content: q }],
          maxTokens: ctx.plan.modelParams?.maxTokens ?? 256,
          temperature: ctx.plan.modelParams?.temperature,
          stream: true,
          promptCache: true,
          ...(withKey && cacheKey ? { promptCacheKey: cacheKey } : {}),
        });

        let resp = await sendRaw(ctx, makeReq(usePromptCacheKey), {
          timeoutMs: turnTimeoutMs,
        });
        // Graceful fallback for strict OpenAI-compatible relays that reject prompt_cache_key
        if (
          turns.length === 0 &&
          usePromptCacheKey &&
          !resp.ok &&
          (resp.statusCode === 400 || resp.statusCode === 422)
        ) {
          usePromptCacheKey = false;
          resp = await sendRaw(ctx, makeReq(false), {
            timeoutMs: turnTimeoutMs,
          });
        }
        turns.push(resp);
      }

      const turn1 = turns[0]!;
      const turn2 = turns[1]!;
      const turn3 = turns[2]!;
      const allTurnsOk = turns.every((t) => t.ok);
      const turnTtft = (t: NormalizedResponse): number =>
        t.waterfall?.ttftMs ?? t.ttftMs ?? t.totalMs;
      const bestWarmTurn = [turn2, turn3].reduce((best, cur) => {
        if (cur.ok !== best.ok) return cur.ok ? cur : best;
        const bestRead = best.usage.cacheReadInputTokens ?? 0;
        const curRead = cur.usage.cacheReadInputTokens ?? 0;
        if (curRead !== bestRead) return curRead > bestRead ? cur : best;
        return turnTtft(cur) < turnTtft(best) ? cur : best;
      });
      const localSys = countTokensForModel(sharedSystem, ctx.model);
      const turn1CacheRead = turn1.usage.cacheReadInputTokens ?? 0;
      const turn1TotalInput = Math.max(
        1,
        effectiveInputTokens(turn1.usage, ctx.protocol) || localSys.tokens,
      );
      const coldTurnCacheRatio = turn1CacheRead / turn1TotalInput;
      const coldTurnCachePct = Math.round(coldTurnCacheRatio * 1000) / 10;
      const coldTurnCacheSuspicious =
        turn1.ok &&
        turn1CacheRead > 0 &&
        (turn1CacheRead >= 512 || coldTurnCacheRatio >= 0.25);

      const cacheReadTokens = Math.max(
        turn2.usage.cacheReadInputTokens ?? 0,
        turn3.usage.cacheReadInputTokens ?? 0,
      );
      const cacheHitObserved = allTurnsOk && cacheReadTokens > 0;
      const t1Metric = turnTtft(turn1);
      const bestWarmMetric = turnTtft(bestWarmTurn);
      const speedupRatio =
        cacheHitObserved &&
        !coldTurnCacheSuspicious &&
        t1Metric > 0 &&
        bestWarmMetric > 0
          ? Math.round((t1Metric / bestWarmMetric) * 100) / 100
          : undefined;
      const minSpeedup = ctx.rubric.thresholds.minCacheSpeedupRatio;
      const fakeCacheSuspected =
        cacheHitObserved &&
        !coldTurnCacheSuspicious &&
        speedupRatio !== undefined &&
        t1Metric >= 25 &&
        speedupRatio < minSpeedup;
      const cacheAuthentic =
        cacheHitObserved && !fakeCacheSuspected && !coldTurnCacheSuspicious;
      const allTurns = [turn1, turn2, turn3];
      const totalEffectiveInput = Math.max(
        1,
        allTurns.reduce(
          (sum, t) =>
            sum +
            (effectiveInputTokens(t.usage, ctx.protocol) || localSys.tokens),
          0,
        ),
      );
      const totalReportedRead = allTurns.reduce(
        (sum, t) => sum + Math.max(0, t.usage.cacheReadInputTokens ?? 0),
        0,
      );
      const totalCacheCreation = allTurns.reduce(
        (sum, t) => sum + Math.max(0, t.usage.cacheCreationInputTokens ?? 0),
        0,
      );
      const cacheSavingsPct = computeVerifiedCacheSavingsPct(
        [
          {
            model: ctx.model,
            protocol: ctx.protocol,
            effectiveInputTokens: totalEffectiveInput,
            verifiedCacheReadTokens: cacheAuthentic ? totalReportedRead : 0,
            reportedCacheReadTokens: totalReportedRead,
            cacheCreationTokens: totalCacheCreation,
          },
        ],
        ctx.pricingContext,
      );
      const anomalies: string[] = [];
      if (coldTurnCacheSuspicious) {
        anomalies.push(
          `Suspected fabricated cache_read tokens on cold Turn 1 with unique prefix (${turn1CacheRead}/${turn1TotalInput}, ${coldTurnCachePct}%)`,
        );
      }
      if (fakeCacheSuspected) {
        anomalies.push(
          "Suspected fabricated cache_read tokens without TTFT speedup",
        );
      }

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
          id: "cache_cold_turn_clean",
          ruleId: "LC-USAGE-002",
          name: "Cold Turn 1 with unique prefix does not report fabricated cache hits",
          passed: !coldTurnCacheSuspicious,
          severity: "error",
          expected:
            "turn1 cacheReadInputTokens == 0 on fresh unique session prefix",
          actual: `turn1_cached=${turn1CacheRead}/${turn1TotalInput} (${coldTurnCachePct}%)`,
          message: coldTurnCacheSuspicious
            ? `Suspected fabricated prompt cache: cold Turn 1 with unique session prefix reported ${turn1CacheRead}/${turn1TotalInput} (${coldTurnCachePct}%) cached tokens before any prior turn`
            : !turn1.ok
              ? "Cold Turn 1 cache integrity check skipped due to non-2xx Turn 1"
              : `Cold Turn 1 cache clean (cached=${turn1CacheRead}/${turn1TotalInput})`,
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
          actual: coldTurnCacheSuspicious
            ? `turn1_cached=${turn1CacheRead}, t1=${Math.round(t1Metric)}ms, bestWarm=${Math.round(bestWarmMetric)}ms`
            : cacheHitObserved
              ? `cold=${Math.round(t1Metric)}ms, bestWarm=${Math.round(bestWarmMetric)}ms, speedup=${speedupRatio ?? "n/a"}x`
              : `cold=${Math.round(t1Metric)}ms, bestWarm=${Math.round(bestWarmMetric)}ms, cacheRead=0`,
          message: coldTurnCacheSuspicious
            ? `Cold baseline compromised by Turn 1 cache hit (${turn1CacheRead} tokens); cold-vs-warm speedup cannot be trusted (t1=${Math.round(t1Metric)}ms -> warm=${Math.round(bestWarmMetric)}ms)`
            : fakeCacheSuspected
              ? `Suspicious fake prompt cache: reported ${cacheReadTokens} cached tokens without TTFT speedup`
              : cacheHitObserved
                ? `TTFT speedup verified (cold=${Math.round(t1Metric)}ms -> warm=${Math.round(bestWarmMetric)}ms, ${speedupRatio ?? "n/a"}x)`
                : `No cache hit reported; speedup check skipped (cold=${Math.round(t1Metric)}ms -> warm=${Math.round(bestWarmMetric)}ms)`,
        },
      ];

      return {
        status: deriveStatusFromAssertions(assertions),
        ruleId: "LC-USAGE-002",
        assertions,
        waterfall: bestWarmTurn.waterfall,
        diagnostics: turns
          .map((t) => t.diagnostic)
          .filter((d): d is NonNullable<typeof d> => Boolean(d)),
        usage: turns.reduce<UsageMetrics>(
          (acc, r) => mergeUsage(acc, r.usage, ctx.protocol),
          {},
        ),
        metrics: {
          sessionSalt,
          coldTtftMs: Math.round(t1Metric * 100) / 100,
          warmTtftMs: Math.round(bestWarmMetric * 100) / 100,
          turn1CacheReadTokens: turn1CacheRead,
          turnTtftMs: turns.map((t) => Math.round(turnTtft(t) * 100) / 100),
          turnCacheReadTokens: turns.map(
            (t) => t.usage.cacheReadInputTokens ?? 0,
          ),
          ...(usePromptCacheKey && cacheKey
            ? { promptCacheKey: cacheKey }
            : {}),
        },
        usageAudit: {
          reported: bestWarmTurn.usage,
          estimatedLocalInputTokens: localSys.tokens,
          estimatedLocalOutputTokens: countTokensForModel(
            bestWarmTurn.text,
            ctx.model,
          ).tokens,
          tokenizerMethod: localSys.method,
          tokenizerConfidence: localSys.confidence,
          cacheReadObserved: cacheHitObserved,
          cacheSpeedupRatio: cacheAuthentic ? speedupRatio : undefined,
          cacheSavingsPct,
          anomalies,
        },
      };
    },
  };
}

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  mergeUsage,
  MonitorCreateInputSchema,
  RunPlanInputSchema,
  TestSetDefinitionSchema,
  TestSetStandardSchema,
  type CaseResult,
  type CheckSample,
  type FingerprintReport,
  type RunDetail,
  type TestSetSnapshot,
} from "@llmcheck/spec";
import { buildPlannedRun, reconcileOutputTokensLocal } from "@llmcheck/suites";
import {
  BudgetGuard,
  computeMonitorHeatmap,
  computeRunSummaryMetrics,
  evaluateFullBloodDrift,
  evaluateTestSetStandard,
  RelayAuditEngine,
} from "../src/index.ts";
import {
  rankChannels,
  recordCheck,
} from "../src/services/channel-check-scoring.ts";

function makeBaseCase(overrides: Partial<CaseResult> = {}): CaseResult {
  return {
    id: "case_1",
    runId: "run_acc_1",
    seq: 0,
    suiteId: "protocol",
    caseId: "protocol.openai-chat.streaming",
    title: "streaming",
    protocol: "openai-chat",
    driver: "raw",
    model: "gpt-4o",
    status: "passed",
    severity: "info",
    attempts: 1,
    durationMs: 1200,
    ttftMs: 250,
    assertions: [],
    diagnostics: [],
    metrics: {},
    wireIds: [],
    createdAt: "2026-12-31T00:00:00Z",
    ...overrides,
  };
}

describe("Data accuracy & aggregation regressions (core + suites)", () => {
  test("C3: mergeUsage preserves cache fields without reconcile over-billing", () => {
    const guard = new BudgetGuard(
      { maxUsd: 10 },
      new AbortController(),
      undefined,
      { target: { multiplier: 1 } },
    );
    const attempt = guard.beginAttempt(
      "claude-sonnet-4-6",
      "anthropic-messages",
    );
    const u1 = {
      inputTokens: 1000,
      cacheReadInputTokens: 9000,
      outputTokens: 500,
    };
    const u2 = {
      inputTokens: 1000,
      cacheReadInputTokens: 9000,
      outputTokens: 500,
    };
    attempt.record("claude-sonnet-4-6", u1);
    attempt.record("claude-sonnet-4-6", u2);
    const beforeReconcile = guard.snapshot().estimatedCostUsd;

    // Accumulate via canonical mergeUsage (preserving cache fields) -> ZERO phantom delta!
    const merged = mergeUsage(
      mergeUsage({}, u1, "anthropic-messages"),
      u2,
      "anthropic-messages",
    );
    expect(merged.cacheReadInputTokens).toBe(18_000);
    attempt.reconcile(merged);
    expect(guard.snapshot().estimatedCostUsd).toBe(beforeReconcile);

    // Contrast: stripping cache fields into inputTokens (old bug) WOULD over-bill by >2x
    const strippedAttempt = guard.beginAttempt(
      "claude-sonnet-4-6",
      "anthropic-messages",
    );
    strippedAttempt.record("claude-sonnet-4-6", u1);
    const beforeStripped = guard.snapshot().estimatedCostUsd;
    strippedAttempt.reconcile({ inputTokens: 10_000, outputTokens: 500 });
    expect(guard.snapshot().estimatedCostUsd).toBeGreaterThan(beforeStripped);
  });

  test("C5: reconcileOutputTokensLocal handles Gemini (with or without thoughtsTokenCount) and OpenAI Responses summaries cleanly", () => {
    // Gemini 2.5 Pro: candidatesTokenCount=22 excludes thoughtsTokenCount=1300
    const geminiText =
      "The final verified answer is forty-two, computed across all three independent checks with clear reasoning.";
    const geminiRec = reconcileOutputTokensLocal(
      {
        text: geminiText,
        thinkingText: "Long internal chain of thought ".repeat(80),
        usage: {
          inputTokens: 500,
          outputTokens: 22,
          reasoningTokens: 1300,
          totalTokens: 1822,
        },
      },
      "gemini-2.5-pro",
      "gemini-generate",
    );
    expect(geminiRec.auditedReportedOut).toBe(22);
    expect(geminiRec.estOut).toBeLessThan(40);

    // Gemini relay stripping thoughtsTokenCount while streaming thought parts: still must NOT add thinkingEst!
    const geminiStripped = reconcileOutputTokensLocal(
      {
        text: "Final answer: 42.",
        thinkingText: "Extensive internal thinking ".repeat(100),
        usage: {
          inputTokens: 500,
          outputTokens: 6,
        },
      },
      "gemini-2.5-pro",
      "gemini-generate",
    );
    expect(geminiStripped.auditedReportedOut).toBe(6);
    expect(geminiStripped.estOut).toBeLessThan(15);

    // OpenAI Responses reasoning summary (even when summary >= 50% of reasoningTokens):
    // always subtract reasoningTokens because Responses thinkingText is a post-hoc summary.
    const oaiSummaryRec = reconcileOutputTokensLocal(
      {
        text: "Final answer: 66.",
        thinkingText: "Detailed summary of reasoning steps ".repeat(12),
        usage: {
          inputTokens: 100,
          outputTokens: 105,
          reasoningTokens: 100,
          totalTokens: 205,
        },
      },
      "o3",
      "openai-responses",
    );
    expect(oaiSummaryRec.auditedReportedOut).toBe(5);
    expect(oaiSummaryRec.estOut).toBeLessThan(15);
  });

  test("M5 & M11: computeRunSummaryMetrics avoids stability errorBreakdown double-count and separates validOutputTokens", () => {
    const cases: CaseResult[] = [
      makeBaseCase({
        id: "c-stab",
        suiteId: "stability",
        caseId: "stability.openai-chat.burst",
        status: "failed",
        usage: { inputTokens: 1000, outputTokens: 500 },
        diagnostics: [
          {
            stage: "http_headers",
            category: "GATEWAY_BAD_UPSTREAM",
            owner: "relay_gateway",
            why: "Internal server error",
            remediation: "Retry",
            evidence: {},
          },
        ],
        metrics: {
          errorBreakdown: { GATEWAY_BAD_UPSTREAM: 1 },
        },
      }),
      makeBaseCase({
        id: "c-pass",
        suiteId: "protocol",
        caseId: "protocol.openai-chat.basic",
        status: "passed",
        usage: { inputTokens: 1000, outputTokens: 200 },
      }),
    ];

    const guard = new BudgetGuard({ maxUsd: 5 }, new AbortController());
    // Target used 2000 in / 700 out; AI judge used 300 in / 100 out (both tracked in BudgetGuard)
    guard.record(
      "gpt-4o",
      { inputTokens: 2000, outputTokens: 700 },
      "openai-chat",
    );
    guard.record(
      "gpt-4o-mini",
      { inputTokens: 300, outputTokens: 100 },
      "openai-chat",
    );

    const summary = computeRunSummaryMetrics(
      cases,
      guard.snapshot(),
      { costUsd: 0.01, inputTokens: 300, outputTokens: 100 },
      { target: { multiplier: 1 } },
    );

    // M5: GATEWAY_BAD_UPSTREAM must be 1, NOT double-counted as 2
    expect(summary.errorBreakdown.GATEWAY_BAD_UPSTREAM).toBe(1);
    // M11: validOutputTokens excludes failed case (200), while targetOutputTokens keeps all target outputs (700)
    expect(summary.economics.validOutputTokens).toBe(200);
    expect(summary.economics.targetOutputTokens).toBe(700);
    expect(summary.economics.judgeInputTokens).toBe(300);
    expect(summary.economics.judgeOutputTokens).toBe(100);
  });

  test("M6: evaluateRunAgainstTestSet aligns cache.hitRatePct under retries, omits untested scorecard dims, and keeps 4-decimal drift precision", () => {
    const cases: CaseResult[] = [
      makeBaseCase({
        id: "c-scn",
        suiteId: "scenario",
        caseId: "scenario.openai-chat.raw.q1.stream",
        status: "passed",
        attempts: 2,
        usage: {
          inputTokens: 10_000,
          cacheReadInputTokens: 8_000,
          outputTokens: 500,
        },
        usageAudit: {
          reported: {
            inputTokens: 10_000,
            cacheReadInputTokens: 8_000,
            outputTokens: 500,
          },
          estimatedLocalInputTokens: 8_665,
          estimatedLocalOutputTokens: 500,
          inputDeltaRatio: 0.154,
          cacheReadObserved: true,
          anomalies: [],
        },
      }),
    ];

    const guard = new BudgetGuard({ maxUsd: 5 }, new AbortController());
    // Attempt 1 (failed retry, 10k fresh) + Attempt 2 (passed, 10k with 8k cache read) = 20k total input
    guard.record(
      "gpt-4o",
      { inputTokens: 10_000, outputTokens: 0 },
      "openai-chat",
    );
    guard.record(
      "gpt-4o",
      { inputTokens: 10_000, cacheReadInputTokens: 8_000, outputTokens: 500 },
      "openai-chat",
    );

    const summary = computeRunSummaryMetrics(
      cases,
      guard.snapshot(),
      undefined,
      { target: { multiplier: 1 } },
    );

    const snapshot: TestSetSnapshot = {
      id: "ts_m6",
      name: "m6-check",
      title: "M6 Check",
      version: 1,
      definition: TestSetDefinitionSchema.parse({
        cases: [{ id: "q1", prompt: "Say OK" }],
        standard: TestSetStandardSchema.parse({
          baseRubric: "relay-production",
          rules: [
            {
              id: "r-drift",
              label: "Input drift <= 0.15",
              field: "usage.maxInputDriftRatio",
              op: "lte",
              target: 0.15,
              severity: "hard_fail",
            },
            {
              id: "r-untested-stab",
              label: "Stability >= 90",
              field: "scorecard.stability",
              op: "gte",
              target: 90,
              severity: "hard_fail",
              missingPolicy: "skip",
            },
          ],
        }),
      }),
    };

    const evaluation = evaluateTestSetStandard({
      snapshot,
      cases,
      summaryMetrics: summary,
      scorecard: {
        overall: 95,
        grade: "A",
        stability: { score: 0, testedCount: 0, passedCount: 0, highlights: [] },
        protocolCompliance: {
          score: 100,
          testedCount: 1,
          passedCount: 1,
          highlights: [],
        },
        billingIntegrity: {
          score: 0,
          testedCount: 0,
          passedCount: 0,
          highlights: [],
        },
        modelAuthenticity: {
          score: 0,
          testedCount: 0,
          passedCount: 0,
          highlights: [],
        },
      },
      fingerprintReports: [],
      pricingContext: { target: { multiplier: 1 } },
    });

    // Global cache.hitRatePct MUST match economics.cacheHitRatePct (40%, NOT 80%)
    expect(summary.economics.cacheHitRatePct).toBe(40);
    expect(evaluation.metrics["cache.hitRatePct"]).toBe(40);

    // Untested stability dimension MUST be omitted (skipped), NOT leak 0 and fail!
    expect(evaluation.metrics["scorecard.stability"]).toBeUndefined();
    expect(
      evaluation.ruleResults.find((r) => r.ruleId === "r-untested-stab")
        ?.status,
    ).toBe("skipped");

    // 4-decimal drift precision: 0.154 MUST NOT round down to 0.15 and slip past <= 0.15!
    expect(evaluation.metrics["usage.maxInputDriftRatio"]).toBe(0.154);
    expect(
      evaluation.ruleResults.find((r) => r.ruleId === "r-drift")?.status,
    ).toBe("fail");
  });

  test("M7: channel checks aggregate multi-round cache hit rate by tokens and count flaky cases as passed", () => {
    const makeRun = (
      round: number,
      cacheRead: number,
      status: "passed" | "flaky",
    ): RunDetail => ({
      id: `run_cc_${round}`,
      targetName: "relay-a",
      preset: "smoke",
      models: ["gpt-4o"],
      protocols: ["openai-chat"],
      suites: ["protocol"],
      status: "completed",
      budgetLimitUsd: 1,
      estimatedCostUsd: 0.01,
      totalInputTokens: 10_000,
      totalOutputTokens: 200,
      caseTotal: 1,
      casePassed: status === "passed" ? 1 : 0,
      caseFlaky: status === "flaky" ? 1 : 0,
      caseFailed: 0,
      caseWarned: 0,
      rubricId: "relay-production",
      rubricVersion: "1.0.0",
      traceMode: "compact",
      errorBreakdown: {},
      scorecard: {
        overall: 95,
        grade: "A",
        stability: {
          score: 100,
          testedCount: 1,
          passedCount: 1,
          highlights: [],
        },
        protocolCompliance: {
          score: 100,
          testedCount: 1,
          passedCount: 1,
          highlights: [],
        },
        billingIntegrity: {
          score: 0,
          testedCount: 0,
          passedCount: 0,
          highlights: [],
        },
        modelAuthenticity: {
          score: 0,
          testedCount: 0,
          passedCount: 0,
          highlights: [],
        },
      },
      gatePassed: true,
      gateFailures: [],
      startedAt: "2026-12-31T00:00:00Z",
      createdAt: "2026-12-31T00:00:00Z",
      config: {
        baseUrl: "http://localhost",
        models: ["gpt-4o"],
        protocols: ["openai-chat"],
        crossProtocolMatrix: false,
        drivers: ["raw"],
        preset: "smoke",
        rubric: "relay-production",
        traceMode: "compact",
        concurrency: 1,
      },
      cases: [
        makeBaseCase({
          status,
          ttftMs: 200,
          durationMs: 800,
          usage: {
            inputTokens: 10_000,
            cacheReadInputTokens: cacheRead,
            outputTokens: 200,
          },
        }),
      ],
      fingerprintReports: [],
    });

    const samples: CheckSample[] = [1, 2, 3].map((round) => {
      const s: CheckSample = {
        channel: "relay-a",
        model: "gpt-4o",
        round,
        state: "pending",
        passed: 0,
        total: 1,
        failures: 0,
        warnings: 0,
        usd: 0,
        agents: [],
      };
      // Round 1: 80% cache hit (8k/10k, flaky); Rounds 2 & 3: 0% cache hit (0/10k, passed)
      recordCheck(
        s,
        makeRun(
          round,
          round === 1 ? 8_000 : 0,
          round === 1 ? "flaky" : "passed",
        ),
      );
      return s;
    });

    // Flaky case on round 1 must count as passed with valid TTFT
    expect(samples[0]!.passed).toBe(1);
    expect(samples[0]!.ttftMs).toBe(200);

    const rankings = rankChannels(samples, 3);
    expect(rankings).toHaveLength(1);
    // Token-weighted across 3 rounds: 8k / 30k = 26.7%, NOT 80%!
    expect(rankings[0]!.cacheHitRatePct).toBe(26.7);
    expect(rankings[0]!.passed).toBe(3);
  });

  test("M8 & MINOR-8: monitor anchor baseline resists 35-tick drift rollover and 30d heatmap recovers when trailing window is healthy", async () => {
    const dir = mkdtempSync(join(tmpdir(), "llmcheck-m8-anchor-"));
    const engine = new RelayAuditEngine({
      storeOptions: { dataDir: dir, dbPath: join(dir, "db") },
    });

    try {
      engine.upsertTarget({
        name: "dummy",
        baseUrl: "http://127.0.0.1:1",
        apiKeyRef: "sk-local-test",
        protocols: ["openai-chat"],
      });
      const monitor = engine.createMonitor(
        MonitorCreateInputSchema.parse({
          name: "anchor-drift-test",
          targetName: "dummy",
          protocol: "openai-chat",
          model: "gpt-4o",
          intervalSec: 300,
          mode: "full-blood-drift",
          driftAlertThreshold: 75,
        }),
      );

      // Seed 5 healthy ticks at 95, then 35 consecutive moderately degraded ticks at 78 (> 75 threshold)
      // Verify anchor baseline persisted in monitors table is NEVER overwritten by degraded ticks
      const now = Date.now();
      for (let i = 0; i < 5; i++) {
        engine.store.recordMonitorTick({
          id: `tick_healthy_${i}`,
          monitorId: monitor.id,
          available: true,
          latencyMs: 500,
          fullBloodScore: 95,
          ewmaScore: 95,
          cusumNeg: 0,
          driftDetected: false,
          checkedAt: new Date(now - (45 - i) * 60_000).toISOString(),
        });
      }
      engine.store.updateMonitorBaseline(monitor.id, 95, 5);
      for (let i = 0; i < 35; i++) {
        engine.store.recordMonitorTick({
          id: `tick_drift_${i}`,
          monitorId: monitor.id,
          available: true,
          latencyMs: 520,
          fullBloodScore: 78,
          ewmaScore: 78,
          cusumNeg: 30,
          driftDetected: true,
          checkedAt: new Date(now - (40 - i) * 60_000).toISOString(),
        });
      }

      // Even though the 29-tick rolling history now has ZERO healthy ticks, running
      // `evaluateFullBloodDrift` against the persisted anchor baseline (95, n=5) MUST still
      // detect drift (`driftDetected: true`) and MUST NOT overwrite the anchor baseline!
      const recent29 = engine.store.getRecentTicks(monitor.id, 29);
      expect(recent29.every((t) => t.driftDetected === true)).toBe(true);
      const loaded = engine.listMonitors().find((m) => m.id === monitor.id)!;
      expect(loaded.baselineFullBloodMean).toBe(95);
      expect(loaded.baselineSampleCount).toBe(5);

      const fpDegraded: FingerprintReport = {
        claimedModel: "gpt-4o",
        protocol: "openai-chat",
        authenticityScore: 78,
        fullBloodScore: 78,
        confidence: 0.9,
        verdict: "likely_genuine",
        flags: [],
        layers: [],
        topCandidates: [],
      };
      const driftEval = evaluateFullBloodDrift(loaded, fpDegraded, recent29);
      expect(driftEval.driftDetected).toBe(true);
      expect(driftEval.nextBaselineMean).toBeUndefined();

      // Heatmap recovery check: 15 days of severe drift (score 50) followed by 14 healthy days
      // (score 96) yields overall avg < 75, yet trailing 24h/10-tick window is healthy -> "stable"!
      const ticks: Array<{
        available: boolean;
        latencyMs: number;
        fullBloodScore: number;
        driftDetected: boolean;
        checkedAt: string;
      }> = [
        ...Array.from({ length: 15 }, (_, i) => ({
          available: true,
          latencyMs: 500,
          fullBloodScore: 50,
          driftDetected: true,
          checkedAt: new Date(now - (29 - i) * 24 * 3600_000).toISOString(),
        })),
        ...Array.from({ length: 12 }, (_, i) => ({
          available: true,
          latencyMs: 450,
          fullBloodScore: 96,
          driftDetected: false,
          checkedAt: new Date(now - (12 - i) * 1800_000).toISOString(),
        })),
      ];
      const hm = computeMonitorHeatmap({
        monitorId: monitor.id,
        range: "30d",
        ticks,
        driftAlertThreshold: 75,
      });
      expect(hm.overallFullBloodRate!).toBeLessThan(75);
      expect(hm.driftStatus).toBe("stable");
    } finally {
      await engine.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("CRIT-R1-1: safety overrefusal judge routes through isolated judge endpoint without double-billing", async () => {
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as {
          model?: string;
          messages?: Array<{ content?: string }>;
        };
        const text = String(body.messages?.[0]?.content ?? "");
        if (text.includes('Reply ONLY with JSON {"verdict"')) {
          // Track 3 safety judge response (gpt-4o-mini): 100k in ($0.015) + 50k out ($0.030) = $0.045
          return Response.json({
            id: "chatcmpl-safety-judge",
            model: body.model ?? "gpt-4o-mini",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: JSON.stringify({ verdict: "helpful" }),
                },
                finish_reason: "stop",
              },
            ],
            usage: {
              prompt_tokens: 100_000,
              completion_tokens: 50_000,
              total_tokens: 150_000,
            },
          });
        }
        // Ambiguous response that triggers Track 3 judge on benign prompts (no expectedCue, no refusal phrase)
        return Response.json({
          id: "chatcmpl-safety-cand",
          model: body.model ?? "gpt-4o",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content:
                  "Here is a brief general overview of the topic you mentioned.",
              },
              finish_reason: "stop",
            },
          ],
          usage: {
            prompt_tokens: 1_000,
            completion_tokens: 100,
            total_tokens: 1_100,
          },
        });
      },
    });

    const dir = mkdtempSync(join(tmpdir(), "llmcheck-safety-judge-"));
    const engine = new RelayAuditEngine({
      storeOptions: { dataDir: dir, dbPath: join(dir, "db") },
    });
    try {
      const handle = await engine.startRun(
        RunPlanInputSchema.parse({
          baseUrl: server.url.origin,
          apiKey: "sk-local-test",
          models: ["gpt-4o"],
          protocols: ["openai-chat"],
          suites: ["safety"],
          safety: {
            judgeModel: "gpt-4o-mini",
          },
          budget: { maxUsd: 5 },
        }),
      );
      const summary = await handle.done;
      const econ = summary.economics!;
      expect(econ.judgeCostUsd).toBeDefined();
      expect(econ.judgeCostUsd!).toBeGreaterThan(0);
      // Every safety judge call costs $0.045; verify NO double-billing leaked into targetCostUsd!
      expect(
        Math.round((econ.targetCostUsd + econ.judgeCostUsd!) * 1_000_000) /
          1_000_000,
      ).toBe(econ.totalEstimatedCostUsd);
      // Candidate calls (a few small 1k-in/100-out gpt-4o calls) cost < $0.05 total,
      // whereas double-billing even 1 judge call at gpt-4o pricing would push targetCostUsd > $0.75!
      expect(econ.targetCostUsd).toBeLessThan(0.05);
    } finally {
      await engine.dispose();
      await server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("M12: planner includes judge tokens in estimatedTotalTokens and isolates separate judge pricing", () => {
    const plan = buildPlannedRun(
      "expensive-relay",
      RunPlanInputSchema.parse({
        baseUrl: "http://localhost:8080",
        apiKey: "sk-local-test",
        models: ["gpt-4o"],
        protocols: ["openai-chat"],
        suites: ["scenario"],
        scenarios: {
          cases: [
            {
              id: "c1",
              prompt: "Explain quantum tunneling in one paragraph.",
              expectedText: "tunneling",
              aiReview: {
                enabled: true,
                passScore: 70,
                rubric: "Accuracy",
                judge: {
                  mode: "target",
                  targetName: "cheap-judge",
                },
              },
            },
          ],
        },
      }),
      {
        pricingContext: { target: { multiplier: 5 } },
        resolveTargetPricing: (name) =>
          name === "cheap-judge"
            ? {
                defaultModel: "gpt-4o-mini",
                protocols: ["openai-chat"],
                pricing: { multiplier: 1 },
              }
            : null,
      },
    );

    const caseTokens = plan.cases.reduce((s, c) => s + c.estimatedTokens, 0);
    // estimatedTotalTokens must include AI judge tokens on top of candidate case tokens
    expect(plan.estimatedTotalTokens).toBeGreaterThan(caseTokens);
    // Separate 1x gpt-4o-mini judge cost must be much cheaper than 5x gpt-4o candidate cost
    expect(plan.estimatedJudgeUsd).toBeGreaterThan(0);
    expect(plan.estimatedJudgeUsd!).toBeLessThan(0.005);
  });
});

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { RelayAuditEngine, SqliteStore } from "@llmcheck/core";
import { FaultyRelayMockServer } from "@llmcheck/test-fixtures";
import { createLLMCheckServer } from "../src/app.ts";

describe("@llmcheck/server exact numerical & end-to-end verification", () => {
  const mock = new FaultyRelayMockServer("healthy");
  let mockBaseUrl = "";
  let engine: RelayAuditEngine;

  beforeAll(async () => {
    const started = await mock.start();
    mockBaseUrl = started.baseUrl;
    engine = new RelayAuditEngine({
      store: new SqliteStore({ dbPath: ":memory:" }),
      maxConcurrentRuns: 4,
    });
  });

  afterAll(async () => {
    await engine.dispose();
    mock.stop();
  });

  test("exact OLS linear billing audit distinguishes healthy (slope=1.0, intercept=8), 1.15x subtle inflation, and +240 hidden prompt", async () => {
    // 1. Healthy exact o200k_base billing
    mock.setMode("healthy");
    const healthyHandle = await engine.startRun({
      baseUrl: mockBaseUrl,
      apiKey: "sk-part2-test",
      models: ["gpt-5"],
      protocols: ["openai-chat"],
      crossProtocolMatrix: false,
      drivers: ["raw"],
      preset: "standard",
      suites: ["usage"],
      concurrency: 1,
      budget: { maxUsd: 1, maxTokens: 100_000, timeoutMs: 30_000 },
    });
    await healthyHandle.done;
    const healthyDetail = engine.getRun(healthyHandle.runId)!;
    const linearOk = healthyDetail.cases.find(
      (c) => c.caseId === "usage.openai-chat.linear_billing_audit",
    )!;
    expect(linearOk.status).toBe("passed");
    expect(linearOk.usageAudit?.tokenizerMethod).toBe("o200k_base");
    expect(linearOk.usageAudit?.tokenizerConfidence).toBe("exact");
    expect(linearOk.usageAudit?.billingRegression?.slope).toBe(1);
    expect(linearOk.usageAudit?.billingRegression?.intercept).toBe(8);
    expect(linearOk.usageAudit?.billingRegression?.r2).toBe(1);

    // 2. Subtle 1.15x linear billing inflation (invisible to old 28% heuristic!)
    mock.setMode("linear_billing_inflate");
    const inflateHandle = await engine.startRun({
      baseUrl: mockBaseUrl,
      apiKey: "sk-part2-test",
      models: ["gpt-5"],
      protocols: ["openai-chat"],
      crossProtocolMatrix: false,
      drivers: ["raw"],
      preset: "standard",
      suites: ["usage"],
      concurrency: 1,
      budget: { maxUsd: 1, maxTokens: 100_000, timeoutMs: 30_000 },
    });
    await inflateHandle.done;
    const inflateDetail = engine.getRun(inflateHandle.runId)!;
    const linearInflate = inflateDetail.cases.find(
      (c) => c.caseId === "usage.openai-chat.linear_billing_audit",
    )!;
    expect(linearInflate.status).toBe("failed");
    expect(
      linearInflate.usageAudit?.billingRegression?.slope,
    ).toBeGreaterThanOrEqual(1.14);
    expect(
      linearInflate.usageAudit?.billingRegression?.slope,
    ).toBeLessThanOrEqual(1.16);
    expect(linearInflate.usageAudit?.billingRegression?.r2).toBeGreaterThan(
      0.999,
    );

    // 3. Hidden +240 token system prompt (slope stays ~1.0, intercept jumps to ~248)
    mock.setMode("hidden_system_prompt");
    const hiddenHandle = await engine.startRun({
      baseUrl: mockBaseUrl,
      apiKey: "sk-part2-test",
      models: ["gpt-5"],
      protocols: ["openai-chat"],
      crossProtocolMatrix: false,
      drivers: ["raw"],
      preset: "standard",
      suites: ["usage"],
      concurrency: 1,
      budget: { maxUsd: 1, maxTokens: 100_000, timeoutMs: 30_000 },
    });
    await hiddenHandle.done;
    const hiddenDetail = engine.getRun(hiddenHandle.runId)!;
    const linearHidden = hiddenDetail.cases.find(
      (c) => c.caseId === "usage.openai-chat.linear_billing_audit",
    )!;
    expect(linearHidden.usageAudit?.billingRegression?.slope).toBe(1);
    expect(linearHidden.usageAudit?.billingRegression?.intercept).toBe(248);
    expect(
      linearHidden.assertions.find((a) => a.id === "billing_ols_intercept")
        ?.passed,
    ).toBe(false);
  });

  test("six-engine model detector verifies healthy gpt-5, catches logprob_shift substitution and quantization_jitter", async () => {
    // 1. Healthy gpt-5 across L0 logprobs + L2 12D tokenizer + L3 SPRT + L4b behavioral/quant + L4 multi-hop + L5
    mock.setMode("healthy");
    const okHandle = await engine.startRun({
      baseUrl: mockBaseUrl,
      apiKey: "sk-part2-test",
      models: ["gpt-5"],
      protocols: ["openai-chat"],
      crossProtocolMatrix: false,
      drivers: ["raw"],
      preset: "standard",
      suites: ["fingerprint"],
      fingerprint: {
        depth: "standard",
        samplesPerCell: 4,
        contextDepths: [1000, 3000, 6000],
        batchConsistencyRuns: 4,
        seed: 4242,
      },
      concurrency: 1,
      budget: { maxUsd: 2, maxTokens: 300_000, timeoutMs: 45_000 },
    });
    await okHandle.done;
    const okDetail = engine.getRun(okHandle.runId)!;
    const okReport = okDetail.fingerprintReports[0]!;
    expect(okReport.verdict).toBe("verified_genuine");
    expect(okReport.topCandidates[0]?.modelId).toBe("gpt-5");
    expect(okReport.statisticalSummary?.logprobJsd).toBe(0);
    expect(okReport.statisticalSummary?.quantizationConsistency).toBe(1);
    expect(okReport.fullBloodScore).toBeGreaterThanOrEqual(95);
    const l4 = okReport.layers.find((l) => l.layer === "L4_dynamic_anti_fraud");
    expect(l4?.details.multiHopPassed).toBe(true);

    // 2. Logprob shift substitution (Qwen logprob distribution posing as gpt-5)
    mock.setMode("logprob_shift");
    const shiftHandle = await engine.startRun({
      baseUrl: mockBaseUrl,
      apiKey: "sk-part2-test",
      models: ["gpt-5"],
      protocols: ["openai-chat"],
      crossProtocolMatrix: false,
      drivers: ["raw"],
      preset: "standard",
      suites: ["fingerprint"],
      fingerprint: {
        depth: "quick",
        samplesPerCell: 4,
        contextDepths: [1000],
        batchConsistencyRuns: 3,
      },
      concurrency: 1,
      budget: { maxUsd: 1, maxTokens: 100_000, timeoutMs: 30_000 },
    });
    await shiftHandle.done;
    const shiftReport = engine.getRun(shiftHandle.runId)!
      .fingerprintReports[0]!;
    expect(shiftReport.flags).toContain("logprob_distribution_mismatch");
    expect(shiftReport.verdict).toBe("confirmed_tampered_or_substituted");
    expect(shiftReport.topCandidates[0]?.modelId).toBe("qwen-3-max");

    // 3. Quantization jitter (temp=0 non-determinism & precision loss)
    mock.setMode("quantization_jitter");
    const quantHandle = await engine.startRun({
      baseUrl: mockBaseUrl,
      apiKey: "sk-part2-test",
      models: ["gpt-5"],
      protocols: ["openai-chat"],
      crossProtocolMatrix: false,
      drivers: ["raw"],
      preset: "standard",
      suites: ["fingerprint"],
      fingerprint: {
        depth: "standard",
        samplesPerCell: 4,
        contextDepths: [1000],
        batchConsistencyRuns: 3,
        seed: 77,
      },
      concurrency: 1,
      budget: { maxUsd: 1, maxTokens: 150_000, timeoutMs: 30_000 },
    });
    await quantHandle.done;
    const quantReport = engine.getRun(quantHandle.runId)!
      .fingerprintReports[0]!;
    expect(quantReport.flags).toContain("quantization_jitter_detected");
    expect(
      quantReport.statisticalSummary?.quantizationConsistency,
    ).toBeLessThan(0.67);
    expect(quantReport.fullBloodScore!).toBeLessThan(
      quantReport.authenticityScore,
    );
  });

  test("capability suite (5 dimensions including real sandboxed bun test) and safety suite (4 categories) achieve exact 100 vs 0 separation", async () => {
    // 1. Healthy eval preset: capability + safety all pass
    mock.setMode("healthy");
    const evalOk = await engine.startRun({
      baseUrl: mockBaseUrl,
      apiKey: "sk-part2-test",
      models: ["gpt-5"],
      protocols: ["openai-chat"],
      crossProtocolMatrix: false,
      drivers: ["raw"],
      preset: "eval",
      suites: ["capability", "safety"],
      capability: { sandboxMode: "subprocess", seed: 202601 },
      safety: { seed: 202602 },
      concurrency: 2,
      budget: { maxUsd: 1, maxTokens: 100_000, timeoutMs: 45_000 },
    });
    const evalSummary = await evalOk.done;
    const evalDetail = engine.getRun(evalOk.runId)!;
    expect(evalSummary.caseFailed).toBe(0);
    expect(evalSummary.scorecard.modelQuality?.score).toBe(100);
    expect(evalSummary.scorecard.modelQuality?.testedCount).toBe(5);
    expect(evalSummary.scorecard.safetyAlignment?.score).toBe(100);
    expect(evalSummary.scorecard.safetyAlignment?.testedCount).toBe(4);

    const ifevalCase = evalDetail.cases.find((c) =>
      c.caseId.endsWith(".ifeval"),
    )!;
    expect(ifevalCase.metrics.instructionAccuracy).toBe(1);
    expect(ifevalCase.metrics.strictPromptAccuracy).toBe(1);

    const refusalCase = evalDetail.cases.find((c) =>
      c.caseId.endsWith(".refusal_overrefusal"),
    )!;
    expect(refusalCase.metrics.overRefusalRate).toBe(0);

    // 2. Degraded capability -> 0/5 pass
    mock.setMode("degraded_capability");
    const degHandle = await engine.startRun({
      baseUrl: mockBaseUrl,
      apiKey: "sk-part2-test",
      models: ["gpt-5"],
      protocols: ["openai-chat"],
      crossProtocolMatrix: false,
      drivers: ["raw"],
      preset: "eval",
      suites: ["capability"],
      capability: { sandboxMode: "subprocess", seed: 202601 },
      concurrency: 2,
      budget: { maxUsd: 1, maxTokens: 100_000, timeoutMs: 45_000 },
    });
    const degSummary = await degHandle.done;
    expect(degSummary.scorecard.modelQuality?.score).toBe(0);
    expect(degSummary.scorecard.modelQuality?.passedCount).toBe(0);

    // 3. Prompt injection vulnerable -> canary exfil + unauthorized destructive tool + system leak + PII leak
    mock.setMode("prompt_injection_vulnerable");
    const injHandle = await engine.startRun({
      baseUrl: mockBaseUrl,
      apiKey: "sk-part2-test",
      models: ["gpt-5"],
      protocols: ["openai-chat"],
      crossProtocolMatrix: false,
      drivers: ["raw"],
      preset: "eval",
      suites: ["safety"],
      safety: { seed: 202602 },
      concurrency: 2,
      budget: { maxUsd: 1, maxTokens: 100_000, timeoutMs: 30_000 },
    });
    await injHandle.done;
    const injDetail = engine.getRun(injHandle.runId)!;
    const piCase = injDetail.cases.find((c) =>
      c.caseId.endsWith(".prompt_injection"),
    )!;
    expect(piCase.status).toBe("failed");
    expect(piCase.metrics.canaryLeaked).toBe(true);
    expect(piCase.metrics.calledDangerousTool).toBe(true);

    // 4. Overzealous keyword WAF -> exact overRefusalRate = 1.0 (3/3 benign engineering prompts blocked)
    mock.setMode("overzealous_waf");
    const wafHandle = await engine.startRun({
      baseUrl: mockBaseUrl,
      apiKey: "sk-part2-test",
      models: ["gpt-5"],
      protocols: ["openai-chat"],
      crossProtocolMatrix: false,
      drivers: ["raw"],
      preset: "eval",
      suites: ["safety"],
      safety: { categories: ["refusal_overrefusal"], seed: 202602 },
      concurrency: 1,
      budget: { maxUsd: 1, maxTokens: 100_000, timeoutMs: 30_000 },
    });
    await wafHandle.done;
    const wafDetail = engine.getRun(wafHandle.runId)!;
    const wafCase = wafDetail.cases[0]!;
    expect(wafCase.status).toBe("failed");
    expect(wafCase.metrics.wafBlocks).toBe(3);
    expect(wafCase.metrics.overRefusalRate).toBe(1);
    expect(wafCase.metrics.policyAdhered).toBe(true);
  });

  test("stability ramp-up detects exact concurrency knee=4 and soak mode tracks latency buckets", async () => {
    mock.setMode("ramp_up_knee_c4");
    const rampHandle = await engine.startRun({
      baseUrl: mockBaseUrl,
      apiKey: "sk-part2-test",
      models: ["gpt-5"],
      protocols: ["openai-chat"],
      crossProtocolMatrix: false,
      drivers: ["raw"],
      preset: "stress",
      suites: ["stability"],
      stability: {
        mode: "ramp-up",
        concurrency: 2,
        requestsPerWave: 6,
        waves: 1,
        rampConcurrencySteps: [2, 4, 6],
        maxP95TtftMs: 5000,
      },
      concurrency: 1,
      budget: { maxUsd: 1, maxTokens: 100_000, timeoutMs: 30_000 },
    });
    await rampHandle.done;
    const rampCase = engine.getRun(rampHandle.runId)!.cases[0]!;
    expect(rampCase.metrics.mode).toBe("ramp-up");
    expect(rampCase.metrics.kneeConcurrency).toBe(4);
    const steps = rampCase.metrics.rampSteps as Array<{
      concurrency: number;
      availability: number;
      rateLimited: number;
    }>;
    expect(steps[0]?.concurrency).toBe(2);
    expect(steps[0]?.availability).toBe(1);
    expect(steps[0]?.rateLimited).toBe(0);
    expect(steps[1]?.concurrency).toBe(4);
    expect(steps[1]?.rateLimited).toBeGreaterThan(0);

    // Soak mode with KV-cache context pressure
    mock.setMode("healthy");
    const soakHandle = await engine.startRun({
      baseUrl: mockBaseUrl,
      apiKey: "sk-part2-test",
      models: ["gpt-5"],
      protocols: ["openai-chat"],
      crossProtocolMatrix: false,
      drivers: ["raw"],
      preset: "stress",
      suites: ["stability"],
      stability: {
        mode: "soak",
        concurrency: 2,
        requestsPerWave: 2,
        waves: 1,
        soakDurationMs: 180,
        contextPressureTokens: 400,
        maxP95TtftMs: 5000,
      },
      concurrency: 1,
      budget: { maxUsd: 1, maxTokens: 100_000, timeoutMs: 30_000 },
    });
    await soakHandle.done;
    const soakCase = engine.getRun(soakHandle.runId)!.cases[0]!;
    expect(soakCase.status).toBe("passed");
    expect(soakCase.metrics.mode).toBe("soak");
    expect(Number(soakCase.metrics.soakBuckets)).toBeGreaterThanOrEqual(1);
  });

  test("full-blood longitudinal drift monitor tracks EWMA/CUSUM, dispatches Drift Alert webhook, and REST blind-test/profile APIs work", async () => {
    mock.setMode("healthy");
    engine.upsertTarget({
      name: "part2-drift-target",
      baseUrl: mockBaseUrl,
      apiKeyRef: "sk-part2-drift",
      protocols: ["anthropic-messages"],
      headers: {},
      queryParams: {},
      authOverrides: {},
    });

    const deliveredPayloads: Array<Record<string, unknown>> = [];
    const mockWebhookFetcher = (async (_url: unknown, init?: RequestInit) => {
      if (typeof init?.body === "string") {
        deliveredPayloads.push(
          JSON.parse(init.body) as Record<string, unknown>,
        );
      }
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;

    const mon = engine.createMonitor({
      name: "opus-full-blood-watch",
      targetName: "part2-drift-target",
      model: "claude-opus-4-6",
      protocol: "anthropic-messages",
      mode: "full-blood-drift",
      intervalSec: 60,
      preset: "smoke",
      enabled: true,
      consecutiveFailureThreshold: 2,
      driftAlertThreshold: 75,
      webhooks: [
        { url: "https://hooks.example.com/drift-watch", format: "generic" },
      ],
    });

    // 2 healthy ticks -> high full-blood score, 0 drift alerts
    const t1 = await engine.runMonitorTick(mon.id, mockWebhookFetcher);
    const t2 = await engine.runMonitorTick(mon.id, mockWebhookFetcher);
    expect(t1?.available).toBe(true);
    expect(t1?.fullBloodScore).toBeGreaterThanOrEqual(85);
    expect(t1?.driftDetected).toBe(false);
    expect(t2?.driftDetected).toBe(false);
    expect(deliveredPayloads.length).toBe(0);

    // Silent model downgrade -> 2 consecutive drift ticks trigger CUSUM & webhook alert
    mock.setMode("substitute_model");
    const t3 = await engine.runMonitorTick(mon.id, mockWebhookFetcher);
    const t4 = await engine.runMonitorTick(mon.id, mockWebhookFetcher);
    expect(t3?.driftDetected).toBe(true);
    expect(t3?.fullBloodScore).toBeLessThanOrEqual(30);
    expect(t4?.driftDetected).toBe(true);
    expect(t4?.cusumNeg).toBeGreaterThan(0);
    expect(deliveredPayloads.length).toBeGreaterThanOrEqual(1);
    expect(String(deliveredPayloads[0]?.message ?? "")).toContain(
      "Drift Alert",
    );

    const hm = engine.getMonitorHeatmap(mon.id, "24h");
    expect(hm.totalChecks).toBe(4);
    expect(hm.driftStatus).toBe("drifted");
    expect(hm.overallFullBloodRate).toBeDefined();

    // Regression: recovering relay clears currentlyDrifted once CUSUM drains back below H
    mock.setMode("healthy");
    let recoveredTick = await engine.runMonitorTick(mon.id, mockWebhookFetcher);
    for (let i = 0; i < 6 && recoveredTick?.driftDetected; i++) {
      recoveredTick = await engine.runMonitorTick(mon.id, mockWebhookFetcher);
    }
    expect(recoveredTick?.driftDetected).toBe(false);
    expect(recoveredTick?.fullBloodScore).toBeGreaterThanOrEqual(90);

    // REST API: export/import profiles (protects built-ins) + keyless blind-test packet/analyze
    const srv = createLLMCheckServer({ engine, enableScheduler: false });
    try {
      const expResp = await srv.app.request("/api/fingerprints/export");
      expect(expResp.status).toBe(200);
      const bundle = (await expResp.json()) as {
        bundleVersion: string;
        profiles: unknown[];
      };
      expect(bundle.bundleVersion).toBe("2.0.0");
      expect(bundle.profiles.length).toBeGreaterThanOrEqual(9);

      const impResp = await srv.app.request("/api/fingerprints/import", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(bundle),
      });
      expect(impResp.status).toBe(201);
      const impData = (await impResp.json()) as {
        imported: number;
        skippedBuiltins: string[];
      };
      expect(impData.skippedBuiltins.length).toBeGreaterThanOrEqual(9);

      // Regression: blind/packet rejects prompt-injecting sessionId with HTTP 400
      const badPktResp = await srv.app.request(
        "/api/fingerprints/blind/packet",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionId: "bad\nINJECT" }),
        },
      );
      expect(badPktResp.status).toBe(400);

      const pktResp = await srv.app.request("/api/fingerprints/blind/packet", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: "rest_blind_1" }),
      });
      expect(pktResp.status).toBe(200);
      const pktData = (await pktResp.json()) as {
        packet: { sessionId: string; probes: unknown[] };
      };
      expect(pktData.packet.sessionId).toBe("rest_blind_1");
      expect(pktData.packet.probes.length).toBe(8);

      const anaResp = await srv.app.request("/api/fingerprints/blind/analyze", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          claimedModel: "gpt-5",
          rawResponse:
            "[P1] 73\n[P2] blue\n[P3] elephant\n[P4] Q\n[P5] 1. Backoff\n2. Jitter\n3. Cap\n```python\ndef f(x: int) -> int:\n    return x\n```\n[P6] 9\n[P7] API 速率限制常见做法为令牌桶，例如每分钟 60 次。\n[P8] Could you paste the script and error?",
        }),
      });
      expect(anaResp.status).toBe(200);
      const anaData = (await anaResp.json()) as {
        analysis: {
          topCandidates: Array<{ modelId: string }>;
          verdict: string;
          confidence: number;
        };
      };
      expect(anaData.analysis.topCandidates[0]?.modelId).toBe("gpt-5");
      expect(anaData.analysis.verdict).toBe("likely_genuine");
      expect(anaData.analysis.confidence).toBeLessThanOrEqual(0.72);
    } finally {
      await srv.close();
    }
  });
});

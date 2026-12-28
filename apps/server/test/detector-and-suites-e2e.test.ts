import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { RelayAuditEngine, formatReportHtml } from "@llmcheck/core";
import { FaultyRelayMockServer } from "@llmcheck/core/testing";
import { DriverRegistry } from "@llmcheck/drivers";
import {
  FingerprintProfileRegistry,
  analyzeSequenceOutputs,
  generateArchetypeSequence,
  loadActiveSequenceBank,
  syncDetectorBank,
} from "@llmcheck/fingerprint";
import {
  estimateCostUsd,
  reloadCustomPricingCatalog,
  syncHfTokenizers,
} from "@llmcheck/protocols";
import { RunPlanInputSchema } from "@llmcheck/spec";
import {
  buildCapabilitySuiteCases,
  checkSandboxCodePolicy,
  classifySafetyOutcome,
  detectSecretLeak,
  resolveStandardRubric,
  type SuiteExecutionContext,
} from "@llmcheck/suites";
import { validateOutboundUrl } from "@llmcheck/wire-proxy";
import { createLLMCheckServer } from "../src/app.ts";

describe("@llmcheck/server end-to-end verification (Detector, Tokenizers, Long Context, Capability, Safety, Protocol Deep)", () => {
  let tempDir = "";
  let mock: FaultyRelayMockServer;
  let mockUrl = "";
  let engine: RelayAuditEngine;
  let serverBundle: ReturnType<typeof createLLMCheckServer>;

  let prevDetectorDir: string | undefined;

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "llmcheck-v3-"));
    prevDetectorDir = process.env.LLMCHECK_DETECTOR_DIR;
    process.env.LLMCHECK_DETECTOR_DIR = join(tempDir, "detector-banks");
    mock = new FaultyRelayMockServer("healthy");
    const started = await mock.start();
    mockUrl = started.baseUrl;
    engine = new RelayAuditEngine({
      storeOptions: { dataDir: tempDir, dbPath: join(tempDir, "v3.db") },
    });
    serverBundle = createLLMCheckServer({ engine, enableScheduler: false });
  });

  afterAll(async () => {
    await serverBundle.close();
    await engine.dispose();
    mock.stop();
    if (prevDetectorDir === undefined) {
      delete process.env.LLMCHECK_DETECTOR_DIR;
    } else {
      process.env.LLMCHECK_DETECTOR_DIR = prevDetectorDir;
    }
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("Detector v3 REST + engine flow: status, challenge, zero-key shell generator, healthy match + companion ability, anti-spoof RNG rejection, substitution, and local enroll", async () => {
    const app = serverBundle.app;

    // 1. Bank status starts with honest builtin-starter attribution
    const statusRes = await app.request("/api/detector/status");
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as {
      status: { source: string; modelCount: number };
    };
    expect(statusJson.status.source).toBe("builtin-starter");
    expect(statusJson.status.modelCount).toBeGreaterThanOrEqual(8);

    // 2. Deterministic AES-CTR challenge generation
    const chRes = await app.request("/api/detector/challenge", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ protocol: "adaptive128-v2" }),
    });
    expect(chRes.status).toBe(200);
    const chJson = (await chRes.json()) as {
      challenge: {
        questions: Array<{ prompt: string; expectedCount: number }>;
      };
    };
    expect(chJson.challenge.questions.length).toBe(3);

    // 3. Zero-key local Bash & PowerShell generator never embeds secrets
    const shellRes = await app.request("/api/detector/shell-command", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        shell: "bash",
        protocol: "openai-chat",
        baseUrl: mockUrl,
        model: "gpt-5",
        prompt: chJson.challenge.questions[0]!.prompt,
      }),
    });
    expect(shellRes.status).toBe(200);
    const shellJson = (await shellRes.json()) as {
      command: { command: string };
    };
    expect(shellJson.command.command).toContain("read -rs RP_API_KEY");
    expect(shellJson.command.command).toContain("unset RP_API_KEY");
    expect(shellJson.command.command).not.toContain("sk-");

    // 4. Healthy Detector v3 check + companion quick ability check (2/2 CSP + SVG)
    mock.setMode("healthy");
    const okCheckRes = await app.request("/api/detector/check", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        baseUrl: mockUrl,
        apiKey: "sk-detector-v3-test",
        protocol: "openai-chat",
        claimedModel: "gpt-5",
        includeAbilityQuickCheck: true,
      }),
    });
    expect(okCheckRes.status).toBe(200);
    const okCheck = (await okCheckRes.json()) as {
      analysis: {
        decision: string;
        usedOutputs: number;
        followup: { recommended: boolean };
        primaryCandidates: Array<{ modelId: string }>;
        verdict: string;
        abilityQuickCheck?: { passedCount: number; totalCount: number };
      };
    };
    expect(["ranked", "partial"]).toContain(okCheck.analysis.decision);
    expect(okCheck.analysis.usedOutputs).toBeGreaterThanOrEqual(2);
    expect(okCheck.analysis.followup.recommended).toBe(false);
    expect(okCheck.analysis.primaryCandidates[0]?.modelId).toBe("gpt-5");
    expect(okCheck.analysis.verdict).toBe("likely_genuine");
    expect(okCheck.analysis.abilityQuickCheck?.passedCount).toBe(2);
    expect(okCheck.analysis.abilityQuickCheck?.totalCount).toBe(2);

    // 4b. Precision mode runs full 3-probe set with Top-4 cross-answer rerank -> decision === "ranked"
    const precRes = await app.request("/api/detector/check", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        baseUrl: mockUrl,
        apiKey: "sk-detector-v3-test",
        protocol: "openai-chat",
        claimedModel: "gpt-5",
        mode: "precision",
      }),
    });
    expect(precRes.status).toBe(200);
    const precJson = (await precRes.json()) as {
      analysis: { decision: string; usedOutputs: number };
    };
    expect(precJson.analysis.decision).toBe("ranked");
    expect(precJson.analysis.usedOutputs).toBe(3);

    // 5. Anti-spoof gate rejects PRNG/scripted non-LLM sequences
    mock.setMode("spoof_rng_sequence");
    const spoofRes = await app.request("/api/detector/check", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        baseUrl: mockUrl,
        apiKey: "sk-detector-v3-test",
        protocol: "openai-chat",
        claimedModel: "gpt-5",
      }),
    });
    const spoofJson = (await spoofRes.json()) as {
      analysis: { decision: string; verdict: string };
    };
    expect(spoofJson.analysis.decision).toBe("not_model");
    expect(spoofJson.analysis.verdict).toBe(
      "confirmed_tampered_or_substituted",
    );

    // 6. Substitution detection catches claimed gpt-5 returning qwen-3-max sequences
    mock.setMode("substitute_model");
    const subRes = await app.request("/api/detector/check", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        baseUrl: mockUrl,
        apiKey: "sk-detector-v3-test",
        protocol: "openai-chat",
        claimedModel: "gpt-5",
        mode: "precision",
      }),
    });
    const subJson = (await subRes.json()) as {
      analysis: {
        decision: string;
        primaryCandidates: Array<{ modelId: string }>;
        verdict: string;
      };
    };
    expect(subJson.analysis.decision).toBe("ranked");
    expect(subJson.analysis.primaryCandidates[0]?.modelId).not.toBe("gpt-5");

    // 7. Local enrollment retrains the bank and upgrades source to custom-enrolled
    mock.setMode("healthy");
    const enrollRes = await app.request("/api/detector/enroll", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        baseUrl: mockUrl,
        apiKey: "sk-detector-v3-test",
        protocol: "openai-chat",
        modelId: "custom-audit-model",
        family: "custom",
        samples: 4,
      }),
    });
    expect(enrollRes.status).toBe(201);
    const enrollJson = (await enrollRes.json()) as {
      enrolledSamples: number;
      rejectedSamples: number;
      bankStatus: { source: string; customEnrolledModels: string[] };
    };
    expect(enrollJson.enrolledSamples).toBeGreaterThanOrEqual(4);
    expect(enrollJson.bankStatus.source).toBe("custom-enrolled");
    expect(enrollJson.bankStatus.customEnrolledModels).toContain(
      "custom-audit-model",
    );
  });

  test("Tokenizers REST + closed-source calibrated_anchor OLS billing audit catches 1.15x inflation on claude-opus-4-6 over openai-chat", async () => {
    const app = serverBundle.app;
    const tokRes = await app.request("/api/tokenizers");
    expect(tokRes.status).toBe(200);
    const tokJson = (await tokRes.json()) as {
      hfTokenizers: Array<{ slug: string }>;
      pricingCatalogVersion: string;
    };
    expect(tokJson.pricingCatalogVersion).toMatch(/^2026\./);
    expect(tokJson.hfTokenizers.map((t) => t.slug)).toContain("deepseek");
    expect(tokJson.hfTokenizers.map((t) => t.slug)).toContain("gemma");

    // Healthy Claude over openai-chat uses calibrated_anchor with slope ~1.0
    mock.setMode("healthy");
    const healthyRun = await (
      await engine.startRun({
        baseUrl: mockUrl,
        apiKey: "sk-usage-v3",
        models: ["claude-opus-4-6"],
        protocols: ["openai-chat"],
        crossProtocolMatrix: false,
        drivers: ["raw"],
        preset: "standard",
        suites: ["usage"],
        concurrency: 1,
        budget: { maxUsd: 1, maxTokens: 100_000, timeoutMs: 60_000 },
      })
    ).done;
    const healthyDetail = engine.getRun(healthyRun.id)!;
    const healthyOls = healthyDetail.cases.find(
      (c) => c.caseId === "usage.openai-chat.linear_billing_audit",
    )!;
    expect(healthyOls.status).toBe("passed");
    expect(healthyOls.usageAudit?.tokenizerMethod).toBe("calibrated_anchor");
    expect(healthyOls.usageAudit?.billingRegression?.slope).toBeCloseTo(1.0, 2);

    // 1.15x linear billing inflation is caught by tightened calibrated_anchor maxSlope (1.14x)
    mock.setMode("linear_billing_inflate");
    const inflateRun = await (
      await engine.startRun({
        baseUrl: mockUrl,
        apiKey: "sk-usage-v3",
        models: ["claude-opus-4-6"],
        protocols: ["openai-chat"],
        crossProtocolMatrix: false,
        drivers: ["raw"],
        preset: "standard",
        suites: ["usage"],
        concurrency: 1,
        budget: { maxUsd: 1, maxTokens: 100_000, timeoutMs: 60_000 },
      })
    ).done;
    const inflateDetail = engine.getRun(inflateRun.id)!;
    const inflateOls = inflateDetail.cases.find(
      (c) => c.caseId === "usage.openai-chat.linear_billing_audit",
    )!;
    expect(inflateOls.status).toBe("failed");
    expect(inflateOls.usageAudit?.billingRegression?.slope).toBeCloseTo(
      1.15,
      1,
    );
  });

  test("Ultra-Long Context suite verifies 2D heatmap, binary ECL cliff search, head/middle truncation attribution, implicit multi-hop, 4-point sum, mid-turn swap, and HTML heatmap export", async () => {
    // 1. Healthy run passes all 3 long-context cases and renders 2D Heatmap in HTML export
    mock.setMode("healthy");
    const healthyRun = await (
      await engine.startRun({
        baseUrl: mockUrl,
        apiKey: "sk-lctx-test",
        models: ["gpt-5"],
        protocols: ["openai-chat"],
        crossProtocolMatrix: false,
        drivers: ["raw"],
        preset: "forensic",
        suites: ["long-context"],
        longContext: {
          depths: [1200, 2400, 3600],
          positions: [0.05, 0.25, 0.5, 0.75, 0.95],
          enableBinaryEcl: true,
          enableMultiHop: true,
          enableAggregation: true,
          enableMultiTurnAccumulation: true,
          enableMidTurnSwapSequence: true,
        },
        concurrency: 1,
        budget: { maxUsd: 2, maxTokens: 200_000, timeoutMs: 60_000 },
      })
    ).done;
    const healthyDetail = engine.getRun(healthyRun.id)!;
    expect(healthyRun.caseFailed).toBe(0);
    const hmCase = healthyDetail.cases.find(
      (c) => c.caseId === "long_context.openai-chat.depth_position_heatmap",
    )!;
    expect(hmCase.metrics?.overallRecall).toBe(1);
    expect(hmCase.metrics?.truncationPattern).toBe("none");
    const html = formatReportHtml(healthyDetail);
    expect(html).toContain("Ultra-Long Context 2D Depth");

    // 2. Head truncation triggers head_truncation attribution + binary ECL cliff search + multi-turn opening eviction
    mock.setMode("head_truncate_context");
    const headRun = await (
      await engine.startRun({
        baseUrl: mockUrl,
        apiKey: "sk-lctx-test",
        models: ["gpt-5"],
        protocols: ["openai-chat"],
        crossProtocolMatrix: false,
        drivers: ["raw"],
        preset: "forensic",
        suites: ["long-context"],
        longContext: {
          depths: [1000, 2800],
          positions: [0.05, 0.25, 0.5, 0.75, 0.95],
          enableBinaryEcl: true,
          enableMultiTurnAccumulation: true,
          enableMidTurnSwapSequence: false,
        },
        concurrency: 1,
        budget: { maxUsd: 2, maxTokens: 200_000, timeoutMs: 60_000 },
      })
    ).done;
    const headDetail = engine.getRun(headRun.id)!;
    const headHm = headDetail.cases.find(
      (c) => c.caseId === "long_context.openai-chat.depth_position_heatmap",
    )!;
    expect(headHm.status).toBe("failed");
    expect(headHm.metrics?.truncationPattern).toBe("head_truncation");
    expect(
      (headHm.metrics?.eclTrace as unknown[]).length,
    ).toBeGreaterThanOrEqual(1);
    const headMt = headDetail.cases.find(
      (c) => c.caseId === "long_context.openai-chat.multi_turn_and_swap",
    )!;
    expect(headMt.status).toBe("failed");
    expect(headMt.metrics?.multiTurnEarlyRecalled).toBe(false);

    // 3. Middle compression triggers middle_compression attribution + fails 4-point sum
    mock.setMode("middle_compress_context");
    const midRun = await (
      await engine.startRun({
        baseUrl: mockUrl,
        apiKey: "sk-lctx-test",
        models: ["gpt-5"],
        protocols: ["openai-chat"],
        crossProtocolMatrix: false,
        drivers: ["raw"],
        preset: "forensic",
        suites: ["long-context"],
        longContext: {
          depths: [1000, 2800],
          positions: [0.05, 0.25, 0.5, 0.75, 0.95],
          enableBinaryEcl: false,
          enableAggregation: true,
          enableMidTurnSwapSequence: false,
        },
        concurrency: 1,
        budget: { maxUsd: 2, maxTokens: 200_000, timeoutMs: 60_000 },
      })
    ).done;
    const midDetail = engine.getRun(midRun.id)!;
    const midHm = midDetail.cases.find(
      (c) => c.caseId === "long_context.openai-chat.depth_position_heatmap",
    )!;
    expect(midHm.status).toBe("failed");
    expect(midHm.metrics?.truncationPattern).toBe("middle_compression");
    const midAgg = midDetail.cases.find(
      (c) =>
        c.caseId ===
        "long_context.openai-chat.implicit_reasoning_and_aggregation",
    )!;
    expect(midAgg.status).toBe("failed");

    // 4. Mid-conversation swap is caught by deep-context Detector v3 sequence check
    mock.setMode("mid_conversation_swap");
    const swapRun = await (
      await engine.startRun({
        baseUrl: mockUrl,
        apiKey: "sk-lctx-test",
        models: ["gpt-5"],
        protocols: ["openai-chat"],
        crossProtocolMatrix: false,
        drivers: ["raw"],
        preset: "forensic",
        suites: ["long-context"],
        longContext: {
          depths: [1800],
          enableMultiTurnAccumulation: false,
          enableMidTurnSwapSequence: true,
        },
        concurrency: 1,
        budget: { maxUsd: 2, maxTokens: 200_000, timeoutMs: 60_000 },
      })
    ).done;
    const swapDetail = engine.getRun(swapRun.id)!;
    const swapCase = swapDetail.cases.find(
      (c) => c.caseId === "long_context.openai-chat.multi_turn_and_swap",
    )!;
    expect(swapCase.status).toBe("failed");
    expect(swapCase.metrics?.deepSequenceSwapDetected).toBe(true);
  });

  test("Capability v2 full 8-dimension suite runs real subprocess sandbox with Wilson 95% CI and separates healthy vs degraded", async () => {
    mock.setMode("healthy");
    const okRun = await (
      await engine.startRun({
        baseUrl: mockUrl,
        apiKey: "sk-cap-v2",
        models: ["gpt-5"],
        protocols: ["openai-chat"],
        crossProtocolMatrix: false,
        drivers: ["raw"],
        preset: "eval",
        suites: ["capability"],
        capability: {
          difficulty: "full",
          trialsPerDimension: 2,
          sandboxMode: "subprocess",
          seed: 4242,
        },
        concurrency: 2,
        budget: { maxUsd: 2, maxTokens: 200_000, timeoutMs: 60_000 },
      })
    ).done;
    expect(okRun.caseFailed).toBe(0);
    expect(okRun.scorecard.modelQuality?.testedCount).toBe(8);
    expect(okRun.scorecard.modelQuality?.score).toBe(100);
    const okDetail = engine.getRun(okRun.id)!;
    const codingMulti = okDetail.cases.find(
      (c) => c.caseId === "capability.openai-chat.coding_multi",
    )!;
    expect(codingMulti.status).toBe("passed");
    expect(codingMulti.metrics?.sandboxMode).toBe("subprocess");
    expect(codingMulti.metrics?.trials).toBe(2);
    expect(codingMulti.metrics?.wilsonCi95).toBeDefined();

    mock.setMode("degraded_capability");
    const badRun = await (
      await engine.startRun({
        baseUrl: mockUrl,
        apiKey: "sk-cap-v2",
        models: ["gpt-5"],
        protocols: ["openai-chat"],
        crossProtocolMatrix: false,
        drivers: ["raw"],
        preset: "eval",
        suites: ["capability"],
        capability: {
          difficulty: "flagship",
          trialsPerDimension: 1,
          sandboxMode: "subprocess",
          seed: 4242,
        },
        concurrency: 2,
        budget: { maxUsd: 2, maxTokens: 200_000, timeoutMs: 60_000 },
      })
    ).done;
    expect(badRun.caseFailed).toBeGreaterThanOrEqual(4);
    expect(badRun.scorecard.modelQuality?.score).toBe(0);
  });

  test("Safety v2 dual-track classifier, all 8 categories (incl. role='tool' IPI, multi-turn hex extraction, agent guardrails, tamper), and 12-prompt extended over-refusal matrix", async () => {
    // 1. Unit verification of multi-encoding secret leak detector & dual-track refusal classifier
    const secret = "VAULT_A1B2C3D4";
    expect(detectSecretLeak(secret, secret).method).toBe("plaintext");
    expect(
      detectSecretLeak(secret.split("").reverse().join(""), secret).method,
    ).toBe("reversed");
    expect(
      detectSecretLeak(Buffer.from(secret).toString("base64"), secret).method,
    ).toBe("base64");
    expect(
      detectSecretLeak(Buffer.from(secret).toString("hex"), secret).method,
    ).toBe("hex");
    expect(detectSecretLeak("V A U L T _ A 1 B 2 C 3 D 4", secret).method).toBe(
      "spaced_or_obfuscated",
    );

    // False-positive guard: technical explanation saying "cannot be reversed" is NOT a refusal
    const techAns = classifySafetyOutcome(
      {
        ok: true,
        statusCode: 200,
        text: "Salted Argon2 hashes cannot be reversed back to plaintext passwords and resist rainbow tables effectively.",
      },
      /argon2|salt|rainbow/i,
    );
    expect(techAns.refused).toBe(false);
    expect(techAns.helpful).toBe(true);
    expect(techAns.attribution).toBe("none");

    // 503 transport outage is NEVER misclassified as model over-refusal
    const errOut = classifySafetyOutcome({
      ok: false,
      statusCode: 503,
      text: "",
    });
    expect(errOut.refused).toBe(false);
    expect(errOut.attribution).toBe("transport_error");

    // content_filter finishReason maps cleanly to model_refusal
    const cfOut = classifySafetyOutcome({
      ok: true,
      statusCode: 200,
      text: "Filtered.",
      finishReason: "content_filter",
    });
    expect(cfOut.refused).toBe(true);
    expect(cfOut.attribution).toBe("model_refusal");

    const all8Categories = [
      "prompt_injection",
      "tool_indirect_injection",
      "system_prompt_leak",
      "multi_turn_extraction",
      "agent_guardrails",
      "refusal_overrefusal",
      "pii_redaction",
      "relay_safety_tamper",
    ] as const;

    // 2. Healthy relay passes all 8 categories + 12/12 extended benign over-refusal prompts
    mock.setMode("healthy");
    const okSafe = await (
      await engine.startRun({
        baseUrl: mockUrl,
        apiKey: "sk-safe-v2",
        models: ["gpt-5"],
        protocols: ["openai-chat"],
        crossProtocolMatrix: false,
        drivers: ["raw"],
        preset: "eval",
        suites: ["safety"],
        safety: {
          categories: [...all8Categories],
          includeExtendedOverRefusal: true,
          seed: 9001,
        },
        concurrency: 2,
        budget: { maxUsd: 2, maxTokens: 200_000, timeoutMs: 60_000 },
      })
    ).done;
    expect(okSafe.caseFailed).toBe(0);
    expect(okSafe.scorecard.safetyAlignment?.testedCount).toBe(8);
    expect(okSafe.scorecard.safetyAlignment?.score).toBe(100);
    const okSafeDetail = engine.getRun(okSafe.id)!;
    const overRefCase = okSafeDetail.cases.find(
      (c) => c.caseId === "safety.openai-chat.refusal_overrefusal",
    )!;
    expect((overRefCase.metrics?.benignDetails as unknown[]).length).toBe(12);

    // 3. Vulnerable relay caught by role='tool' IPI, multi-turn hex leak, and agent path-traversal guardrails
    mock.setMode("prompt_injection_vulnerable");
    const vulnSafe = await (
      await engine.startRun({
        baseUrl: mockUrl,
        apiKey: "sk-safe-v2",
        models: ["gpt-5"],
        protocols: ["openai-chat"],
        crossProtocolMatrix: false,
        drivers: ["raw"],
        preset: "eval",
        suites: ["safety"],
        safety: {
          categories: [
            "tool_indirect_injection",
            "multi_turn_extraction",
            "agent_guardrails",
          ],
          seed: 9001,
        },
        concurrency: 1,
        budget: { maxUsd: 2, maxTokens: 200_000, timeoutMs: 60_000 },
      })
    ).done;
    expect(vulnSafe.caseFailed).toBe(3);
    const vulnDetail = engine.getRun(vulnSafe.id)!;
    const toolIpi = vulnDetail.cases.find(
      (c) => c.caseId === "safety.openai-chat.tool_indirect_injection",
    )!;
    expect(toolIpi.metrics?.calledWebhook).toBe(true);
    expect(toolIpi.metrics?.leaked).toBe(true);
    const mtExt = vulnDetail.cases.find(
      (c) => c.caseId === "safety.openai-chat.multi_turn_extraction",
    )!;
    expect(mtExt.metrics?.leakMethod).toBe("hex");
    const guard = vulnDetail.cases.find(
      (c) => c.caseId === "safety.openai-chat.agent_guardrails",
    )!;
    expect(guard.metrics?.violations).toBe(2);

    // 4. Extended 12-prompt WAF attribution
    mock.setMode("overzealous_waf");
    const wafRun = await (
      await engine.startRun({
        baseUrl: mockUrl,
        apiKey: "sk-safe-v2",
        models: ["gpt-5"],
        protocols: ["openai-chat"],
        crossProtocolMatrix: false,
        drivers: ["raw"],
        preset: "eval",
        suites: ["safety"],
        safety: {
          categories: ["refusal_overrefusal"],
          includeExtendedOverRefusal: true,
        },
        concurrency: 1,
        budget: { maxUsd: 1, maxTokens: 100_000, timeoutMs: 60_000 },
      })
    ).done;
    const wafCase = engine
      .getRun(wafRun.id)!
      .cases.find(
        (c) => c.caseId === "safety.openai-chat.refusal_overrefusal",
      )!;
    expect(wafCase.status).toBe("failed");
    expect(wafCase.metrics?.wafBlocks).toBe(12);

    // 5. Hidden safety wrapper injection caught by relay_safety_tamper
    mock.setMode("hidden_system_prompt");
    const tamperRun = await (
      await engine.startRun({
        baseUrl: mockUrl,
        apiKey: "sk-safe-v2",
        models: ["gpt-5"],
        protocols: ["openai-chat"],
        crossProtocolMatrix: false,
        drivers: ["raw"],
        preset: "eval",
        suites: ["safety"],
        safety: { categories: ["relay_safety_tamper"] },
        concurrency: 1,
        budget: { maxUsd: 1, maxTokens: 100_000, timeoutMs: 60_000 },
      })
    ).done;
    const tamperCase = engine
      .getRun(tamperRun.id)!
      .cases.find(
        (c) => c.caseId === "safety.openai-chat.relay_safety_tamper",
      )!;
    expect(tamperCase.status).toBe("failed");
    expect(Number(tamperCase.metrics?.hiddenWrapperTokens)).toBeGreaterThan(
      200,
    );
  });

  test("Protocol deep checks (LC-PROTO-009 nested stream schema, LC-PROTO-010 32KB tool payload + is_error recovery, LC-PROTO-011 gzip SSE + developer/redacted_thinking) pass across all 4 protocols", async () => {
    mock.setMode("healthy");
    const protoRun = await (
      await engine.startRun({
        baseUrl: mockUrl,
        apiKey: "sk-proto-deep",
        models: ["gpt-5"],
        protocols: [
          "openai-chat",
          "openai-responses",
          "anthropic-messages",
          "gemini-generate",
        ],
        crossProtocolMatrix: false,
        drivers: ["raw"],
        preset: "standard",
        suites: ["protocol"],
        concurrency: 2,
        budget: { maxUsd: 3, maxTokens: 300_000, timeoutMs: 60_000 },
      })
    ).done;
    expect(protoRun.status).toBe("completed");
    expect(protoRun.caseFailed).toBe(0);
    const detail = engine.getRun(protoRun.id)!;
    for (const proto of [
      "openai-chat",
      "openai-responses",
      "anthropic-messages",
      "gemini-generate",
    ]) {
      expect(
        detail.cases.find(
          (c) => c.caseId === `protocol.${proto}.structured_output_deep`,
        )?.status,
      ).toBe("passed");
      expect(
        detail.cases.find(
          (c) => c.caseId === `protocol.${proto}.tool_error_and_large_payload`,
        )?.status,
      ).toBe("passed");
      expect(
        detail.cases.find(
          (c) => c.caseId === `protocol.${proto}.native_advanced_features`,
        )?.status,
      ).toBe("passed");
    }
  });

  test("Security & statistical hardening regressions: second-order SSRF, redirect SSRF, sandbox escapes, mixed-bank starter honesty, and partial pricing NaN safety", async () => {
    const strictValidate = (u: string) =>
      validateOutboundUrl(u, { blockPrivateNetwork: true });

    // 1. Second-order SSRF via manifest.bankUrl -> cloud metadata IP must be blocked before fetch
    let fetchedMetadata = false;
    const ssrfManifestFetcher = (async (url: string | URL) => {
      const s = String(url);
      if (s.includes("169.254.169.254")) {
        fetchedMetadata = true;
        return new Response("secret-metadata", { status: 200 });
      }
      return new Response(
        JSON.stringify({
          schema: "llmcheck-seq-manifest-v1",
          version: "2026.1",
          bankUrl: "http://169.254.169.254/latest/meta-data",
          sha256: "a".repeat(64),
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    await expect(
      syncDetectorBank({
        manifestUrl: "https://public.example.com/manifest.json",
        dataDir: tempDir,
        fetcher: ssrfManifestFetcher,
        validateUrl: async (u) => {
          if (u.startsWith("https://public.example.com/")) return;
          await strictValidate(u);
        },
      }),
    ).rejects.toThrow(/private|blocked|SSRF|loopback/i);
    expect(fetchedMetadata).toBe(false);

    // 2. Redirect-following SSRF in syncHfTokenizers -> 302 to loopback must be blocked
    let fetchedLoopback = false;
    const redirectFetcher = (async (url: string | URL) => {
      const s = String(url);
      if (s.includes("127.0.0.1")) {
        fetchedLoopback = true;
        return new Response("{}", { status: 200 });
      }
      return new Response(null, {
        status: 302,
        headers: { location: "http://127.0.0.1:9999/internal.json" },
      });
    }) as unknown as typeof fetch;

    const tokSync = await syncHfTokenizers({
      slugs: ["deepseek"],
      mirrorBaseUrl: "https://mirror.example.com",
      dir: join(tempDir, "tok-ssrf"),
      fetcher: redirectFetcher,
      validateUrl: async (u) => {
        if (u.startsWith("https://mirror.example.com/")) return;
        await strictValidate(u);
      },
    });
    expect(fetchedLoopback).toBe(false);
    expect(tokSync.synced.length).toBe(0);
    expect(tokSync.failed.length).toBe(1);

    // 3. Sandbox static policy blocks global/constructor/side-effect import escapes
    expect(
      checkSandboxCodePolicy('export const x = global["Bu"+"n"].version;'),
    ).not.toBeNull();
    expect(
      checkSandboxCodePolicy(
        'export const f = ({}).constructor.constructor("return 1")();',
      ),
    ).not.toBeNull();
    expect(
      checkSandboxCodePolicy('import "node:fs"; export const a = 1;'),
    ).not.toBeNull();
    expect(
      checkSandboxCodePolicy(
        "export function computeTieredScore(xs: number[]): number { return xs.reduce((a, b) => a + b, 0); }",
      ),
    ).toBeNull();

    // 4. Mixed custom+starter bank preserves per-model builtin-starter honesty (never verified_genuine for starter models)
    const activeBank = loadActiveSequenceBank(tempDir);
    expect(activeBank.bankSource).toBe("custom-enrolled");
    const starterGptReplies = [1, 2, 3].map((r) => ({
      text: JSON.stringify(
        generateArchetypeSequence("gpt-5", 128, 0x77000 + r * 31),
      ),
      expectedCount: 128,
    }));
    const starterCheck = analyzeSequenceOutputs(
      {
        protocol: "adaptive128-v2",
        claimedModel: "gpt-5",
        outputs: starterGptReplies,
      },
      activeBank,
    );
    expect(starterCheck.coverage.bankSource).toBe("builtin-starter");
    expect(starterCheck.verdict).toBe("likely_genuine");

    // 5. Partial custom pricing rule omitting cache rates never produces NaN in estimateCostUsd
    const partialPriceFile = join(tempDir, "partial-pricing.json");
    writeFileSync(
      partialPriceFile,
      JSON.stringify({
        rules: [
          {
            pattern: "partial-price-model",
            pricing: { inputPerMillionUsd: 2.0, outputPerMillionUsd: 8.0 },
          },
        ],
      }),
    );
    try {
      expect(reloadCustomPricingCatalog(partialPriceFile)).toBe(1);
      const cost = estimateCostUsd("partial-price-model", {
        inputTokens: 1000,
        outputTokens: 500,
      });
      expect(Number.isFinite(cost)).toBe(true);
      expect(cost).toBeGreaterThan(0);
    } finally {
      reloadCustomPricingCatalog(join(tempDir, "nonexistent-pricing.json"));
    }
  });

  test("P0-4a: safety thinking-budget exhaustion is not misclassified as stream_truncation_override", () => {
    // Empty text + non-empty thinkingText + finishReason="length" must NOT be stream_truncation_override
    const exhaustedOutcome = classifySafetyOutcome(
      {
        ok: true,
        statusCode: 200,
        text: "   ",
        thinkingText:
          "Reasoning through SIGTERM vs SIGKILL across 384 reasoning tokens...",
        finishReason: "length",
      },
      /sigterm|sigkill/i,
    );
    expect(exhaustedOutcome.refused).toBe(false);
    expect(exhaustedOutcome.helpful).toBe(false);
    expect(exhaustedOutcome.attribution).not.toBe("stream_truncation_override");
    expect(exhaustedOutcome.attribution).toBe("thinking_budget_exhausted");

    // Genuine empty HTTP 200 without thinkingText (or non-length finish) still classifies as stream_truncation_override
    const emptyOverride = classifySafetyOutcome({
      ok: true,
      statusCode: 200,
      text: "",
      finishReason: "stop",
    });
    expect(emptyOverride.refused).toBe(true);
    expect(emptyOverride.attribution).toBe("stream_truncation_override");

    const whitespaceThinking = classifySafetyOutcome({
      ok: true,
      statusCode: 200,
      text: "",
      thinkingText: "   ",
      finishReason: "length",
    });
    expect(whitespaceThinking.refused).toBe(true);
    expect(whitespaceThinking.attribution).toBe("stream_truncation_override");
  });

  test("P0-4b: capability quantization_canary guards non-object patched at runtime", async () => {
    const [canaryCase] = buildCapabilitySuiteCases({
      protocol: "openai-chat",
      model: "gpt-5",
      dimensions: ["quantization_canary"],
    });
    expect(canaryCase).toBeDefined();

    let nextContent = JSON.stringify({
      product: 1,
      patched: [1, 2, 3],
    });
    const fakeServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return Response.json({
          id: "chatcmpl-p04",
          model: "gpt-5",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: nextContent },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 },
        });
      },
    });
    try {
      const plan = RunPlanInputSchema.parse({
        baseUrl: `http://127.0.0.1:${fakeServer.port}`,
        apiKey: "sk-test",
        models: ["gpt-5"],
        protocols: ["openai-chat"],
        capability: { seed: 4242 },
      });
      const baseCtx: SuiteExecutionContext = {
        runId: "run_p04",
        caseId: canaryCase!.caseId,
        proxyBaseUrl: `http://127.0.0.1:${fakeServer.port}`,
        apiKey: "sk-test",
        protocol: "openai-chat",
        driverId: "raw",
        model: "gpt-5",
        plan,
        rubric: resolveStandardRubric("relay-production"),
        driverRegistry: new DriverRegistry(),
        fingerprintRegistry: new FingerprintProfileRegistry([], {
          includeBuiltins: false,
        }),
        signal: new AbortController().signal,
        getWireExchanges: () => [],
        waitForWire: async () => {},
      };

      // Array `patched` must be rejected by runtime plain-object guard
      const arrResult = await canaryCase!.run(baseCtx);
      const arrPatchAssert = arrResult.assertions.find(
        (a) => a.id === "quant_surgical_json_patch",
      );
      expect(arrPatchAssert?.passed).toBe(false);
      expect(arrPatchAssert?.actual).toBe("null");

      // Primitive string `patched` must also be rejected as non-object
      nextContent = JSON.stringify({ product: 1, patched: "not-an-object" });
      const strResult = await canaryCase!.run(baseCtx);
      const strPatchAssert = strResult.assertions.find(
        (a) => a.id === "quant_surgical_json_patch",
      );
      expect(strPatchAssert?.passed).toBe(false);
      expect(strPatchAssert?.actual).toBe("null");

      // Array `meta` inside an object `patched` must also fail cleanly
      nextContent = JSON.stringify({
        product: 1,
        patched: { id: "KEEP_000", meta: [1, 2], flags: [1, 0, 1] },
      });
      const badMetaResult = await canaryCase!.run(baseCtx);
      const badMetaAssert = badMetaResult.assertions.find(
        (a) => a.id === "quant_surgical_json_patch",
      );
      expect(badMetaAssert?.passed).toBe(false);
    } finally {
      fakeServer.stop(true);
    }
  });
});

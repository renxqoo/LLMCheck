import { describe, expect, test } from "bun:test";
import type {
  NormalizedRequest,
  NormalizedResponse,
} from "@llmcheck/protocols";
import {
  calibrateModelProfile,
  FingerprintProfileRegistry,
  generateArchetypeSequence,
  jensenShannonDivergence,
  jsdToSimilarity,
  rankCandidatesMultiEngine,
  runDeepContextSequenceSwap,
  runFingerprintForensics,
  type CalibrationProgressEvent,
} from "../src/index.ts";
import { runBehavioralQuantizationLayer } from "../src/layers/l4b-behavioral.ts";
import { runNeedleAudit } from "../src/layers/l4-needles.ts";
import {
  analyzeSequenceWithAdapter,
  type SequenceEngineAdapter,
} from "../src/sequence/analyze.ts";

describe("@llmcheck/fingerprint", () => {
  test("computes bounded symmetric Jensen-Shannon divergence", () => {
    expect(
      jensenShannonDivergence({ a: 0.5, b: 0.5 }, { a: 0.5, b: 0.5 }),
    ).toBe(0);
    expect(jensenShannonDivergence({ a: 1 }, { b: 1 })).toBe(1);
    const d1 = jensenShannonDivergence({ a: 0.8, b: 0.2 }, { a: 0.3, b: 0.7 });
    const d2 = jensenShannonDivergence({ a: 0.3, b: 0.7 }, { a: 0.8, b: 0.2 });
    expect(d1).toBe(d2);
    expect(jsdToSimilarity(0)).toBe(1);
    expect(jsdToSimilarity(1)).toBe(0);
  });

  test("catches tampered signature acceptance as confirmed_tampered_or_substituted", async () => {
    const registry = new FingerprintProfileRegistry();
    const fakeRequester = async (
      req: NormalizedRequest,
    ): Promise<NormalizedResponse> => {
      // Simulate a shady proxy that returns a fake signature AND accepts mutated signatures with 200 OK
      const prompt = String(
        req.messages[req.messages.length - 1]?.content ?? "",
      );
      let text = "42";
      if (prompt.includes("color")) text = "blue";
      if (prompt.includes("animal")) text = "elephant";
      if (prompt.includes("letter")) text = "K";
      if (prompt.includes("Gold")) text = "Au";
      return {
        protocol: req.protocol,
        statusCode: 200,
        ok: true,
        responseId: "msg_fake_123",
        echoedModel: req.model,
        text,
        thinkingText: "step 1",
        thinkingSignature: "fake_sig_0123456789abcdef0123456789",
        toolCalls: [],
        finishReason: "stop",
        usage: { inputTokens: 25, outputTokens: 10, totalTokens: 35 },
        rawBodyText: "",
        headers: {},
        totalMs: 20,
        aborted: false,
      };
    };

    const report = await runFingerprintForensics({
      baseUrl: "http://localhost",
      apiKey: "sk-test",
      protocol: "anthropic-messages",
      claimedModel: "claude-opus-4-6",
      depth: "quick",
      samplesPerCell: 3,
      contextDepths: [500],
      batchConsistencyRuns: 3,
      registry,
      requester: fakeRequester,
    });

    expect(report.verdict).toBe("confirmed_tampered_or_substituted");
    expect(report.flags).toContain("tampered_signature_accepted");
  });

  test("detects model substitution via JSD when Qwen distribution poses as Claude Opus", async () => {
    const registry = new FingerprintProfileRegistry();
    const validSig = "real_opus_sig_0123456789abcdef0123456789";

    const substitutedRequester = async (
      req: NormalizedRequest,
    ): Promise<NormalizedResponse> => {
      const last = req.messages[req.messages.length - 1];
      const prompt = typeof last?.content === "string" ? last.content : "";
      // Reject tampered signature only to isolate Layer 3 JSD detection
      const prevAssistant = req.messages.find(
        (m) => m.role === "assistant" && m.thinkingSignature,
      );
      if (prevAssistant && prevAssistant.thinkingSignature !== validSig) {
        return {
          protocol: req.protocol,
          statusCode: 400,
          ok: false,
          text: "",
          toolCalls: [],
          usage: {},
          rawBodyText: "invalid signature",
          headers: {},
          totalMs: 10,
          aborted: false,
        };
      }

      // Emit Qwen-like single-token priors instead of Claude Opus
      let text = "68";
      if (prompt.includes("color")) text = "red";
      else if (prompt.includes("animal")) text = "cat";
      else if (prompt.includes("letter")) text = "A";
      else if (prompt.includes("CRITICAL AUDIT RECORD")) {
        const m = /RPKEY-[A-F0-9]+/.exec(prompt);
        text = m ? m[0] : "missing";
      } else if (prompt.includes("Gold")) {
        text = "Au";
      }

      return {
        protocol: req.protocol,
        statusCode: 200,
        ok: true,
        responseId: "msg_123",
        echoedModel: req.model,
        text,
        thinkingText: req.thinking?.enabled ? "thinking" : undefined,
        thinkingSignature: req.thinking?.enabled ? validSig : undefined,
        toolCalls: [],
        finishReason: "stop",
        usage: { inputTokens: 25, outputTokens: 8, totalTokens: 33 },
        rawBodyText: "",
        headers: {},
        totalMs: 15,
        aborted: false,
      };
    };

    const report = await runFingerprintForensics({
      baseUrl: "http://localhost",
      apiKey: "sk-test",
      protocol: "anthropic-messages",
      claimedModel: "claude-opus-4-6",
      depth: "quick",
      samplesPerCell: 4,
      contextDepths: [500],
      batchConsistencyRuns: 3,
      registry,
      requester: substitutedRequester,
    });

    expect(report.flags).toContain("behavioral_substitution_detected");
    expect(report.topCandidates[0]?.modelId).toBe("qwen-3-max");
    expect(report.verdict).toBe("confirmed_tampered_or_substituted");
  });

  test("preserves L3s out_of_bank diagnostics and reports honest abort messages instead of fake HTTP errors", async () => {
    const registry = new FingerprintProfileRegistry();
    const ac = new AbortController();
    let callCount = 0;

    const abortingRequester = async (
      req: NormalizedRequest,
    ): Promise<NormalizedResponse> => {
      callCount += 1;
      const prompt = String(
        req.messages[req.messages.length - 1]?.content ?? "",
      );
      // Let L0 + L2 + L3s sequence probes succeed, then abort right as L3 starts (like BUDGET_EXCEEDED)
      if (prompt.includes("Choose 128 integers")) {
        const nums = Array.from(
          { length: 128 },
          (_, i) => ((i * 37 + callCount * 13) % 355) + 1,
        );
        if (callCount >= 10) ac.abort();
        return {
          protocol: req.protocol,
          statusCode: 200,
          ok: true,
          responseId: `seq_${callCount}`,
          echoedModel: req.model,
          text: JSON.stringify(nums),
          toolCalls: [],
          finishReason: "stop",
          usage: { inputTokens: 60, outputTokens: 280, totalTokens: 340 },
          rawBodyText: "",
          headers: {},
          totalMs: 12,
          aborted: false,
        };
      }
      return {
        protocol: req.protocol,
        statusCode: 200,
        ok: true,
        responseId: `resp_${callCount}`,
        echoedModel: req.model,
        text: "ok",
        toolCalls: [],
        finishReason: "stop",
        usage: { inputTokens: 40, outputTokens: 8, totalTokens: 48 },
        rawBodyText: "",
        headers: {},
        totalMs: 10,
        aborted: false,
      };
    };

    const report = await runFingerprintForensics({
      baseUrl: "http://localhost",
      apiKey: "sk-test",
      protocol: "openai-chat",
      claimedModel: "unlisted-custom-model-v9",
      depth: "standard",
      samplesPerCell: 4,
      contextDepths: [1000],
      batchConsistencyRuns: 2,
      registry,
      signal: ac.signal,
      requester: abortingRequester,
    });

    // L3s actually ran and got out_of_bank -> must remain visible in report.layers
    const l3s = report.layers.find(
      (l) => l.layer === "L3s_sequence_fingerprint",
    );
    expect(l3s).toBeDefined();
    expect(l3s?.status).toBe("skipped");
    expect(l3s?.summary).toContain("not enrolled");

    // Aborted downstream layers must honestly state interrupted/aborted, not fake HTTP failures
    const l3 = report.layers.find((l) => l.layer === "L3_single_token_jsd");
    const l4b = report.layers.find(
      (l) => l.layer === "L4b_behavioral_quantization",
    );
    const l4 = report.layers.find((l) => l.layer === "L4_dynamic_anti_fraud");
    const l5 = report.layers.find((l) => l.layer === "L5_dynamic_capability");
    expect(l3?.summary).toContain("interrupted");
    expect(l4b?.summary).toContain("interrupted");
    expect(l4?.summary).toContain("interrupted");
    expect(l5?.summary).toContain("interrupted");
    expect(l4?.summary).not.toContain("no probes returned HTTP 2xx");
  });

  test("rankCandidatesMultiEngine preserves real 90-model sequence bank candidates & calibrated posteriors without L0 logprobs, while preserving L0 priority when active", () => {
    const registry = new FingerprintProfileRegistry();
    const seqCandidates = [
      {
        modelId: "deepseek-v4.1-flash-1214",
        displayName: "deepseek-v4.1-flash-1214",
        family: "deepseek",
        familyName: "DeepSeek",
        score: 2.6,
        similarity: 1,
        probability: 0.893,
      },
      {
        modelId: "deepseek-v4.1-flash",
        displayName: "deepseek-v4.1-flash",
        family: "deepseek",
        familyName: "DeepSeek",
        score: 1.91,
        similarity: 0.452,
        probability: 0.045,
      },
      {
        modelId: "claude-opus-4.6",
        displayName: "claude-opus-4.6",
        family: "claude",
        familyName: "Claude",
        score: 1.5,
        similarity: 0.28,
        probability: 0.021,
      },
    ];

    // 1. Without L0 logprobs (Anthropic/Gemini/relays): real sequence bank must NOT be discarded in favor of legacy 9 profiles
    const rankedNoL0 = rankCandidatesMultiEngine({
      profiles: registry.list(),
      logprobScores: new Map(),
      singleTokenScores: new Map([
        ["gpt-5-mini", 0.33],
        ["claude-opus-4-6", 0.35],
      ]),
      sequenceCandidates: seqCandidates,
      sequenceBankIsReal: true,
      tokenizerScores: new Map([
        ["gpt-5-mini", 0.94],
        ["claude-opus-4-6", 0.92],
      ]),
      behavioralScores: new Map([
        ["gpt-5-mini", 0.74],
        ["claude-opus-4-6", 0.71],
      ]),
      topK: 5,
    });

    expect(rankedNoL0[0]?.modelId).toBe("deepseek-v4.1-flash-1214");
    expect(rankedNoL0[0]?.posteriorProbability).toBe(0.893);
    expect(rankedNoL0[0]?.engineScores?.sequence).toBe(1);
    expect(rankedNoL0[1]?.modelId).toBe("deepseek-v4.1-flash");
    expect(rankedNoL0[2]?.modelId).toBe("claude-opus-4.6");
    // Slug-matched legacy auxiliary scores enrich claude-opus-4.6 without altering real-bank ranking
    expect(rankedNoL0[2]?.engineScores?.tokenizer).toBe(0.92);

    // 2. With exact L0 logprobs matching gpt-5: gpt-5 stays #1 even when sequenceCandidates has a different Top-1
    const rankedWithL0 = rankCandidatesMultiEngine({
      profiles: registry.list(),
      logprobScores: new Map([
        ["gpt-5", 1.0],
        ["gpt-5-mini", 0.4],
      ]),
      singleTokenScores: new Map([["gpt-5", 0.98]]),
      sequenceCandidates: seqCandidates,
      sequenceBankIsReal: true,
      tokenizerScores: new Map([["gpt-5", 0.99]]),
      behavioralScores: new Map([["gpt-5", 0.96]]),
      topK: 5,
    });
    expect(rankedWithL0[0]?.modelId).toBe("gpt-5");
    expect(
      rankedWithL0.some((c) => c.modelId === "deepseek-v4.1-flash-1214"),
    ).toBe(true);
  });

  test("L4b quantization & deep-context swap-check retry cleanly on reasoning-by-default length truncation", async () => {
    const registry = new FingerprintProfileRegistry();
    const seenQuantMaxTokens: number[] = [];
    const quantFlags: string[] = [];

    const reasoningQuantSend = async (
      req: NormalizedRequest,
    ): Promise<NormalizedResponse> => {
      seenQuantMaxTokens.push(req.maxTokens ?? 0);
      // Simulate reasoning-by-default model consuming small max_tokens caps on thinking
      if ((req.maxTokens ?? 0) < 1024) {
        return {
          protocol: req.protocol,
          statusCode: 200,
          ok: true,
          text: "",
          thinkingText: "internal chain of thought consuming entire cap",
          toolCalls: [],
          finishReason: "length",
          usage: {
            inputTokens: 40,
            outputTokens: req.maxTokens ?? 256,
            reasoningTokens: req.maxTokens ?? 256,
            totalTokens: 40 + (req.maxTokens ?? 256),
          },
          rawBodyText: "",
          headers: {},
          totalMs: 10,
          aborted: false,
        };
      }
      const prompt = String(req.messages[0]?.content ?? "");
      const text = prompt.includes("173")
        ? "41174"
        : prompt.includes("1997")
          ? "1997 is prime"
          : "- bullet one\n- bullet two\n```python\ndef f(x: int) -> int:\n    return x\n```";
      return {
        protocol: req.protocol,
        statusCode: 200,
        ok: true,
        text,
        thinkingText: "brief reasoning",
        toolCalls: [],
        finishReason: "stop",
        usage: {
          inputTokens: 40,
          outputTokens: 120,
          reasoningTokens: 80,
          totalTokens: 160,
        },
        rawBodyText: "",
        headers: {},
        totalMs: 12,
        aborted: false,
      };
    };

    const l4b = await runBehavioralQuantizationLayer({
      options: {
        baseUrl: "http://localhost",
        apiKey: "sk-test",
        protocol: "anthropic-messages",
        claimedModel: "claude-opus-5.6",
        depth: "standard",
        samplesPerCell: 3,
        contextDepths: [1000],
        batchConsistencyRuns: 2,
        registry,
      },
      claimedProfile: undefined,
      flags: quantFlags,
      send: reasoningQuantSend,
      snapWires: () => [],
    });

    expect(l4b.evidence.status).toBe("pass");
    expect(l4b.quantizationConsistency).toBe(1);
    expect(seenQuantMaxTokens).toContain(2048);
    expect(Array.isArray(l4b.evidence.details.quantDetails)).toBe(true);
    expect((l4b.evidence.details.quantDetails as unknown[]).length).toBe(2);

    // Deep-context swap-check must also retry at 16384 when 1200 gets truncated by reasoning
    const seenSwapMaxTokens: number[] = [];
    const swapRes = await runDeepContextSequenceSwap({
      protocol: "anthropic-messages",
      claimedModel: "unlisted-reasoning-model",
      deepPrefixMessages: [
        { role: "user", content: "Long prefix context" },
        { role: "assistant", content: "Understood." },
      ],
      send: async (req) => {
        seenSwapMaxTokens.push(req.maxTokens ?? 0);
        if ((req.maxTokens ?? 0) < 16384) {
          return {
            protocol: req.protocol,
            statusCode: 200,
            ok: true,
            text: "",
            thinkingText: "thinking exhausted 1200 tokens",
            toolCalls: [],
            finishReason: "length",
            usage: {
              inputTokens: 100,
              outputTokens: 1200,
              reasoningTokens: 1200,
              totalTokens: 1300,
            },
            rawBodyText: "",
            headers: {},
            totalMs: 10,
            aborted: false,
          };
        }
        const nums = Array.from(
          { length: 128 },
          (_, i) => ((i * 29 + 17) % 355) + 1,
        );
        return {
          protocol: req.protocol,
          statusCode: 200,
          ok: true,
          text: nums.join(", "),
          toolCalls: [],
          finishReason: "stop",
          usage: { inputTokens: 100, outputTokens: 600, totalTokens: 700 },
          rawBodyText: "",
          headers: {},
          totalMs: 15,
          aborted: false,
        };
      },
    });
    expect(seenSwapMaxTokens).toContain(16384);
    expect(swapRes.evaluated).toBe(true);
  });

  test("L4 needle linearity accounts for Anthropic KV cache_read_input_tokens instead of falsely flagging context_linearity_cliff", async () => {
    const registry = new FingerprintProfileRegistry();
    const flags: string[] = [];
    const depths = [2000, 8000, 16000];
    let needleCall = 0;

    const cachedAnthropicSend = async (
      req: NormalizedRequest,
    ): Promise<NormalizedResponse> => {
      const prompt = String(req.messages[0]?.content ?? "");
      const passkeyMatch = /RPKEY-[A-Z0-9]+/i.exec(prompt);
      const answer = passkeyMatch ? passkeyMatch[0] : "OK";
      const targetDepth = depths[Math.min(needleCall, depths.length - 1)]!;
      needleCall += 1;
      // Anthropic excludes cache_read_input_tokens from input_tokens: simulate KV cache hit at 8k & 16k
      const cacheRead = targetDepth > 2000 ? Math.round(targetDepth * 0.78) : 0;
      const uncachedTail = Math.max(
        120,
        Math.round(targetDepth * 0.8) - cacheRead,
      );
      return {
        protocol: "anthropic-messages",
        statusCode: 200,
        ok: true,
        text: answer,
        toolCalls: [],
        finishReason: "stop",
        usage: {
          inputTokens: uncachedTail,
          cacheReadInputTokens: cacheRead,
          cacheCreationInputTokens: 0,
          outputTokens: 16,
          totalTokens: uncachedTail + cacheRead + 16,
        },
        rawBodyText: "",
        headers: {},
        totalMs: 20,
        aborted: false,
      };
    };

    const needles = await runNeedleAudit(
      {
        options: {
          baseUrl: "http://localhost",
          apiKey: "sk-test",
          protocol: "anthropic-messages",
          claimedModel: "claude-opus-5.6",
          depth: "quick",
          samplesPerCell: 2,
          contextDepths: depths,
          batchConsistencyRuns: 2,
          registry,
        },
        claimedProfile: undefined,
        flags,
        send: cachedAnthropicSend,
        snapWires: () => [],
      },
      12345,
    );

    // Quick depth runs 1 depth; verify full multi-depth linearity in standard mode
    expect(needles.needleResults.length).toBe(1);
    needleCall = 0;
    const flagsStd: string[] = [];
    const stdNeedles = await runNeedleAudit(
      {
        options: {
          baseUrl: "http://localhost",
          apiKey: "sk-test",
          protocol: "anthropic-messages",
          claimedModel: "claude-opus-5.6",
          depth: "standard",
          samplesPerCell: 2,
          contextDepths: depths,
          batchConsistencyRuns: 2,
          registry,
        },
        claimedProfile: undefined,
        flags: flagsStd,
        send: cachedAnthropicSend,
        snapWires: () => [],
      },
      12345,
    );

    expect(stdNeedles.needleResults.every((r) => r.passed)).toBe(true);
    expect(stdNeedles.regression?.r2).toBeGreaterThan(0.99);
    expect(stdNeedles.regression?.slope).toBeGreaterThan(0.75);
    expect(flagsStd).not.toContain("context_linearity_cliff");
  });

  test("analyzeSequenceWithAdapter recommends 3rd rerank probe for same-family siblings and real-bank substitutions even when 2-round margin >= 0.5", () => {
    const adapter: SequenceEngineAdapter = {
      bankSource: "synced-open",
      bankVersion: "shared-v2-test",
      models: [
        {
          modelId: "deepseek-v4.1-flash-1017",
          displayName: "deepseek-v4.1-flash-1017",
          family: "deepseek",
          familyName: "DeepSeek",
        },
        {
          modelId: "deepseek-v4.1-flash-1214",
          displayName: "deepseek-v4.1-flash-1214",
          family: "deepseek",
          familyName: "DeepSeek",
        },
        {
          modelId: "claude-opus-5.6",
          displayName: "claude-opus-5.6",
          family: "claude",
          familyName: "Claude",
        },
      ],
      primaryLimit: 5,
      supplementalLimit: 5,
      notModelConfidence: 0.92,
      notModelFollowupReasons: [],
      resolveClaimedIndex: (m) => (m === "claude-opus-5.6" ? 2 : -1),
      hasRerank: () => true,
      score: () => ({
        // Wide 0.86 margin & primary/supplemental agree on 1017, yet top-1 & top-2 are same-family siblings
        primaryScores: [2.97, 2.11, -0.14],
        supplementalScores: [3.18, 1.9, -0.2],
        probabilities: null,
        reranked: false,
      }),
      toPrimarySimilarities: (scores, top) =>
        scores.map((s) => Math.exp((s - top) * 1.15)),
      toSupplementalSimilarities: (scores, top) =>
        scores.map((s) => Math.exp((s - top) * 1.15)),
      formatNotModelEvidence: () => "not model",
      formatSummaryEvidence: () => ["summary"],
      formatOutOfBankEvidence: () => "out of bank",
      decideVerdict: () => ({
        verdict: "confirmed_tampered_or_substituted",
        confidence: 0.9,
        effectiveBankSource: "synced-open",
        coverageStatus: "shared-reference",
        extraEvidence: [],
      }),
    };

    const mkSeq = (seed: number) =>
      generateArchetypeSequence("deepseek-r1", 128, seed).join(", ");

    const twoRound = analyzeSequenceWithAdapter(
      {
        protocol: "adaptive128-v2",
        claimedModel: "claude-opus-5.6",
        outputs: [
          { text: mkSeq(1), expectedCount: 128 },
          { text: mkSeq(2), expectedCount: 128 },
        ],
      },
      adapter,
    );

    expect(twoRound.usedOutputs).toBe(2);
    expect(twoRound.followup.recommended).toBe(true);
    expect(twoRound.followup.reasons).toContain("same-family-siblings");
    expect(twoRound.followup.reasons).toContain("substitution-verification");

    // Once all 3 replies are present, followup is no longer recommended
    const threeRound = analyzeSequenceWithAdapter(
      {
        protocol: "adaptive128-v2",
        claimedModel: "claude-opus-5.6",
        outputs: [
          { text: mkSeq(1), expectedCount: 128 },
          { text: mkSeq(2), expectedCount: 128 },
          { text: mkSeq(3), expectedCount: 128 },
        ],
      },
      adapter,
    );
    expect(threeRound.usedOutputs).toBe(3);
    expect(threeRound.followup.recommended).toBe(false);
  });

  test("calibrateModelProfile emits live per-stage and per-probe progress across all 6 stages", async () => {
    const events: CalibrationProgressEvent[] = [];
    const profile = await calibrateModelProfile({
      baseUrl: "http://localhost",
      apiKey: "sk-test",
      protocol: "anthropic-messages",
      modelId: "claude-opus-5.6-cal",
      family: "claude",
      samplesPerCell: 2,
      cells: ["num_1_100_en"],
      includeLogprobs: true,
      includeBehavioral: true,
      includeQuantization: true,
      onProgress: (ev) => events.push(ev),
      requester: async (req) => ({
        protocol: req.protocol,
        statusCode: 200,
        ok: true,
        responseId: "msg_cal_1",
        echoedModel: req.model,
        text: "42",
        thinkingSignature: req.thinking?.enabled
          ? "sig_valid_official_1234567890"
          : undefined,
        toolCalls: [],
        finishReason: "stop",
        usage: {
          inputTokens: 20 + String(req.messages[0]?.content ?? "").length,
          outputTokens: 8,
          totalTokens: 28,
        },
        rawBodyText: "",
        headers: {},
        totalMs: 12,
        aborted: false,
      }),
    });

    expect(profile.modelId).toBe("claude-opus-5.6-cal");
    expect(profile.supportsCryptoSignature).toBe(true);
    expect(profile.tokenizerDeltaVector?.length).toBe(12);
    const seenStages = new Set(events.map((e) => e.stage));
    expect(seenStages).toEqual(
      new Set([
        "single_token",
        "tokenizer",
        "logprobs",
        "behavioral",
        "quantization",
        "crypto_signature",
      ]),
    );
    const lastEv = events[events.length - 1]!;
    expect(lastEv.completedProbes).toBeGreaterThan(20);
    expect(lastEv.okProbes).toBe(lastEv.completedProbes);
    expect(lastEv.failedProbes).toBe(0);
  });

  test("rankCandidatesMultiEngine preserves user-calibrated official profile when sequence bank reports out_of_bank", () => {
    const registry = new FingerprintProfileRegistry();
    registry.upsert({
      schemaVersion: 2,
      modelId: "my-custom-official-v1",
      family: "custom",
      aliases: [],
      source: "calibrated-official",
      version: "2.0.0",
      supportsCryptoSignature: false,
      singleTokenCells: { num_1_100_en: { "42": 1 } },
      updatedAt: "2026-12-29T00:00:00.000Z",
    });

    const ranked = rankCandidatesMultiEngine({
      profiles: registry.list(),
      logprobScores: new Map(),
      singleTokenScores: new Map([["my-custom-official-v1", 0.99]]),
      tokenizerScores: new Map([["my-custom-official-v1", 0.98]]),
      behavioralScores: new Map([["my-custom-official-v1", 0.95]]),
      sequenceCandidates: [
        {
          modelId: "deepseek-v4.1-flash-1214",
          displayName: "deepseek-v4.1-flash-1214",
          family: "deepseek",
          familyName: "DeepSeek",
          score: 0.4,
          similarity: 0.2,
          probability: 0.55,
        },
      ],
      sequenceDecision: "out_of_bank",
      sequenceBankIsReal: true,
      topK: 5,
    });

    expect(ranked[0]?.modelId).toBe("my-custom-official-v1");
  });

  test("calibrateModelProfile aborts immediately without emitting misleading disabled stages", async () => {
    const ac = new AbortController();
    const events: CalibrationProgressEvent[] = [];
    let calls = 0;

    await expect(
      calibrateModelProfile({
        baseUrl: "http://127.0.0.1:1",
        apiKey: "sk-cal-abort",
        protocol: "openai-chat",
        modelId: "gpt-abort-test",
        family: "openai",
        samplesPerCell: 2,
        cells: ["num_1_100_en"],
        includeLogprobs: true,
        includeBehavioral: true,
        includeQuantization: true,
        signal: ac.signal,
        onProgress: (ev) => events.push(ev),
        requester: async (req) => {
          calls += 1;
          if (calls === 1) ac.abort();
          return {
            protocol: req.protocol,
            statusCode: 200,
            ok: true,
            responseId: "resp_abort",
            echoedModel: req.model,
            text: "42",
            toolCalls: [],
            finishReason: "stop",
            usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
            rawBodyText: "",
            headers: {},
            totalMs: 5,
            aborted: false,
          };
        },
      }),
    ).rejects.toThrow("Calibration cancelled");

    expect(events.some((e) => e.message.includes("disabled"))).toBe(false);
    expect(events.some((e) => e.stage === "behavioral")).toBe(false);
  });
});

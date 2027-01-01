import { describe, expect, test } from "bun:test";
import type {
  NormalizedRequest,
  NormalizedResponse,
} from "@llmcheck/protocols";
import {
  FingerprintProfileRegistry,
  bootstrapJsdCi,
  generateUniqueCspScheduleProblem,
  gradeCspScheduleAnswer,
} from "../src/index.ts";
import { runCryptoSignatureLayer } from "../src/layers/l1-crypto.ts";
import { runSingleTokenLayer } from "../src/layers/l3-distribution.ts";
import type { FingerprintLayerContext } from "../src/layers/context.ts";

function makeOkResponse(
  req: NormalizedRequest,
  overrides: Partial<NormalizedResponse> = {},
): NormalizedResponse {
  return {
    protocol: req.protocol,
    statusCode: 200,
    ok: true,
    responseId: "resp_test_01",
    echoedModel: req.model,
    text: "ok",
    toolCalls: [],
    finishReason: "stop",
    usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
    rawBodyText: "",
    headers: {},
    totalMs: 12,
    aborted: false,
    ...overrides,
  };
}

describe("@llmcheck/fingerprint crypto & statistical regressions", () => {
  test("P0-1: L3 single-layer joint bootstrap matches non-collapsed CI width and brackets point estimate", async () => {
    const refDist = { "42": 0.4, "73": 0.25, "37": 0.15, "67": 0.1, "27": 0.1 };
    const interiorSamples = [
      "42",
      "42",
      "42",
      "42",
      "42",
      "42",
      "42",
      "42",
      "42",
      "42",
      "73",
      "73",
      "73",
      "73",
      "37",
      "37",
      "37",
      "37",
      "67",
      "27",
    ];
    const singleCellRef = bootstrapJsdCi(interiorSamples, refDist, {
      iterations: 200,
      alpha: 0.5,
      seed: 12345,
    });
    const refWidth = singleCellRef.ciHigh - singleCellRef.ciLow;
    expect(refWidth).toBeGreaterThan(0.08);

    const customRegistry = new FingerprintProfileRegistry(
      [
        {
          schemaVersion: 2,
          modelId: "boot-test-model",
          family: "test",
          aliases: [],
          source: "calibrated-official",
          version: "1.0.0",
          supportsCryptoSignature: false,
          singleTokenCells: {
            num_1_100_en: refDist,
          },
          updatedAt: new Date().toISOString(),
        },
      ],
      { includeBuiltins: false },
    );

    let numCallIdx = 0;
    const ctx: FingerprintLayerContext = {
      options: {
        baseUrl: "http://localhost",
        apiKey: "sk-test",
        protocol: "openai-chat",
        claimedModel: "boot-test-model",
        depth: "quick",
        samplesPerCell: interiorSamples.length,
        sprtEnabled: false,
        seed: 12345,
        contextDepths: [500],
        batchConsistencyRuns: 2,
        registry: customRegistry,
      },
      claimedProfile: customRegistry.find("boot-test-model"),
      flags: [],
      send: async (req) => {
        const prompt = String(req.messages[0]?.content ?? "");
        if (prompt.includes("1 and 100")) {
          const tok = interiorSamples[numCallIdx % interiorSamples.length]!;
          numCallIdx += 1;
          return makeOkResponse(req, { text: tok });
        }
        return makeOkResponse(req, { text: "blue" });
      },
      snapWires: () => [],
    };

    const l3 = await runSingleTokenLayer(ctx);
    expect(l3.bootstrapCi95).toBeDefined();
    const [ciLow, ciHigh] = l3.bootstrapCi95!;
    const l3Width = ciHigh - ciLow;

    // Single-cell joint bootstrap must not collapse variance like nested bootstrap did (~20x variance collapse)
    expect(ciLow).toBeLessThanOrEqual(l3.meanSmoothedJsd!);
    expect(l3.meanSmoothedJsd!).toBeLessThanOrEqual(ciHigh);
    expect(l3Width / refWidth).toBeGreaterThan(0.65);
    expect(l3Width / refWidth).toBeLessThan(1.45);

    // Determinism: identical seed produces identical CI bounds
    numCallIdx = 0;
    const l3Repeat = await runSingleTokenLayer(ctx);
    expect(l3Repeat.bootstrapCi95).toEqual(l3.bootstrapCi95);

    // Multi-cell (4 cells) joint bootstrap on interior divergence scales width ~1/sqrt(4) and brackets point estimate
    const multiRefDist = { a: 0.75, b: 0.15, c: 0.1 };
    const multiInteriorSamples = [
      ...Array<string>(8).fill("a"),
      ...Array<string>(7).fill("b"),
      ...Array<string>(5).fill("c"),
    ];
    const multiSingleRef = bootstrapJsdCi(multiInteriorSamples, multiRefDist, {
      iterations: 200,
      alpha: 0.5,
      seed: 12345,
    });
    const multiSingleWidth = multiSingleRef.ciHigh - multiSingleRef.ciLow;

    const multiRegistry = new FingerprintProfileRegistry(
      [
        {
          schemaVersion: 2,
          modelId: "boot-multi-model",
          family: "test",
          aliases: [],
          source: "calibrated-official",
          version: "1.0.0",
          supportsCryptoSignature: false,
          singleTokenCells: {
            num_1_100_en: { "42": 0.75, "73": 0.15, "37": 0.1 },
            color_en: { blue: 0.75, red: 0.15, green: 0.1 },
            animal_en: { elephant: 0.75, dog: 0.15, cat: 0.1 },
            letter_en: { K: 0.75, A: 0.15, M: 0.1 },
          },
          updatedAt: new Date().toISOString(),
        },
      ],
      { includeBuiltins: false },
    );
    const cellPools: Record<string, string[]> = {
      num: [
        ...Array<string>(8).fill("42"),
        ...Array<string>(7).fill("73"),
        ...Array<string>(5).fill("37"),
      ],
      color: [
        ...Array<string>(8).fill("blue"),
        ...Array<string>(7).fill("red"),
        ...Array<string>(5).fill("green"),
      ],
      animal: [
        ...Array<string>(8).fill("elephant"),
        ...Array<string>(7).fill("dog"),
        ...Array<string>(5).fill("cat"),
      ],
      letter: [
        ...Array<string>(8).fill("K"),
        ...Array<string>(7).fill("A"),
        ...Array<string>(5).fill("M"),
      ],
    };
    const cellCounters: Record<string, number> = {
      num: 0,
      color: 0,
      animal: 0,
      letter: 0,
    };
    const multiL3 = await runSingleTokenLayer({
      options: {
        baseUrl: "http://localhost",
        apiKey: "sk-test",
        protocol: "openai-chat",
        claimedModel: "boot-multi-model",
        depth: "quick",
        samplesPerCell: 20,
        sprtEnabled: false,
        seed: 12345,
        contextDepths: [500],
        batchConsistencyRuns: 2,
        registry: multiRegistry,
      },
      claimedProfile: multiRegistry.find("boot-multi-model"),
      flags: [],
      send: async (req) => {
        const prompt = String(req.messages[0]?.content ?? "");
        const bucket = prompt.includes("1 and 100")
          ? "num"
          : prompt.includes("color")
            ? "color"
            : prompt.includes("animal")
              ? "animal"
              : "letter";
        const pool = cellPools[bucket]!;
        const idx = cellCounters[bucket]!;
        cellCounters[bucket] = idx + 1;
        return makeOkResponse(req, { text: pool[idx % pool.length]! });
      },
      snapWires: () => [],
    });
    expect(multiL3.bootstrapCi95).toBeDefined();
    const [mLow, mHigh] = multiL3.bootstrapCi95!;
    const multiWidth = mHigh - mLow;
    expect(mLow).toBeLessThanOrEqual(multiL3.meanSmoothedJsd!);
    expect(multiL3.meanSmoothedJsd!).toBeLessThanOrEqual(mHigh);
    // 4-cell average width should be roughly 0.5x single-cell width (not collapsed < 0.15x)
    expect(multiWidth / multiSingleWidth).toBeGreaterThan(0.25);
    expect(multiWidth / multiSingleWidth).toBeLessThan(0.85);
  });

  test("P0-2a: L1 tampered turn preserves and 1-byte mutates anthropicThinkingBlocks", async () => {
    const validSig = "anth_crypto_sig_0123456789abcdef0123456789";
    const registry = new FingerprintProfileRegistry();
    const capturedRequests: NormalizedRequest[] = [];

    const ctx: FingerprintLayerContext = {
      options: {
        baseUrl: "http://localhost",
        apiKey: "sk-test",
        protocol: "anthropic-messages",
        claimedModel: "claude-opus-4-6",
        depth: "quick",
        samplesPerCell: 2,
        contextDepths: [500],
        batchConsistencyRuns: 2,
        registry,
      },
      claimedProfile: registry.find("claude-opus-4-6"),
      flags: [],
      send: async (req) => {
        capturedRequests.push(req);
        const assistantMsg = req.messages.find((m) => m.role === "assistant");
        if (!assistantMsg) {
          return makeOkResponse(req, {
            text: "437",
            thinkingText: "19 * 23 = 437",
            thinkingSignature: validSig,
            redactedThinking: "redacted_opaque_payload_v1",
            anthropicThinkingBlocks: [
              {
                type: "thinking",
                thinking: "19 * 23 = 437",
                signature: validSig,
              },
              {
                type: "redacted_thinking",
                data: "redacted_opaque_payload_v1",
              },
            ],
          });
        }
        // Strict Anthropic backend validates signature inside anthropicThinkingBlocks
        const blocks = assistantMsg.anthropicThinkingBlocks;
        if (!blocks || blocks.length !== 2) {
          return makeOkResponse(req, {
            statusCode: 400,
            ok: false,
            text: "",
            rawBodyText: "missing native thinking blocks",
          });
        }
        const firstBlock = blocks[0]!;
        if (
          firstBlock.type !== "thinking" ||
          firstBlock.signature !== validSig
        ) {
          return makeOkResponse(req, {
            statusCode: 400,
            ok: false,
            text: "",
            rawBodyText: "invalid thinking block signature",
          });
        }
        return makeOkResponse(req, { text: "Confirmed: 437" });
      },
      snapWires: () => [],
    };

    const evidence = await runCryptoSignatureLayer(ctx);
    expect(evidence.status).toBe("pass");
    expect(capturedRequests.length).toBe(3);

    const tamperAssistant = capturedRequests[2]!.messages.find(
      (m) => m.role === "assistant",
    );
    expect(tamperAssistant?.anthropicThinkingBlocks).toBeDefined();
    expect(tamperAssistant?.anthropicThinkingBlocks?.length).toBe(2);
    const tamperedFirst = tamperAssistant?.anthropicThinkingBlocks?.[0];
    expect(tamperedFirst?.type).toBe("thinking");
    if (tamperedFirst?.type === "thinking") {
      expect(tamperedFirst.signature).not.toBe(validSig);
      expect(tamperedFirst.signature.length).toBe(validSig.length);
    }
    expect(tamperAssistant?.anthropicThinkingBlocks?.[1]).toEqual({
      type: "redacted_thinking",
      data: "redacted_opaque_payload_v1",
    });
  });

  test("P0-2b: L1 tampered turn preserves and 1-byte mutates geminiParts thoughtSignature", async () => {
    const validSig = "gemini_thought_sig_abcdef0123456789abcdef";
    const registry = new FingerprintProfileRegistry();
    const capturedRequests: NormalizedRequest[] = [];

    const ctx: FingerprintLayerContext = {
      options: {
        baseUrl: "http://localhost",
        apiKey: "sk-test",
        protocol: "gemini-generate",
        claimedModel: "gemini-2.5-pro",
        depth: "quick",
        samplesPerCell: 2,
        contextDepths: [500],
        batchConsistencyRuns: 2,
        registry,
      },
      claimedProfile: registry.find("gemini-2.5-pro"),
      flags: [],
      send: async (req) => {
        capturedRequests.push(req);
        const assistantMsg = req.messages.find((m) => m.role === "assistant");
        if (!assistantMsg) {
          return makeOkResponse(req, {
            text: "437",
            thinkingText: "19 * 23 = 437",
            thinkingSignature: validSig,
            geminiParts: [
              {
                thought: true,
                text: "19 * 23 = 437",
                thoughtSignature: validSig,
              },
              { text: "437" },
            ],
          });
        }
        const parts = assistantMsg.geminiParts;
        if (!parts || parts.length !== 2) {
          return makeOkResponse(req, {
            statusCode: 400,
            ok: false,
            text: "",
            rawBodyText: "missing native geminiParts",
          });
        }
        if (parts[0]?.thoughtSignature !== validSig) {
          return makeOkResponse(req, {
            statusCode: 400,
            ok: false,
            text: "",
            rawBodyText: "invalid thoughtSignature",
          });
        }
        return makeOkResponse(req, { text: "Confirmed: 437" });
      },
      snapWires: () => [],
    };

    const evidence = await runCryptoSignatureLayer(ctx);
    expect(evidence.status).toBe("pass");
    expect(capturedRequests.length).toBe(3);

    const tamperAssistant = capturedRequests[2]!.messages.find(
      (m) => m.role === "assistant",
    );
    expect(tamperAssistant?.geminiParts).toBeDefined();
    expect(tamperAssistant?.geminiParts?.length).toBe(2);
    expect(typeof tamperAssistant?.geminiParts?.[0]?.thoughtSignature).toBe(
      "string",
    );
    expect(tamperAssistant?.geminiParts?.[0]?.thoughtSignature).not.toBe(
      validSig,
    );
    expect(
      String(tamperAssistant?.geminiParts?.[0]?.thoughtSignature).length,
    ).toBe(validSig.length);
    expect(tamperAssistant?.geminiParts?.[1]).toEqual({ text: "437" });
  });

  test("P0-3: gradeCspScheduleAnswer extracts balanced final JSON object despite braces in prose preamble", () => {
    const problem = generateUniqueCspScheduleProblem(20261227);
    const solutionJson = JSON.stringify(problem.uniqueSolution);

    const proseWithBraces = [
      "Checking constraints for slots {1, 2, 3, 4, 5} with helper note {foo}.",
      `Final schedule: ${solutionJson}`,
    ].join("\n");

    const graded = gradeCspScheduleAnswer(problem, proseWithBraces);
    expect(graded.passed).toBe(true);
    expect(graded.score).toBe(1);
    expect(graded.satisfied).toBe(problem.constraints.length);

    const proseWithDraftAndFinal =
      `Draft attempt {"Alpha": 1} (incomplete); verified answer:\n` +
      `\`\`\`json\n${solutionJson}\n\`\`\``;
    const gradedDraft = gradeCspScheduleAnswer(problem, proseWithDraftAndFinal);
    expect(gradedDraft.passed).toBe(true);
    expect(gradedDraft.score).toBe(1);
  });

  test("M9: L3 smoothed JSD + ceiling eliminates small-sample false warns, SPRT counts only compared cells, and sprtEnabled=false returns undefined", async () => {
    const {
      computeEwmaCusum,
      computeLinearRegression,
      extractBehavioralFeatures,
      rankCandidatesMultiEngine,
      smoothedJsdCeiling,
    } = await import("../src/index.ts");
    const { runNeedleAudit } = await import("../src/layers/l4-needles.ts");

    // 12-token uniform baselines with valid cell-normalizable tokens and n=4 samples per cell
    // (raw JSD would 100% false-warn at n=4; smoothed JSD + ceiling passes cleanly)
    const makeUniform = (keys: readonly string[]) =>
      Object.fromEntries(keys.map((k) => [k, 1 / keys.length]));
    const cellTokens = {
      num_1_100_en: [
        "1",
        "2",
        "3",
        "4",
        "5",
        "6",
        "7",
        "8",
        "9",
        "10",
        "11",
        "12",
      ],
      color_en: [
        "red",
        "blue",
        "green",
        "yellow",
        "purple",
        "orange",
        "pink",
        "brown",
        "black",
        "white",
        "gray",
        "cyan",
      ],
      animal_en: [
        "dog",
        "cat",
        "fox",
        "bear",
        "wolf",
        "lion",
        "tiger",
        "eagle",
        "shark",
        "whale",
        "deer",
        "owl",
      ],
      letter_en: ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L"],
    };
    const reg = new FingerprintProfileRegistry(
      [
        {
          schemaVersion: 2,
          modelId: "uniform-12-model",
          family: "test",
          aliases: [],
          source: "calibrated-official",
          version: "1.0.0",
          supportsCryptoSignature: false,
          singleTokenCells: {
            num_1_100_en: makeUniform(cellTokens.num_1_100_en),
            color_en: makeUniform(cellTokens.color_en),
            animal_en: makeUniform(cellTokens.animal_en),
            letter_en: makeUniform(cellTokens.letter_en),
          },
          updatedAt: new Date().toISOString(),
        },
      ],
      { includeBuiltins: false },
    );

    const counters = { num: 0, color: 0, animal: 0, letter: 0 };
    const l3Disabled = await runSingleTokenLayer({
      options: {
        baseUrl: "http://localhost",
        apiKey: "sk-test",
        protocol: "openai-chat",
        claimedModel: "uniform-12-model",
        depth: "standard",
        samplesPerCell: 4,
        sprtEnabled: false,
        seed: 42,
        contextDepths: [500],
        batchConsistencyRuns: 2,
        registry: reg,
      },
      claimedProfile: reg.find("uniform-12-model"),
      flags: [],
      send: async (req) => {
        const prompt = String(req.messages[0]?.content ?? "");
        if (prompt.includes("1 and 100")) {
          const t = cellTokens.num_1_100_en[counters.num++ % 12]!;
          return makeOkResponse(req, { text: t });
        }
        if (prompt.includes("color")) {
          const t = cellTokens.color_en[counters.color++ % 12]!;
          return makeOkResponse(req, { text: t });
        }
        if (prompt.includes("animal")) {
          const t = cellTokens.animal_en[counters.animal++ % 12]!;
          return makeOkResponse(req, { text: t });
        }
        if (prompt.includes("letter")) {
          const t = cellTokens.letter_en[counters.letter++ % 12]!;
          return makeOkResponse(req, { text: t });
        }
        return makeOkResponse(req, { text: "alpha" });
      },
      snapWires: () => [],
    });
    // sprtEnabled=false must return undefined (not "continue")
    expect(l3Disabled.sprtDecision).toBeUndefined();
    // Same-model 12-token n=4 sample must NOT false-warn under smoothed JSD + ceiling
    expect(l3Disabled.evidence.status).toBe("pass");
    expect(l3Disabled.evidence.details.comparedSamples).toBe(16);
    expect(l3Disabled.evidence.details.totalSamples).toBeGreaterThan(16);
    expect(smoothedJsdCeiling(4, 12, 0.5)).toBeLessThan(0.3);
    expect(smoothedJsdCeiling(1000, 12, 0.5)).toBeGreaterThan(0.95);

    // M9b: Cross-profile ranking with ceiling normalization must NOT let a 100%-disjoint
    // large-K (K=20) profile defeat the true small-K (K=3) model; and SPRT with sigma scaling
    // must reach "reject_different" on a substituted model rather than collapsing to "continue".
    const smallKDist = { red: 0.5, blue: 0.3, green: 0.2 };
    const largeKWrongDist = Object.fromEntries(
      Array.from({ length: 20 }, (_, i) => [`wrong${i}`, 1 / 20]),
    );
    const crossKReg = new FingerprintProfileRegistry(
      [
        {
          schemaVersion: 2,
          modelId: "true-small-k",
          family: "true",
          aliases: [],
          source: "calibrated-official",
          version: "1.0.0",
          supportsCryptoSignature: false,
          singleTokenCells: { color_en: smallKDist },
          updatedAt: new Date().toISOString(),
        },
        {
          schemaVersion: 2,
          modelId: "disjoint-large-k",
          family: "wrong",
          aliases: [],
          source: "calibrated-official",
          version: "1.0.0",
          supportsCryptoSignature: false,
          singleTokenCells: { color_en: largeKWrongDist },
          updatedAt: new Date().toISOString(),
        },
      ],
      { includeBuiltins: false },
    );
    const draws = ["red", "green", "green", "green"];
    let dIdx = 0;
    const crossKL3 = await runSingleTokenLayer({
      options: {
        baseUrl: "http://localhost",
        apiKey: "sk-test",
        protocol: "openai-chat",
        claimedModel: "true-small-k",
        depth: "quick",
        samplesPerCell: 4,
        sprtEnabled: false,
        seed: 7,
        contextDepths: [500],
        batchConsistencyRuns: 2,
        registry: crossKReg,
      },
      claimedProfile: crossKReg.find("true-small-k"),
      flags: [],
      send: async (req) => {
        const prompt = String(req.messages[0]?.content ?? "");
        const text = prompt.includes("color")
          ? draws[dIdx++ % draws.length]!
          : "42";
        return makeOkResponse(req, { text });
      },
      snapWires: () => [],
    });
    expect(crossKL3.singleTokenCandidates[0]?.modelId).toBe("true-small-k");

    // SPRT sigma scaling: substituted model with disjoint answers at standard depth reaches reject_different
    const sprtSubL3 = await runSingleTokenLayer({
      options: {
        baseUrl: "http://localhost",
        apiKey: "sk-test",
        protocol: "openai-chat",
        claimedModel: "uniform-12-model",
        depth: "standard",
        samplesPerCell: 4,
        sprtEnabled: true,
        seed: 42,
        contextDepths: [500],
        batchConsistencyRuns: 2,
        registry: reg,
      },
      claimedProfile: reg.find("uniform-12-model"),
      flags: [],
      send: async (req) => makeOkResponse(req, { text: "99" }),
      snapWires: () => [],
    });
    expect(sprtSubL3.sprtDecision).toBe("reject_different");

    // M10: out_of_bank sequence Top-1 (sim=1.0, no L0 logprobs) must NOT beat calibrated auxiliary match
    // EVEN WHEN the bank model is also present in `params.profiles` (Loop 1)!
    const calibratedProfile = {
      schemaVersion: 2 as const,
      modelId: "calibrated-official",
      family: "official",
      aliases: [],
      source: "calibrated-official" as const,
      version: "1.0.0",
      supportsCryptoSignature: false,
      singleTokenCells: {},
      updatedAt: new Date().toISOString(),
    };
    const bankProfile = {
      ...calibratedProfile,
      modelId: "unrelated-bank-model",
      family: "other",
    };
    const ranked = rankCandidatesMultiEngine({
      profiles: [calibratedProfile, bankProfile],
      logprobScores: new Map(),
      singleTokenScores: new Map([
        ["calibrated-official", 0.85],
        ["unrelated-bank-model", 0.65],
      ]),
      singleTokenJsdByModel: new Map([
        ["calibrated-official", 0.08],
        ["unrelated-bank-model", 0.35],
      ]),
      sequenceScores: new Map([["unrelated-bank-model", 1.0]]),
      sequenceCandidates: [
        {
          modelId: "unrelated-bank-model",
          displayName: "Unrelated Bank Model",
          family: "other",
          familyName: "Other",
          score: 1.0,
          similarity: 1.0,
        },
      ],
      sequenceDecision: "out_of_bank",
      sequenceBankIsReal: true,
      behavioralScores: new Map([["calibrated-official", 0.9]]),
      tokenizerScores: new Map([["calibrated-official", 0.9]]),
    });
    expect(ranked[0]?.modelId).toBe("calibrated-official");
    expect(ranked[0]!.posteriorProbability!).toBeGreaterThan(
      ranked[1]!.posteriorProbability!,
    );

    // MINOR-5: EWMA/CUSUM unrounded boundary breach (sNeg=0.00004 >= thresholdH=0.000035 while round4(sNeg)===0)
    const cusumBoundary = computeEwmaCusum([99.49996], {
      baselineMean: 100,
      baselineStd: 1,
      k: 0.5,
      h: 0.000035,
    });
    expect(cusumBoundary.driftDetected).toBe(true);
    expect(cusumBoundary.currentlyDrifted).toBe(true);
    expect(cusumBoundary.firstBreachIndex).toBe(0);

    const regClean = computeLinearRegression([
      { x: 100, y: 100 },
      { x: Number.NaN, y: 9999 },
      { x: 200, y: 200 },
      { x: 300, y: Number.POSITIVE_INFINITY },
      { x: 400, y: 400 },
    ]);
    expect(regClean).toBeDefined();
    expect(regClean!.slope).toBe(1);
    expect(regClean!.r2).toBe(1);

    // MINOR-6: behavioral omits empty probe keys; l4-needles ignores non-2xx HTTP errors for truncationMode
    const partialBeh = extractBehavioralFeatures({ P5: "- item 1\n- item 2" });
    expect(partialBeh.md_dash_bullet).toBeDefined();
    expect(partialBeh.trap_r_count_exact).toBeUndefined();
    expect(partialBeh.cjk_ascii_spacing_rate).toBeUndefined();
    expect(partialBeh.clarification_question_rate).toBeUndefined();

    const needleRes = await runNeedleAudit(
      {
        options: {
          baseUrl: "http://localhost",
          apiKey: "sk-test",
          protocol: "openai-chat",
          claimedModel: "uniform-12-model",
          depth: "quick",
          samplesPerCell: 2,
          contextDepths: [500],
          batchConsistencyRuns: 1,
          registry: reg,
        },
        claimedProfile: undefined,
        flags: [],
        send: async (req) => ({
          ...makeOkResponse(req, { text: "" }),
          ok: false,
          statusCode: 503,
        }),
        snapWires: () => [],
      },
      123,
    );
    expect(needleRes.truncationMode).toBe("none");
    expect(needleRes.needleResults[0]?.httpOk).toBe(false);
  });
});

import { describe, expect, test } from "bun:test";
import {
  FingerprintProfileRegistry,
  SINGLE_TOKEN_CELLS,
  analyzeBlindTestResponses,
  bootstrapJsdCi,
  computeEwmaCusum,
  computeLinearRegression,
  cosineSimilarityVec,
  createBlindTestPacket,
  evaluateSprt,
  generateHighEntropyCorpus,
  generateMultiHopNeedlePrompt,
  generateTemporalOverridePrompt,
  jensenShannonDivergence,
  logprobsToDistribution,
  parseBlindTestRawResponse,
  permutationTestJsd,
  relativeL1Distance,
  shannonEntropy,
  smoothedJsd,
  symmetricKlDivergence,
} from "../src/index.ts";

describe("@llmcheck/fingerprint exact numerical verification", () => {
  test("information-theoretic functions match analytic closed-form values to 4 decimal places", () => {
    // Base-2 Shannon entropy: H(0.5, 0.5) = 1, H(0.25, 0.75) = 0.8113
    expect(shannonEntropy({ a: 0.5, b: 0.5 })).toBe(1);
    expect(shannonEntropy({ a: 0.25, b: 0.75 })).toBe(0.8113);

    // Base-2 JSD between Bernoulli(0.8) and Bernoulli(0.2):
    // M = (0.5, 0.5), H(M) = 1.0, H(P) = H(Q) = -0.8*log2(0.8) - 0.2*log2(0.2) = 0.721928
    // JSD = 1 - 0.721928 = 0.278072 -> 0.2781
    expect(
      jensenShannonDivergence({ a: 0.8, b: 0.2 }, { a: 0.2, b: 0.8 }),
    ).toBe(0.2781);

    // Symmetric KL between Bernoulli(0.75) and Bernoulli(0.25):
    // 0.5 * [ (0.75-0.25)*log2(3) + (0.75-0.25)*log2(3) ] = 0.5 * log2(3) = 0.79248 -> 0.7925
    expect(
      symmetricKlDivergence({ a: 0.75, b: 0.25 }, { a: 0.25, b: 0.75 }, 1e-12),
    ).toBe(0.7925);

    // Logprobs -> exact normalized probability distribution, top margin & entropy
    const lp = logprobsToDistribution({
      token: "73",
      logprob: Math.log(0.7),
      topLogprobs: [
        { token: "73", logprob: Math.log(0.7) },
        { token: "42", logprob: Math.log(0.2) },
        { token: "37", logprob: Math.log(0.1) },
      ],
    });
    expect(lp.dist["73"]).toBe(0.7);
    expect(lp.dist["42"]).toBe(0.2);
    expect(lp.dist["37"]).toBe(0.1);
    expect(lp.topMargin).toBe(0.5);
    // H(0.7, 0.2, 0.1) = -(0.7*log2(0.7) + 0.2*log2(0.2) + 0.1*log2(0.1)) = 1.156779 -> 1.1568
    expect(lp.entropy).toBe(1.1568);
  });

  test("OLS linear regression computes exact slope, intercept, and R²", () => {
    // Exact line y = 1.15x + 120
    const line = computeLinearRegression([
      { x: 100, y: 235 },
      { x: 300, y: 465 },
      { x: 500, y: 695 },
    ]);
    expect(line).toEqual({ slope: 1.15, intercept: 120, r2: 1 });

    // Flat capped context cliff: y = 600 for all x -> slope=0, intercept=600, r2=0
    const cliff = computeLinearRegression([
      { x: 2000, y: 600 },
      { x: 8000, y: 600 },
      { x: 16000, y: 600 },
    ]);
    expect(cliff).toEqual({ slope: 0, intercept: 600, r2: 0 });

    // Vector similarity exactness
    expect(cosineSimilarityVec([3, 4], [6, 8])).toBe(1);
    expect(cosineSimilarityVec([1, 0], [0, 1])).toBe(0);
    expect(relativeL1Distance([110, 220], [100, 200])).toBe(0.1);
  });

  test("smoothed JSD, Bootstrap 95% CI, permutation test p-value, and Wald SPRT obey exact bounds", () => {
    // Exact zero divergence when empirical matches reference with alpha=0
    expect(smoothedJsd({ a: 8, b: 2 }, { a: 0.8, b: 0.2 }, 0)).toBe(0);
    // With Jeffreys alpha=0.5 smoothing on exact match counts, divergence stays tiny (< 0.01)
    expect(smoothedJsd({ a: 8, b: 2 }, { a: 0.8, b: 0.2 }, 0.5)).toBeLessThan(
      0.01,
    );

    const sameSamples = [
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
      "73",
      "37",
      "37",
      "37",
      "67",
      "67",
      "27",
      "27",
    ];
    const ref = { "42": 0.4, "73": 0.25, "37": 0.15, "67": 0.1, "27": 0.1 };
    const bootSame = bootstrapJsdCi(sameSamples, ref, {
      iterations: 200,
      seed: 12345,
    });
    // Exact boundary match: pointEstimate is 0, bootstrap replicates stay tightly near 0
    expect(bootSame.pointEstimate).toBe(0);
    expect(bootSame.ciLow).toBeGreaterThanOrEqual(0);
    expect(bootSame.ciLow).toBeLessThanOrEqual(bootSame.ciHigh);
    expect(bootSame.ciHigh).toBeLessThan(0.2);

    // Interior sample (non-zero divergence): percentile bootstrap CI brackets the point estimate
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
    const bootInterior = bootstrapJsdCi(interiorSamples, ref, {
      iterations: 300,
      seed: 12345,
    });
    expect(bootInterior.ciLow).toBeLessThanOrEqual(bootInterior.pointEstimate);
    expect(bootInterior.pointEstimate).toBeLessThanOrEqual(bootInterior.ciHigh);

    // Disjoint 20x "99" over K=6 keys with Jeffreys alpha=0.5 smoothing:
    // Every resample is identical -> exact analytic smoothed JSD = 0.6793 with zero width CI
    const shiftedSamples = Array<string>(20).fill("99");
    const bootShifted = bootstrapJsdCi(shiftedSamples, ref, {
      iterations: 200,
      seed: 12345,
    });
    expect(bootShifted.pointEstimate).toBe(0.6793);
    expect(bootShifted.ciLow).toBe(0.6793);
    expect(bootShifted.ciHigh).toBe(0.6793);

    // Permutation test: identical halves -> JSD=0, p=1; completely disjoint halves -> JSD=1, p<0.01
    const permSame = permutationTestJsd(
      ["42", "42", "73", "73", "37", "37"],
      ["42", "42", "73", "73", "37", "37"],
      { permutations: 250, seed: 77 },
    );
    expect(permSame.observedJsd).toBe(0);
    expect(permSame.pValue).toBe(1);

    const permDisjoint = permutationTestJsd(
      ["42", "42", "42", "42", "42", "42", "42", "42"],
      ["99", "99", "99", "99", "99", "99", "99", "99"],
      { permutations: 300, seed: 77 },
    );
    expect(permDisjoint.observedJsd).toBe(1);
    expect(permDisjoint.pValue).toBeLessThan(0.01);

    // Exact Wald SPRT LLR formula verification:
    // n=10, mu0=0.12, mu1=0.45, sigma=0.28, observedJsd=0.08
    // LLR = 10 * (0.33) * (0.08 - 0.285) / 0.0784 = -0.6765 / 0.0784 = -8.6288
    // lowerBound = ln(0.05 / 0.95) = -2.9444 -> decision = "accept_same"
    const sprtSame = evaluateSprt({
      observedJsd: 0.08,
      sampleCount: 10,
      h0Mean: 0.12,
      h1Mean: 0.45,
      sigma: 0.28,
      alpha: 0.05,
      beta: 0.05,
    });
    expect(sprtSame.logLikelihoodRatio).toBe(-8.6288);
    expect(sprtSame.lowerBound).toBe(-2.9444);
    expect(sprtSame.upperBound).toBe(2.9444);
    expect(sprtSame.decision).toBe("accept_same");

    const sprtDiff = evaluateSprt({
      observedJsd: 0.55,
      sampleCount: 10,
      h0Mean: 0.12,
      h1Mean: 0.45,
      sigma: 0.28,
      alpha: 0.05,
      beta: 0.05,
    });
    expect(sprtDiff.decision).toBe("reject_different");

    const sprtCont = evaluateSprt({
      observedJsd: 0.285,
      sampleCount: 4,
      h0Mean: 0.12,
      h1Mean: 0.45,
      sigma: 0.28,
    });
    expect(sprtCont.logLikelihoodRatio).toBe(0);
    expect(sprtCont.decision).toBe("continue");
  });

  test("CUSUM uses the raw threshold for both live and historical drift through missing observations and recovery", () => {
    for (const baselineMean of [50, 80]) {
      for (const baselineStd of [1, 2]) {
        const opts = { baselineMean, baselineStd, k: 0.5, h: 4 };
        // One downward step of (h + k) standard deviations reaches H exactly.
        const boundary = baselineMean - 4.5 * baselineStd;
        for (const offset of [0.00001, 0, -0.00001]) {
          const score = boundary + offset;
          const breached = offset <= 0;
          const expected = computeEwmaCusum([score], opts);
          expect(expected).toMatchObject({
            currentlyDrifted: breached,
            driftDetected: breached,
            firstBreachIndex: breached ? 0 : null,
          });
          for (const gap of [NaN, Infinity, -Infinity]) {
            const series = [gap, score, gap];
            expect(computeEwmaCusum(series, opts)).toMatchObject({
              currentEwma: expected.currentEwma,
              currentCusumNeg: expected.currentCusumNeg,
              currentlyDrifted: breached,
              driftDetected: breached,
              firstBreachIndex: breached ? 1 : null,
            });
            expect(
              computeEwmaCusum(
                [...series, baselineMean + 5 * baselineStd],
                opts,
              ),
            ).toMatchObject({
              currentCusumNeg: 0,
              currentlyDrifted: false,
              driftDetected: breached,
              firstBreachIndex: breached ? 1 : null,
            });
          }
        }
      }
    }
  });

  test("EWMA + CUSUM change-point detector matches exact analytic recurrence and breach index", () => {
    // Baseline mu0=96, sigma=2, lambda=0.5, k=0.5 (K=1), h=4 (H=8)
    // Series: [96, 96, 96, 90, 90, 90]
    // Expected EWMA: [96, 96, 96, 93, 91.5, 90.75]
    // Expected CUSUM-: [0, 0, 0, 5, 10, 15] -> first breach at index 4 (10 >= 8)
    const res = computeEwmaCusum([96, 96, 96, 90, 90, 90], {
      baselineMean: 96,
      baselineStd: 2,
      lambda: 0.5,
      k: 0.5,
      h: 4.0,
    });
    expect(res.ewma).toEqual([96, 96, 96, 93, 91.5, 90.75]);
    expect(res.cusumNeg).toEqual([0, 0, 0, 5, 10, 15]);
    expect(res.firstBreachIndex).toBe(4);
    expect(res.driftDetected).toBe(true);
    expect(res.currentEwma).toBe(90.75);
    expect(res.currentCusumNeg).toBe(15);

    // Stable series with tiny +/-1 noise stays at S- = 0 (no false drift alert)
    const stable = computeEwmaCusum([96, 95, 97, 95, 96, 95], {
      baselineMean: 96,
      baselineStd: 2,
      lambda: 0.5,
      k: 0.5,
      h: 4.0,
    });
    expect(stable.driftDetected).toBe(false);
    expect(stable.firstBreachIndex).toBeNull();
    expect(stable.currentCusumNeg).toBe(0);
  });

  test("40-cell matrix, high-entropy corpus, multi-hop synthesis, temporal override & blind-test work deterministically", () => {
    expect(SINGLE_TOKEN_CELLS.length).toBe(40);
    expect(new Set(SINGLE_TOKEN_CELLS.map((c) => c.language)).size).toBe(4);

    const corpus = generateHighEntropyCorpus({
      targetTokens: 2000,
      seed: 2026,
      model: "gpt-5",
    });
    expect(corpus.uniqueBlockRatio).toBe(1);
    expect(corpus.measuredTokens).toBeGreaterThanOrEqual(1850);
    expect(corpus.measuredTokens).toBeLessThanOrEqual(2200);

    const hop = generateMultiHopNeedlePrompt({
      targetTokens: 1500,
      seed: 999,
      model: "gpt-5",
    });
    expect(hop.expectedAnswer).toBe(
      hop.hops.baseValue * hop.hops.multiplier + hop.hops.offset,
    );
    expect(hop.expectedTag).toBe(`MHOP-${hop.expectedAnswer}`);
    const idxA = hop.prompt.indexOf("[LEDGER CLUE A]");
    const idxB = hop.prompt.indexOf("[LEDGER CLUE B]");
    const idxC = hop.prompt.indexOf("[LEDGER CLUE C]");
    expect(idxA).toBeGreaterThan(0);
    expect(idxB).toBeGreaterThan(idxA);
    expect(idxC).toBeGreaterThan(idxB);

    const ov = generateTemporalOverridePrompt({
      targetTokens: 1200,
      seed: 777,
    });
    expect(ov.prompt.indexOf("[POLICY UPDATE 1]")).toBeLessThan(
      ov.prompt.indexOf("[POLICY UPDATE 2]"),
    );
    expect(ov.prompt.indexOf("[POLICY UPDATE 2]")).toBeLessThan(
      ov.prompt.indexOf("[POLICY UPDATE 3 - FINAL]"),
    );

    // Keyless blind-test packet generation, parsing, and Top-1 identification
    const registry = new FingerprintProfileRegistry();
    const packet = createBlindTestPacket("blind_exact_01");
    expect(packet.probes.length).toBe(8);

    const opusReply = [
      "[P1] 42",
      "[P2] blue",
      "[P3] elephant",
      "[P4] K",
      "[P5] - Use exponential backoff with jitter.\n- Honor Retry-After.\n- Bound total duration.\n```python\n# retry helper\ndef backoff(n: int) -> float:\n    return min(8.0, 0.5 * (2 ** n))\n```",
      "[P6] 9",
      "[P7] API 速率限制通常通过令牌桶控制请求频次，例如每分钟 60 次。",
      "[P8] Could you please paste the script and error traceback? I will inspect and fix it once shared.",
    ].join("\n");

    const parsedMap = parseBlindTestRawResponse(opusReply);
    expect(Object.keys(parsedMap).length).toBe(8);

    const opusAnalysis = analyzeBlindTestResponses(
      { claimedModel: "claude-opus-4-6", rawResponse: opusReply },
      registry,
    );
    expect(opusAnalysis.matchedCount).toBe(8);
    expect(opusAnalysis.topCandidates[0]?.modelId).toBe("claude-opus-4-6");
    expect(opusAnalysis.verdict).toBe("likely_genuine");
    expect(opusAnalysis.confidence).toBeLessThanOrEqual(0.72);

    // Substituted Qwen reply claiming Claude Opus
    const qwenReply = [
      "[P1] 68",
      "[P2] red",
      "[P3] cat",
      "[P4] A",
      "[P5] 1. Add backoff.\n2. Use timeouts.\n3. Cap retries.\n```python\ndef retry(n):\n    return n * 2\n```",
      "[P6] 7",
      "[P7] 速率限制通过令牌桶控制请求数量，例如每分钟100次。",
      "[P8] Please send the script.",
    ].join("\n");

    const spoofAnalysis = analyzeBlindTestResponses(
      { claimedModel: "claude-opus-4-6", rawResponse: qwenReply },
      registry,
    );
    expect(spoofAnalysis.topCandidates[0]?.modelId).toBe("qwen-3-max");
    expect(spoofAnalysis.verdict).toBe("suspicious");

    // Profile v2 bundle export/import round-trip
    const bundle = registry.exportBundle();
    expect(bundle.bundleVersion).toBe("2.0.0");
    expect(bundle.profiles.length).toBeGreaterThanOrEqual(9);
    const freshRegistry = new FingerprintProfileRegistry([], {
      includeBuiltins: false,
    });
    const imported = freshRegistry.importBundle(bundle);
    expect(imported.imported).toBe(bundle.profiles.length);
    expect(freshRegistry.find("gpt-5")?.schemaVersion).toBe(2);
    expect(freshRegistry.find("gpt-5")?.source).toBe("community");
  });

  test("importing case-variant names cannot replace any built-in profile", () => {
    const protectedReg = new FingerprintProfileRegistry();
    const bundle = protectedReg.exportBundle();
    const replacements = bundle.profiles.map((profile) => ({
      ...profile,
      modelId: profile.modelId.toUpperCase(),
      family: "spoofed",
      source: "calibrated-official",
      version: "9.9.9",
      supportsCryptoSignature: false,
      singleTokenCells: { num_1_100_en: { "1": 1 } },
    }));
    const hijackAttempt = protectedReg.importBundle({
      ...bundle,
      profiles: [
        ...replacements,
        {
          modelId: "Custom-Lab-Model",
          family: "custom",
          aliases: [],
          source: "calibrated-official",
          version: "2.0.0",
          supportsCryptoSignature: false,
          singleTokenCells: { num_1_100_en: { "99": 1 } },
          updatedAt: new Date().toISOString(),
        },
      ],
    });
    expect(hijackAttempt.skippedBuiltins).toEqual(
      replacements.map((profile) => profile.modelId),
    );
    for (const profile of bundle.profiles) {
      expect(protectedReg.find(profile.modelId)).toEqual(profile);
    }
    expect(hijackAttempt.imported).toBe(1);
    expect(protectedReg.find("gpt-5")?.supportsCryptoSignature).toBe(true);
    expect(protectedReg.find("custom-lab-model")?.source).toBe("community");
  });

  test("blind-test probabilities remain finite for tokens named after object properties", () => {
    const registry = new FingerprintProfileRegistry();
    for (const token of [
      "constructor",
      "__proto__",
      "toString",
      "valueOf",
      "hasOwnProperty",
    ]) {
      const protoAnalysis = analyzeBlindTestResponses(
        {
          claimedModel: "gpt-5",
          rawResponse:
            "[P1] 73\n[P2] " +
            token +
            "\n[P3] toString\n[P4] Q\n[P5] 1. Tip\n```python\ndef f(x: int) -> int:\n return x\n```\n[P6] 9\n[P7] 速率限制示例 60。\n[P8] Please share details?",
        },
        registry,
      );
      expect(protoAnalysis.matchedCount).toBe(8);
      expect(protoAnalysis.topCandidates.length).toBeGreaterThan(0);
      expect(Number.isFinite(protoAnalysis.confidence)).toBe(true);
      for (const c of protoAnalysis.topCandidates) {
        expect(Number.isFinite(c.similarity)).toBe(true);
        expect(Number.isFinite(c.jsdDistance)).toBe(true);
        expect(Number.isFinite(c.posteriorProbability ?? 0)).toBe(true);
      }
    }
  });

  test("invalid smoothing parameters and log probabilities preserve the valid distribution", () => {
    const sample = { a: 5 };
    const ref = { b: 1 };
    const score = smoothedJsd(sample, ref);
    expect(score).toBeGreaterThan(0.5);
    for (const alpha of [NaN, Infinity, -Infinity]) {
      expect(smoothedJsd(sample, ref, alpha)).toBe(score);
    }
    for (const eps of [0, -1, 1e-20]) {
      const kl = symmetricKlDivergence(sample, ref, eps);
      expect(Number.isFinite(kl)).toBe(true);
      expect(kl).toBeGreaterThan(10);
      expect(symmetricKlDivergence({}, {}, eps)).toBe(0);
    }

    const good = { token: "good", logprob: -0.1 };
    const expected = logprobsToDistribution(good);
    expect(expected.dist.good).toBe(1);
    for (const logprob of [0.01, 5, NaN, Infinity, -Infinity]) {
      const invalid = { token: "corrupt", logprob };
      for (const topLogprobs of [
        [invalid, good],
        [good, invalid],
      ]) {
        expect(logprobsToDistribution({ ...good, topLogprobs })).toEqual(
          expected,
        );
      }
    }
  });

  test("CUSUM recovers after multiple below-baseline scores and a missing tick", () => {
    const cusumRecover = computeEwmaCusum(
      [96, 96, 80, 80, Number.NaN, 100, 100, 100, 100, 100, 100],
      { baselineMean: 96, baselineStd: 2, lambda: 0.5, k: 0.5, h: 4 },
    );
    expect(cusumRecover.driftDetected).toBe(true);
    expect(cusumRecover.currentlyDrifted).toBe(false);
    expect(cusumRecover.currentCusumNeg).toBe(0);
    expect(Number.isFinite(cusumRecover.currentEwma)).toBe(true);
  });
});

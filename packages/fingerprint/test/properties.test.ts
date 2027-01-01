import { describe, expect, test } from "bun:test";
import type {
  CellDistribution,
  FingerprintLayerEvidence,
  ModelFingerprintProfile,
} from "@llmcheck/spec";
import type {
  NormalizedRequest,
  NormalizedResponse,
} from "@llmcheck/protocols";
import { ALPHA_LOWER, forAll } from "@llmcheck/spec/testing";
import {
  BUILTIN_FINGERPRINT_PROFILES,
  FingerprintProfileRegistry,
  averageCellJsd,
  bootstrapJsdCi,
  calibrateModelProfile,
  countsToDistribution,
  formatTokenizerProbePrompt,
  fuseFingerprintVerdict,
  generateUniqueCspScheduleProblem,
  gradeCspScheduleAnswer,
  jensenShannonDivergence,
  jsdToSimilarity,
  logprobsToDistribution,
  matchesClaimedModelName,
  permutationTestJsd,
  runFingerprintForensics,
} from "../src/index.ts";

describe("@llmcheck/fingerprint property & invariant tests", () => {
  test("P0-1: relabeling tokens preserves mass, bootstrap uncertainty and permutation results", () => {
    const measure = (token: string) => {
      const first = [token, token, token, "b"];
      const second = [token, "b", "b", "b"];
      const ref = { [token]: 1, b: 3 };
      const lp = logprobsToDistribution({
        token,
        logprob: Math.log(0.5),
        topLogprobs: [token, "b"].map((t) => ({
          token: t,
          logprob: Math.log(0.5),
        })),
      });
      return {
        mass: countsToDistribution(ref)[token],
        entropy: lp.entropy,
        bootstrap: bootstrapJsdCi([...first, ...second], ref, { seed: 12345 }),
        permutation: permutationTestJsd(first, second, { seed: 12345 }),
      };
    };
    const expected = measure("a");
    expect(expected.mass).toBe(0.25);
    expect(expected.entropy).toBe(1);
    expect(expected.bootstrap.ciHigh).toBeGreaterThan(expected.bootstrap.ciLow);
    expect(expected.permutation.observedJsd).toBe(0.1887);
    for (const token of ["42", "蓝", "constructor", "__proto__"]) {
      expect(measure(token), token).toEqual(expected);
    }
  });

  test("P0-3: the final schedule supersedes a conflicting draft even after unfinished prose", () => {
    const fence = (json: string) => ["```json", json, "```"].join("\n");
    for (const seed of [0, 1, 20261227]) {
      const problem = generateUniqueCspScheduleProblem(seed);
      const solution = JSON.stringify(problem.uniqueSolution);
      const partial = '{"Alpha":1}';
      for (const passed of [true, false]) {
        const draft = passed ? partial : solution;
        const final = passed ? solution : partial;
        for (const parts of [
          [draft, 'ignore "{"', final],
          [draft, 'unclosed "', fence(final)],
          [draft, "ignore {", fence(final)],
          ["ignore {", fence(draft), final],
        ]) {
          const raw = parts.join("\n");
          expect(gradeCspScheduleAnswer(problem, raw), raw).toMatchObject({
            passed,
            score: passed ? 1 : 0,
            satisfied: passed ? problem.constraints.length : 0,
          });
        }
      }
    }
  });

  test("CSP slots must be JSON integers even when other values coerce to the correct slot", () => {
    const problem = generateUniqueCspScheduleProblem();
    for (const [task, slot] of Object.entries(problem.uniqueSolution)) {
      for (const value of [true, [slot], String(slot), { toString: null }]) {
        const raw = JSON.stringify({
          ...problem.uniqueSolution,
          [task]: value,
        });
        expect(gradeCspScheduleAnswer(problem, raw), raw).toMatchObject({
          passed: false,
          score: 0,
        });
      }
    }
  });

  test("INV-08a: JSD satisfies metric axioms (bounds [0,1], identity, symmetry, sqrt(JSD) triangle inequality, negative/NaN sanitization)", () => {
    const tokens = ["42", "73", "37", "blue", "teal", "fox", "owl"];

    const randomDist = (
      rng: Parameters<Parameters<typeof forAll>[1]>[0],
    ): CellDistribution => {
      const dist: CellDistribution = {};
      const count = rng.int(1, 5);
      for (let i = 0; i < count; i++) {
        dist[rng.pick(tokens)] = rng.float(0.01, 5);
      }
      return dist;
    };

    forAll(
      { name: "INV-08 JSD metric axioms", seed: 0x4008, trials: 300 },
      (rng) => {
        const p = randomDist(rng);
        const q = randomDist(rng);
        const r = randomDist(rng);

        const dPQ = jensenShannonDivergence(p, q);
        const dQP = jensenShannonDivergence(q, p);
        const dPP = jensenShannonDivergence(p, p);
        const dPR = jensenShannonDivergence(p, r);
        const dRQ = jensenShannonDivergence(r, q);

        // Bounds
        expect(dPQ).toBeGreaterThanOrEqual(0);
        expect(dPQ).toBeLessThanOrEqual(1);
        // Identity of indiscernibles
        expect(dPP).toBe(0);
        // Symmetry
        expect(dPQ).toBe(dQP);
        // Triangle inequality on Jensen-Shannon distance sqrt(JSD) (allow 1e-3 rounding tolerance for 4-decimal rounding)
        expect(Math.sqrt(dPQ)).toBeLessThanOrEqual(
          Math.sqrt(dPR) + Math.sqrt(dRQ) + 1e-3,
        );

        // Similarity bounds
        const sim = jsdToSimilarity(dPQ);
        expect(sim).toBeGreaterThanOrEqual(0);
        expect(sim).toBeLessThanOrEqual(1);

        // Negative / NaN entries are safely ignored
        const poisoned: CellDistribution = {
          ...p,
          bad_neg: -10,
          bad_nan: Number.NaN,
          bad_inf: Number.POSITIVE_INFINITY,
        };
        expect(jensenShannonDivergence(poisoned, p)).toBe(0);

        // countsToDistribution ignores negative/NaN counts
        const norm = countsToDistribution({ a: 3, b: -5, c: Number.NaN, d: 1 });
        expect(norm.b).toBeUndefined();
        expect(norm.c).toBeUndefined();
        expect(norm.a).toBe(0.75);
        expect(norm.d).toBe(0.25);

        // averageCellJsd skips zero-mass reference cells instead of returning false 0 or 1
        const avg = averageCellJsd(
          { cell_a: p, cell_empty_ref: p },
          { cell_a: p, cell_empty_ref: {} },
        );
        expect(avg.comparedCells).toBe(1);
        expect(avg.meanJsd).toBe(0);
      },
    );
  });

  test("INV-08b: FingerprintProfileRegistry.find is tier-specific and registration-order invariant; matchesClaimedModelName blocks tier downgrades", () => {
    forAll(
      {
        name: "INV-08 profile lookup order invariance",
        seed: 0x4009,
        trials: 100,
      },
      (rng) => {
        const shuffled = rng.shuffle(BUILTIN_FINGERPRINT_PROFILES);
        // Pass includeBuiltins: false so Map insertion order ACTUALLY reflects the shuffle!
        const fresh = new FingerprintProfileRegistry(
          shuffled as ModelFingerprintProfile[],
          { includeBuiltins: false },
        );

        // Specific tier prefixes must resolve to the specific tier regardless of insertion order
        expect(fresh.find("gpt-5-mini-20260501")?.modelId).toBe("gpt-5-mini");
        expect(fresh.find("gpt-5-20260501")?.modelId).toBe("gpt-5");
        expect(fresh.find("claude-opus-4-6-20260501")?.modelId).toBe(
          "claude-opus-4-6",
        );
        expect(fresh.find("gemini-3-flash-preview")?.modelId).toBe(
          "gemini-3-flash",
        );
        // Non-existent cheaper tier must NEVER cross-match a flagship profile
        expect(fresh.find("gpt-5-nano")).toBeUndefined();
        expect(fresh.find("claude-opus-4-6-lite")).toBeUndefined();
        expect(
          fresh.find(`unknown-${rng.string(ALPHA_LOWER, 5, 10)}`),
        ).toBeUndefined();

        // Snapshot suffix acceptance
        const ymd = `2026${String(rng.int(1, 12)).padStart(2, "0")}${String(rng.int(1, 28)).padStart(2, "0")}`;
        expect(matchesClaimedModelName(`gpt-5-${ymd}`, "gpt-5")).toBe(true);
        expect(
          matchesClaimedModelName("claude-opus-4.6", "claude-opus-4-6"),
        ).toBe(true);
        expect(
          matchesClaimedModelName("gemini-3-pro-preview", "gemini-3-pro"),
        ).toBe(true);

        // Tier downgrades & cross-family aliases MUST be rejected
        const tierPairs: ReadonlyArray<[string, string]> = [
          ["gpt-5-mini", "gpt-5"],
          ["gpt-5-nano", "gpt-5"],
          ["gpt-5-preview-mini", "gpt-5"],
          ["gpt-4o", "gpt-5"],
          ["claude-haiku-4-5", "claude-opus-4-6"],
          ["claude-sonnet-4-6", "claude-opus-4-6"],
          ["gemini-3-flash", "gemini-3-pro"],
          ["deepseek-r1", "claude-opus-4-6"],
        ];
        const [echoed, claimed] = rng.pick(tierPairs);
        expect(matchesClaimedModelName(echoed, claimed)).toBe(false);
        expect(matchesClaimedModelName(claimed, echoed)).toBe(false);
      },
    );
  });

  test("INV-17: fuseFingerprintVerdict is invariant to duplicate flags and enforces hard-tamper dominance even with 0 active layers", () => {
    const hardFlags = [
      "tampered_signature_accepted",
      "signature_dropped",
      "behavioral_substitution_detected",
      "mid_conversation_swap_detected",
    ];
    const mediumFlags = [
      "context_truncated",
      "context_linearity_cliff",
      "probabilistic_mixing",
      "claimed_model_mismatch",
    ];

    forAll(
      { name: "INV-17 verdict fusion invariants", seed: 0x4017, trials: 200 },
      (rng) => {
        const layers: FingerprintLayerEvidence[] = [
          {
            layer: "L1_crypto_signature",
            status: rng.pick(["pass", "warn", "fail", "skipped"]),
            weight: 0.35,
            confidence: rng.float(0, 1),
            summary: "L1",
            details: {},
            wireIds: [],
          },
          {
            layer: "L3_single_token_jsd",
            status: rng.pick(["pass", "warn", "fail", "skipped"]),
            weight: 0.35,
            confidence: rng.float(0, 1),
            summary: "L3",
            details: {},
            wireIds: [],
          },
        ];

        const baseFlag = rng.pick(mediumFlags);
        const single = fuseFingerprintVerdict(
          "gpt-5",
          "openai-chat",
          layers,
          [],
          [baseFlag],
        );
        const duplicated = fuseFingerprintVerdict(
          "gpt-5",
          "openai-chat",
          layers,
          [],
          [baseFlag, baseFlag, baseFlag],
        );

        // Duplicate flags must NEVER escalate verdict or inflate flag count
        expect(duplicated.verdict).toBe(single.verdict);
        expect(duplicated.authenticityScore).toBe(single.authenticityScore);
        expect(duplicated.flags).toEqual([baseFlag]);
        if (
          baseFlag === "context_truncated" ||
          baseFlag === "context_linearity_cliff" ||
          baseFlag === "probabilistic_mixing"
        ) {
          expect(single.authenticityScore).toBeLessThanOrEqual(48);
        }

        // Hard tamper flag MUST dominate even when ALL layers are skipped!
        const allSkipped: FingerprintLayerEvidence[] = [
          {
            layer: "L1_crypto_signature",
            status: "skipped",
            weight: 0,
            confidence: 0,
            summary: "skipped",
            details: {},
            wireIds: [],
          },
        ];
        const hard = rng.pick(hardFlags);
        const hardReport = fuseFingerprintVerdict(
          "gpt-5",
          "openai-chat",
          allSkipped,
          [],
          [hard],
        );
        expect(hardReport.verdict).toBe("confirmed_tampered_or_substituted");
        expect(hardReport.authenticityScore).toBeLessThanOrEqual(40);
      },
    );
  });

  test("INV-17b: ADR-04 unknown models skip L1 instead of emitting signature_dropped, and calibrateModelProfile honors custom cells + canonical tokenizer prompt", async () => {
    const seenPrompts: string[] = [];
    const mockRequester = async (
      req: NormalizedRequest,
    ): Promise<NormalizedResponse> => {
      const lastMsg = req.messages[req.messages.length - 1];
      const content =
        typeof lastMsg?.content === "string" ? lastMsg.content : "";
      seenPrompts.push(content);
      const needleMatch = /RPKEY-[A-F0-9]+/.exec(content);
      const replyText = needleMatch ? needleMatch[0] : "42";
      return {
        protocol: req.protocol,
        statusCode: 200,
        ok: true,
        text: replyText,
        echoedModel: req.model,
        responseId: "chatcmpl-custom123",
        toolCalls: [],
        usage: {
          inputTokens: Math.max(25, Math.round(content.length / 4)),
          outputTokens: 2,
          totalTokens: Math.max(27, Math.round(content.length / 4) + 2),
        },
        rawBodyText: "{}",
        headers: {},
        totalMs: 12,
        aborted: false,
      };
    };

    const registry = new FingerprintProfileRegistry();
    const report = await runFingerprintForensics({
      baseUrl: "http://127.0.0.1:1",
      apiKey: "sk-test",
      protocol: "openai-responses",
      claimedModel: "my-uncalibrated-llama-70b",
      depth: "quick",
      samplesPerCell: 2,
      contextDepths: [1000, 2000, 3000],
      batchConsistencyRuns: 0,
      registry,
      requester: mockRequester,
    });

    const l1 = report.layers.find((l) => l.layer === "L1_crypto_signature");
    expect(l1?.status).toBe("skipped");
    expect(report.flags).not.toContain("signature_dropped");
    // ADR-04: uncalibrated model without L1/L3 evidence must be inconclusive (never verified_genuine or false tamper)
    expect(report.verdict).toBe("inconclusive");

    // Transient 429 on L3 cell 0 must NOT trigger false mid_conversation_swap_detected
    let l3Cell0Calls = 0;
    const transient429Requester = async (
      req: NormalizedRequest,
    ): Promise<NormalizedResponse> => {
      const content =
        typeof req.messages[0]?.content === "string"
          ? req.messages[0].content
          : "";
      const isSingleTurnCell0 =
        req.messages.length === 1 && content.includes("1 and 100");
      if (isSingleTurnCell0) {
        l3Cell0Calls += 1;
        return {
          protocol: req.protocol,
          statusCode: 429,
          ok: false,
          text: "",
          toolCalls: [],
          usage: {},
          rawBodyText: "rate limited",
          headers: {},
          totalMs: 10,
          aborted: false,
        };
      }
      return {
        protocol: req.protocol,
        statusCode: 200,
        ok: true,
        text: content.includes("color") ? "constructor" : "73",
        echoedModel: req.model,
        responseId: "chatcmpl-ok",
        toolCalls: [],
        usage: { inputTokens: 25, outputTokens: 2, totalTokens: 27 },
        rawBodyText: "{}",
        headers: {},
        totalMs: 10,
        aborted: false,
      };
    };
    const transientReport = await runFingerprintForensics({
      baseUrl: "http://127.0.0.1:1",
      apiKey: "sk-test",
      protocol: "openai-chat",
      claimedModel: "gpt-5",
      depth: "quick",
      samplesPerCell: 2,
      contextDepths: [500],
      batchConsistencyRuns: 0,
      registry,
      requester: transient429Requester,
    });
    expect(l3Cell0Calls).toBeGreaterThan(0);
    expect(transientReport.flags).not.toContain(
      "mid_conversation_swap_detected",
    );

    // Verify calibrateModelProfile honors selected cells & uses formatTokenizerProbePrompt
    seenPrompts.length = 0;
    const calibrated = await calibrateModelProfile({
      baseUrl: "http://127.0.0.1:1",
      apiKey: "sk-test",
      protocol: "openai-chat",
      modelId: "my-uncalibrated-llama-70b",
      family: "meta-llama",
      samplesPerCell: 2,
      cells: ["num_1_100_en", "color_en"],
      requester: mockRequester,
    });

    expect(Object.keys(calibrated.singleTokenCells).sort()).toEqual([
      "color_en",
      "num_1_100_en",
    ]);
    expect(
      seenPrompts.some(
        (p) =>
          p ===
          formatTokenizerProbePrompt(
            "        function calculateTotal(items_v2) { return items_v2.reduce((a, b) => a + b.price_usd, 0); }",
          ),
      ),
    ).toBe(true);
  });

  test("BUG-3a & BUG-3b: 100% HTTP error runs yield all-skipped inconclusive verdict; uncalibrated UUID placeholder sigs do not false-fail while crypto-baseline models still catch tampering", async () => {
    const registry = new FingerprintProfileRegistry();

    // BUG-3a: 100% HTTP 401 / 502 / 503 outage across all protocols must skip all 5 layers -> inconclusive
    for (const statusCode of [401, 429, 502, 503]) {
      const errorRequester = async (
        req: NormalizedRequest,
      ): Promise<NormalizedResponse> => ({
        protocol: req.protocol,
        statusCode,
        ok: false,
        text: "",
        toolCalls: [],
        usage: {},
        rawBodyText: `{"error":{"message":"HTTP ${statusCode}"}}`,
        headers: {},
        totalMs: 15,
        aborted: false,
      });

      const report = await runFingerprintForensics({
        baseUrl: "http://127.0.0.1:1",
        apiKey: "sk-bad",
        protocol: "anthropic-messages",
        claimedModel: "claude-opus-4-6",
        depth: "quick",
        samplesPerCell: 2,
        contextDepths: [500],
        batchConsistencyRuns: 2,
        registry,
        requester: errorRequester,
      });

      expect(report.layers.length).toBe(5);
      expect(report.layers.every((l) => l.status === "skipped")).toBe(true);
      expect(report.flags).toEqual([]);
      expect(report.verdict).toBe("inconclusive");
    }

    // BUG-3b: Uncalibrated model returning responseId UUID as thinking.signature & accepting mutated replay
    const uuidPlaceholderRequester = async (
      req: NormalizedRequest,
    ): Promise<NormalizedResponse> => {
      const last = req.messages[req.messages.length - 1];
      const prompt = typeof last?.content === "string" ? last.content : "";
      const uuid = "c68122f1-5832-44aa-9d40-7b6aa1542312";
      const needleMatch = /RPKEY-[A-F0-9]+/.exec(prompt);
      const text = needleMatch
        ? needleMatch[0]
        : prompt.includes("Gold")
          ? "Au"
          : "437";
      return {
        protocol: req.protocol,
        statusCode: 200,
        ok: true,
        responseId: uuid,
        echoedModel: req.model,
        text,
        thinkingText: "step 1",
        thinkingSignature: uuid,
        toolCalls: [],
        finishReason: "stop",
        usage: {
          inputTokens: Math.max(25, Math.round(prompt.length / 4)),
          outputTokens: 12,
          totalTokens: Math.max(37, Math.round(prompt.length / 4) + 12),
        },
        rawBodyText: "{}",
        headers: {},
        totalMs: 20,
        aborted: false,
      };
    };

    const deepseekReport = await runFingerprintForensics({
      baseUrl: "http://127.0.0.1:1",
      apiKey: "sk-test",
      protocol: "anthropic-messages",
      claimedModel: "deepseek-flash",
      depth: "quick",
      samplesPerCell: 2,
      contextDepths: [500],
      batchConsistencyRuns: 2,
      registry,
      requester: uuidPlaceholderRequester,
    });
    const dsL1 = deepseekReport.layers.find(
      (l) => l.layer === "L1_crypto_signature",
    );
    expect(dsL1?.status).toBe("skipped");
    expect(deepseekReport.flags).not.toContain("tampered_signature_accepted");
    expect(deepseekReport.verdict).toBe("inconclusive");

    // calibrateModelProfile must NOT mark responseId placeholder signatures as cryptographic
    const calibratedDs = await calibrateModelProfile({
      baseUrl: "http://127.0.0.1:1",
      apiKey: "sk-test",
      protocol: "anthropic-messages",
      modelId: "deepseek-flash",
      family: "deepseek",
      samplesPerCell: 1,
      cells: ["num_1_100_en"],
      requester: uuidPlaceholderRequester,
    });
    expect(calibratedDs.supportsCryptoSignature).toBe(false);

    // Security invariant preserved: a calibrated crypto-signature model (claude-opus-4-6)
    // returning EVEN a UUID responseId signature & accepting mutation MUST STILL fail as confirmed tamper!
    const spoofedClaudeReport = await runFingerprintForensics({
      baseUrl: "http://127.0.0.1:1",
      apiKey: "sk-test",
      protocol: "anthropic-messages",
      claimedModel: "claude-opus-4-6",
      depth: "quick",
      samplesPerCell: 2,
      contextDepths: [500],
      batchConsistencyRuns: 2,
      registry,
      requester: uuidPlaceholderRequester,
    });
    expect(spoofedClaudeReport.flags).toContain("tampered_signature_accepted");
    expect(spoofedClaudeReport.verdict).toBe(
      "confirmed_tampered_or_substituted",
    );
  });
});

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
});

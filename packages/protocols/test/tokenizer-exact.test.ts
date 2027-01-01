import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import {
  HfBpeTokenizer,
  analyzeImageQuality,
  clearRegisteredHfTokenizers,
  computeByteEntropy,
  computeExactTokenizerDeltaVector,
  countTokensForModel,
  createTestPngBytes,
  encodeTokensExact,
  estimateCalibratedAnchorTokens,
  estimateMultimodalInputTokens,
  estimateRequestFramingTokens,
  getModelPricing,
  getPricingCatalogVersion,
  makePngChunk,
  registerHfTokenizer,
  reloadCustomPricingCatalog,
  resolveTokenizerMethod,
  syncHfTokenizers,
} from "../src/index.ts";

describe("@llmcheck/protocols exact numerical tokenizer & media verification", () => {
  afterEach(() => {
    clearRegisteredHfTokenizers();
  });

  test("o200k_base and cl100k_base return exact deterministic BPE token IDs, counts, and 12D delta vectors", () => {
    const sample = "Hello, 世界! 🚀";
    const o200Ids = encodeTokensExact(sample, "o200k_base");
    const cl100Ids = encodeTokensExact(sample, "cl100k_base");

    expect(o200Ids).toEqual([13225, 11, 185558, 0, 169883, 222]);
    expect(o200Ids.length).toBe(6);
    expect(cl100Ids.length).toBe(10);

    expect(resolveTokenizerMethod("gpt-5")).toBe("o200k_base");
    expect(resolveTokenizerMethod("gpt-4o-mini")).toBe("o200k_base");
    expect(resolveTokenizerMethod("gpt-4.5-preview")).toBe("o200k_base");
    expect(resolveTokenizerMethod("gpt-4-turbo")).toBe("cl100k_base");
    expect(resolveTokenizerMethod("claude-opus-4-6")).toBe(
      "calibrated_heuristic",
    );

    const counted = countTokensForModel(sample, "gpt-5", { includeIds: true });
    expect(counted.tokens).toBe(6);
    expect(counted.method).toBe("o200k_base");
    expect(counted.confidence).toBe("exact");
    expect(counted.tokenIds).toEqual([13225, 11, 185558, 0, 169883, 222]);

    expect(computeExactTokenizerDeltaVector("o200k_base")).toEqual([
      29, 27, 18, 29, 24, 26, 24, 29, 27, 31, 43, 29,
    ]);
    expect(computeExactTokenizerDeltaVector("cl100k_base")).toEqual([
      29, 38, 19, 29, 38, 26, 24, 37, 26, 31, 44, 36,
    ]);
  });

  test("HfBpeTokenizer executes exact byte-level BPE merge ranks and integrates with countTokensForModel", () => {
    const mockHfJson = {
      model: {
        type: "BPE",
        vocab: {
          "<unk>": 0,
          a: 1,
          b: 2,
          c: 3,
          Ġ: 4,
          ab: 5,
          abc: 6,
          Ġabc: 7,
        },
        merges: ["a b", "ab c", "Ġ abc"],
      },
    };
    const tok = new HfBpeTokenizer("custom-test", mockHfJson);
    expect(tok.encode("abc abc")).toEqual([6, 7]);
    expect(tok.countTokens("abc abc")).toBe(2);
    expect(tok.encode("ab c")).toEqual([5, 4, 3]);

    registerHfTokenizer(/^deepseek-exact/i, "deepseek-exact", mockHfJson);
    const res = countTokensForModel("abc abc", "deepseek-exact-v3", {
      includeIds: true,
    });
    expect(res.method).toBe("hf_bpe");
    expect(res.confidence).toBe("exact");
    expect(res.tokens).toBe(2);
    expect(res.tokenIds).toEqual([6, 7]);
  });

  test("computeByteEntropy and analyzeImageQuality match exact analytic Shannon entropies", () => {
    // 1. Constant byte buffer -> H = 0 bits/byte
    const zeroEntropy = new Uint8Array(4096).fill(0x41);
    expect(computeByteEntropy(zeroEntropy)).toBe(0);

    // 2. Equiprobable 2-symbol buffer -> H = 1.0000 bits/byte
    const binaryBuf = new Uint8Array(4096);
    for (let i = 0; i < binaryBuf.length; i++)
      binaryBuf[i] = i % 2 === 0 ? 0 : 255;
    expect(computeByteEntropy(binaryBuf)).toBe(1);

    // 3. Uniform 256-symbol buffer -> H = log2(256) = 8.0000 bits/byte
    const uniformBuf = new Uint8Array(4096);
    for (let i = 0; i < uniformBuf.length; i++) uniformBuf[i] = i & 0xff;
    expect(computeByteEntropy(uniformBuf)).toBe(8);

    // 4. Degenerate >2KB PNG padded with zeros is flagged; normal PNG fixture passes
    const validPng = createTestPngBytes(16, 16);
    const validCheck = analyzeImageQuality(validPng);
    expect(validCheck.valid).toBe(true);
    expect(validCheck.isDegenerate).toBe(false);

    // Put zero-filled padding in a private ancillary chunk before IEND so
    // the low-entropy sample passes the same integrity checks as the control.
    const pixel = createTestPngBytes(1, 1);
    const degeneratePng = Buffer.concat([
      pixel.subarray(0, -12),
      makePngChunk("paDd", new Uint8Array(4096)),
      pixel.subarray(-12),
    ]);
    const degCheck = analyzeImageQuality(degeneratePng);
    expect(degCheck.valid).toBe(true);
    expect(degCheck.payloadEntropy).toBeLessThan(0.5);
    expect(degCheck.isDegenerate).toBe(true);
  });

  test("HfBpeTokenizer supports full HF normalizer, Digits/Split pre_tokenizer, added_tokens, and SentencePiece Unigram Viterbi DP", () => {
    // 1. BPE with normalizer + Sequence(Digits individual_digits, ByteLevel) + added_tokens
    const bpeJson = {
      normalizer: { type: "NFKC" },
      pre_tokenizer: {
        type: "Sequence",
        pretokenizers: [
          { type: "Digits", individual_digits: true },
          { type: "ByteLevel", add_prefix_space: false },
        ],
      },
      added_tokens: [{ id: 99, content: "<|im_start|>", special: true }],
      model: {
        type: "BPE",
        vocab: {
          "<unk>": 0,
          "1": 1,
          "2": 2,
          "3": 3,
          h: 4,
          i: 5,
          hi: 6,
          Ġ: 7,
        },
        merges: ["h i"],
      },
    };
    const bpe = new HfBpeTokenizer("qwen-style", bpeJson);
    expect(bpe.encode("<|im_start|>hi123")).toEqual([99, 6, 1, 2, 3]);

    // 2. SentencePiece Unigram Viterbi DP choosing optimal log-prob segmentation
    const unigramJson = {
      pre_tokenizer: {
        type: "Metaspace",
        replacement: "▁",
        prepend_scheme: "always" as const,
      },
      model: {
        type: "Unigram",
        unk_id: 0,
        vocab: [
          ["<unk>", 0],
          ["▁", -5],
          ["h", -6],
          ["e", -6],
          ["l", -6],
          ["o", -6],
          ["▁hello", -1.2],
          ["▁world", -1.5],
        ] as ReadonlyArray<readonly [string, number]>,
      },
    };
    const sp = new HfBpeTokenizer("gemma-unigram", unigramJson);
    expect(sp.modelType).toBe("unigram");
    expect(sp.encode("hello world")).toEqual([6, 7]);

    registerHfTokenizer(/^gemma-3/i, "gemma-unigram", unigramJson);
    const spRes = countTokensForModel("hello world", "gemma-3-27b", {
      includeIds: true,
    });
    expect(spRes.method).toBe("hf_unigram");
    expect(spRes.confidence).toBe("exact");
    expect(spRes.tokenIds).toEqual([6, 7]);
  });

  test("syncHfTokenizers verifies SHA-256, and framing / multimodal / pricing catalog formulas are exact", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "rp-tok-test-"));
    try {
      const payload = JSON.stringify({
        model: { type: "BPE", vocab: { "<unk>": 0, a: 1, b: 2 }, merges: [] },
      });
      const sha = createHash("sha256").update(payload).digest("hex");
      const mockFetch = (async () =>
        new Response(payload, { status: 200 })) as unknown as typeof fetch;

      const okSync = await syncHfTokenizers({
        slugs: ["deepseek"],
        dir: tmpDir,
        expectedSha256BySlug: { deepseek: sha },
        fetcher: mockFetch,
      });
      expect(okSync.synced.length).toBe(1);
      expect(okSync.failed.length).toBe(0);

      const badSync = await syncHfTokenizers({
        slugs: ["qwen"],
        dir: tmpDir,
        expectedSha256BySlug: { qwen: "0".repeat(64) },
        fetcher: mockFetch,
      });
      expect(badSync.failed.length).toBe(1);
      expect(badSync.failed[0]?.error).toContain("SHA-256 mismatch");

      // Framing & multimodal formulas
      const framingBasic = estimateRequestFramingTokens({
        protocol: "openai-chat",
        model: "gpt-5",
        messageCount: 1,
      });
      expect(framingBasic).toBe(8);
      const framingWithTools = estimateRequestFramingTokens({
        protocol: "anthropic-messages",
        model: "claude-opus-4-6",
        system: "Be concise.",
        messageCount: 2,
        tools: [
          {
            name: "lookup",
            description: "Lookup record",
            parameters: {
              type: "object",
              properties: { id: { type: "string" } },
            },
          },
        ],
      });
      expect(framingWithTools).toBeGreaterThan(40);

      const mmOpenAi = estimateMultimodalInputTokens({
        protocol: "openai-chat",
        images: [{ width: 512, height: 512, detail: "high" }],
      });
      expect(mmOpenAi.breakdown.images).toBe(85 + 170);

      const mmAnthropic = estimateMultimodalInputTokens({
        protocol: "anthropic-messages",
        images: [{ width: 512, height: 512 }],
      });
      expect(mmAnthropic.breakdown.images).toBe(Math.ceil((512 * 512) / 750));

      const mmGemini = estimateMultimodalInputTokens({
        protocol: "gemini-generate",
        images: [{ width: 512, height: 512 }],
        pdfPages: 2,
        audioDurationSec: 10,
      });
      expect(mmGemini.breakdown.images).toBe(258);
      expect(mmGemini.breakdown.pdf).toBe(516);
      expect(mmGemini.breakdown.audio).toBe(320);

      const anchor = estimateCalibratedAnchorTokens(
        "Hello distributed gateway",
        "claude-opus-4-6",
      );
      expect(anchor.calibrated).toBe(true);
      expect(anchor.familyRatio).toBe(1.12);

      // External pricing catalog + custom override
      expect(getPricingCatalogVersion()).toMatch(/^2026\./);
      const customPricePath = join(tmpDir, "pricing.json");
      writeFileSync(
        customPricePath,
        JSON.stringify({
          rules: [
            {
              pattern: "custom-model-x",
              pricing: {
                inputPerMillionUsd: 9.5,
                outputPerMillionUsd: 42,
                cacheReadPerMillionUsd: 1,
                cacheWritePerMillionUsd: 10,
              },
            },
          ],
        }),
      );
      expect(reloadCustomPricingCatalog(customPricePath)).toBe(1);
      expect(getModelPricing("custom-model-x").outputPerMillionUsd).toBe(42);
      reloadCustomPricingCatalog(join(tmpDir, "nonexistent.json"));
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

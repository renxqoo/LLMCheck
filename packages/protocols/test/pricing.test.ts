import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  computeVerifiedCacheSavingsPct,
  estimateCostBreakdown,
  estimateCostUsd,
  estimateFixedCallCostUsd,
  estimateLocalUsageFromWires,
  reloadCustomPricingCatalog,
  resolveModelPricing,
} from "../src/index.ts";

describe("pricing catalog, overrides, cache savings, and local usage fallback", () => {
  test("resolves granular builtin pricing across model tiers and flags fallback models", () => {
    expect(resolveModelPricing("text-embedding-3-small")).toMatchObject({
      source: "builtin",
      pricing: { inputPerMillionUsd: 0.02, outputPerMillionUsd: 0 },
    });
    expect(resolveModelPricing("text-embedding-3-large")).toMatchObject({
      source: "builtin",
      pricing: { inputPerMillionUsd: 0.13, outputPerMillionUsd: 0 },
    });
    expect(resolveModelPricing("claude-opus-4-6")).toMatchObject({
      source: "builtin",
      pricing: {
        inputPerMillionUsd: 5,
        outputPerMillionUsd: 25,
        cacheReadPerMillionUsd: 0.5,
        cacheWritePerMillionUsd: 6.25,
      },
    });
    expect(resolveModelPricing("claude-opus-4-1")).toMatchObject({
      source: "builtin",
      pricing: { inputPerMillionUsd: 15, outputPerMillionUsd: 75 },
    });
    expect(resolveModelPricing("gpt-4o")).toMatchObject({
      source: "builtin",
      pricing: { inputPerMillionUsd: 2.5, outputPerMillionUsd: 10 },
    });
    expect(resolveModelPricing("gpt-4.1")).toMatchObject({
      source: "builtin",
      pricing: { inputPerMillionUsd: 2, outputPerMillionUsd: 8 },
    });
    expect(resolveModelPricing("gpt-5")).toMatchObject({
      source: "builtin",
      pricing: { inputPerMillionUsd: 1.25, outputPerMillionUsd: 10 },
    });
    expect(resolveModelPricing("deepseek-r1")).toMatchObject({
      source: "builtin",
      pricing: { inputPerMillionUsd: 0.55, outputPerMillionUsd: 2.19 },
    });
    expect(resolveModelPricing("deepseek-chat")).toMatchObject({
      source: "builtin",
      pricing: { inputPerMillionUsd: 0.27, outputPerMillionUsd: 1.1 },
    });
    expect(resolveModelPricing("qwen-turbo")).toMatchObject({
      source: "builtin",
      pricing: { inputPerMillionUsd: 0.05, outputPerMillionUsd: 0.2 },
    });
    expect(resolveModelPricing("sora-2")).toMatchObject({
      source: "builtin",
      pricing: { fixedCallUsd: 0.2 },
    });
    expect(resolveModelPricing("o1-mini")).toMatchObject({
      source: "builtin",
      pricing: { inputPerMillionUsd: 1.1, outputPerMillionUsd: 4.4 },
    });
    expect(resolveModelPricing("openai/gpt-image-2.6-flare")).toMatchObject({
      source: "builtin",
      pricing: {
        inputPerMillionUsd: 5,
        outputPerMillionUsd: 30,
        fixedCallUsd: 0.04,
      },
    });
    expect(resolveModelPricing("gpt-5.10-mini")).toMatchObject({
      source: "builtin",
      pricing: { inputPerMillionUsd: 0.25, outputPerMillionUsd: 2 },
    });
    expect(resolveModelPricing("completely-unknown-model-xyz")).toMatchObject({
      source: "fallback",
      pricing: { inputPerMillionUsd: 3, outputPerMillionUsd: 15 },
    });
  });

  test("enforces precedence run > target > custom > builtin > fallback and applies channel multipliers", () => {
    const dir = mkdtempSync(join(tmpdir(), "llmcheck-pricing-"));
    try {
      const customFile = join(dir, "pricing.json");
      writeFileSync(
        customFile,
        JSON.stringify({
          rules: [
            {
              pattern: "my-custom-llm",
              pricing: { inputPerMillionUsd: 4, outputPerMillionUsd: 12 },
            },
            {
              pattern: "claude-custom-override",
              pricing: { inputPerMillionUsd: 10, outputPerMillionUsd: 40 },
            },
          ],
        }),
      );
      expect(reloadCustomPricingCatalog(customFile)).toBe(2);

      // Non-Anthropic partial override gets 1.0x cacheWrite and 0.25x cacheRead
      const customNonAnthropic = resolveModelPricing("my-custom-llm");
      expect(customNonAnthropic.source).toBe("custom");
      expect(customNonAnthropic.pricing.cacheWritePerMillionUsd).toBe(4);
      expect(customNonAnthropic.pricing.cacheReadPerMillionUsd).toBe(1);

      // Anthropic partial override gets 1.25x cacheWrite and 0.1x cacheRead
      const customAnthropic = resolveModelPricing("claude-custom-override");
      expect(customAnthropic.pricing.cacheWritePerMillionUsd).toBe(12.5);
      expect(customAnthropic.pricing.cacheReadPerMillionUsd).toBe(1);

      // Target multiplier scales builtin and fixed-call rates
      const targetScaled = resolveModelPricing("gpt-5", {
        target: { multiplier: 0.5 },
      });
      expect(targetScaled.source).toBe("builtin");
      expect(targetScaled.multiplier).toBe(0.5);
      expect(targetScaled.pricing.inputPerMillionUsd).toBe(0.625);
      expect(targetScaled.pricing.outputPerMillionUsd).toBe(5);
      expect(
        estimateFixedCallCostUsd("sora-2", 0.2, { target: { multiplier: 0.5 } })
          .costUsd,
      ).toBe(0.1);

      // Target explicit model override is NOT multiplied by target.multiplier,
      // while run.multiplier overrides inherited target rates cleanly
      const targetModel = resolveModelPricing("gpt-5", {
        target: {
          multiplier: 0.5,
          models: {
            "gpt-5": { inputPerMillionUsd: 1.0, outputPerMillionUsd: 4.0 },
          },
        },
      });
      expect(targetModel.source).toBe("target");
      expect(targetModel.multiplier).toBe(1);
      expect(targetModel.pricing.inputPerMillionUsd).toBe(1.0);

      // Run model override beats target model override and ignores run.multiplier
      const runModel = resolveModelPricing("gpt-5", {
        target: {
          models: {
            "gpt-5": { inputPerMillionUsd: 1.0, outputPerMillionUsd: 4.0 },
          },
        },
        run: {
          multiplier: 2,
          models: {
            "gpt-5": {
              inputPerMillionUsd: 0.8,
              outputPerMillionUsd: 3.2,
              fixedCallUsd: 0.05,
            },
          },
        },
      });
      expect(runModel.source).toBe("run");
      expect(runModel.multiplier).toBe(1);
      expect(runModel.pricing.inputPerMillionUsd).toBe(0.8);
      expect(
        estimateFixedCallCostUsd("gpt-5", 0.04, {
          run: {
            models: {
              "gpt-5": {
                inputPerMillionUsd: 0.8,
                outputPerMillionUsd: 3.2,
                fixedCallUsd: 0.05,
              },
            },
          },
        }).costUsd,
      ).toBe(0.05);

      // Exact model override must NOT match sibling models (e.g. gpt-4o must not override gpt-4o-mini)
      const siblingCheck = resolveModelPricing("gpt-4o-mini", {
        target: {
          models: {
            "gpt-4o": { inputPerMillionUsd: 9, outputPerMillionUsd: 30 },
          },
        },
      });
      expect(siblingCheck.source).toBe("builtin");
      expect(siblingCheck.pricing.inputPerMillionUsd).toBe(0.15);

      // Explicit wildcard glob works safely without ReDoS
      const globCheck = resolveModelPricing("my-tenant-v2-preview", {
        run: {
          models: {
            "my-tenant-*": { inputPerMillionUsd: 1.5, outputPerMillionUsd: 6 },
            "^(a+)+$": { inputPerMillionUsd: 99, outputPerMillionUsd: 99 },
          },
        },
      });
      expect(globCheck.source).toBe("run");
      expect(globCheck.pricing.inputPerMillionUsd).toBe(1.5);
      // Hostile regex key is never compiled as a regex (stays instant)
      const redosCheck = resolveModelPricing(`${"a".repeat(40)}!`, {
        run: {
          models: {
            "^(a+)+$": { inputPerMillionUsd: 99, outputPerMillionUsd: 99 },
          },
        },
      });
      expect(redosCheck.source).toBe("fallback");

      const bd = estimateCostBreakdown(
        "gpt-5",
        { inputTokens: 1_000_000, outputTokens: 0 },
        "openai-chat",
        { target: { multiplier: 0.5 } },
      );
      expect(bd.costUsd).toBe(0.625);
      expect(
        estimateCostUsd(
          "gpt-5",
          { inputTokens: 1_000_000, outputTokens: 0 },
          "openai-chat",
          { target: { multiplier: 0.5 } },
        ),
      ).toBe(0.625);
    } finally {
      reloadCustomPricingCatalog(join(dir, "missing.json"));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("computeVerifiedCacheSavingsPct reflects real model cache discounts instead of hardcoded 90%", () => {
    // Claude Sonnet: cacheRead = 0.1x input (90% discount) => 80% hit = 72.0% savings
    expect(
      computeVerifiedCacheSavingsPct([
        {
          model: "claude-sonnet-4-6",
          protocol: "anthropic-messages",
          effectiveInputTokens: 10_000,
          verifiedCacheReadTokens: 8_000,
          reportedCacheReadTokens: 8_000,
        },
      ]),
    ).toBe(72);

    // Gemini Pro: cacheRead = 0.25x input (75% discount) => 80% hit = 60.0% savings
    expect(
      computeVerifiedCacheSavingsPct([
        {
          model: "gemini-2.5-pro",
          protocol: "gemini-generate",
          effectiveInputTokens: 10_000,
          verifiedCacheReadTokens: 8_000,
          reportedCacheReadTokens: 8_000,
        },
      ]),
    ).toBe(60);

    // GPT-4o: cacheRead = 0.5x input (50% discount) => 80% hit = 40.0% savings
    expect(
      computeVerifiedCacheSavingsPct([
        {
          model: "gpt-4o",
          protocol: "openai-chat",
          effectiveInputTokens: 10_000,
          verifiedCacheReadTokens: 8_000,
          reportedCacheReadTokens: 8_000,
        },
      ]),
    ).toBe(40);

    // Unverified/fake cache reads return 0%
    expect(
      computeVerifiedCacheSavingsPct([
        {
          model: "claude-sonnet-4-6",
          effectiveInputTokens: 10_000,
          verifiedCacheReadTokens: 0,
          reportedCacheReadTokens: 8_000,
        },
      ]),
    ).toBe(0);

    // No reported cache reads return undefined
    expect(
      computeVerifiedCacheSavingsPct([
        {
          model: "claude-sonnet-4-6",
          effectiveInputTokens: 10_000,
          verifiedCacheReadTokens: 0,
          reportedCacheReadTokens: 0,
        },
      ]),
    ).toBeUndefined();
  });

  test("estimateLocalUsageFromWires counts text tokens for JSON and SSE wires while skipping errors and binaries", () => {
    const sseUsage = estimateLocalUsageFromWires(
      [
        {
          protocol: "openai-chat",
          statusCode: 200,
          requestBodyPreview: JSON.stringify({
            model: "gpt-4o",
            messages: [
              { role: "system", content: "You are a concise math tutor." },
              { role: "user", content: "Explain why 2 + 2 equals 4." },
            ],
          }),
          responseBodyPreview: "",
          sseFrames: [
            {
              data: JSON.stringify({
                choices: [{ delta: { content: "Two plus two " } }],
              }),
              isComment: false,
            },
            {
              data: JSON.stringify({
                choices: [{ delta: { content: "equals four." } }],
              }),
              isComment: false,
            },
            { data: "[DONE]", isComment: false },
          ],
        },
        // Non-2xx wire must be ignored
        {
          protocol: "openai-chat",
          statusCode: 500,
          requestBodyPreview: JSON.stringify({
            messages: [{ role: "user", content: "failed request ".repeat(50) }],
          }),
          responseBodyPreview: '{"error":"boom"}',
          sseFrames: [],
        },
        // Binary audio response must be skipped
        {
          protocol: "openai-chat",
          statusCode: 200,
          requestBodyPreview: JSON.stringify({ input: "hello" }),
          responseBodyPreview: "[binary audio/mpeg 4096 bytes]",
          responseHeaders: { "content-type": "audio/mpeg" },
          sseFrames: [],
        },
      ],
      "gpt-4o",
    );

    expect(sseUsage).toBeDefined();
    expect(sseUsage!.inputTokens!).toBeGreaterThan(5);
    expect(sseUsage!.inputTokens!).toBeLessThan(100);
    expect(sseUsage!.outputTokens!).toBeGreaterThan(2);
    expect(sseUsage!.totalTokens).toBe(
      sseUsage!.inputTokens! + sseUsage!.outputTokens!,
    );

    // Long alphanumeric runs (e.g. JWTs / hashes) inside prompts must NOT discard text tokens,
    // and transport-error wires with statusCode === undefined must be skipped
    const longPromptWithToken = `${"Explain distributed consensus algorithms in detail. ".repeat(40)}token=${"A1b2C3d4E5f6".repeat(25)}`;
    const normalTextUsage = estimateLocalUsageFromWires(
      [
        {
          protocol: "openai-chat",
          statusCode: 200,
          requestBodyPreview: JSON.stringify({
            messages: [{ role: "user", content: longPromptWithToken }],
            tools: [
              {
                type: "function",
                function: {
                  name: "lookup_order",
                  description: "Fetch order details by ID",
                  parameters: {
                    type: "object",
                    properties: { id: { type: "string" } },
                  },
                },
              },
            ],
          }),
          responseBodyPreview: JSON.stringify({
            choices: [{ message: { content: "Consensus requires quorum." } }],
          }),
          sseFrames: [],
        },
        {
          protocol: "openai-chat",
          statusCode: undefined,
          requestBodyPreview: JSON.stringify({
            messages: [{ role: "user", content: "aborted before headers" }],
          }),
          responseBodyPreview: "",
          sseFrames: [],
        },
      ],
      "gpt-4o",
    );
    expect(normalTextUsage).toBeDefined();
    expect(normalTextUsage!.inputTokens!).toBeGreaterThan(400);
    expect(
      estimateLocalUsageFromWires(
        [
          {
            protocol: "openai-chat",
            statusCode: undefined,
            requestBodyPreview: JSON.stringify({
              messages: [{ role: "user", content: "dns failure" }],
            }),
            responseBodyPreview: "",
            sseFrames: [],
          },
        ],
        "gpt-4o",
      ),
    ).toBeUndefined();
  });
});

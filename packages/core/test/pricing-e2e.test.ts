import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  RunRequestSchema,
  RunPlanInputSchema,
  TestSetCreateInputSchema,
} from "@llmcheck/spec";
import { RelayAuditEngine } from "../src/index.ts";

describe("target pricing overrides, unified dry-run costing, and missing-usage local fallback", () => {
  test("persists target pricing, applies multiplier to dry-run & runtime, and exposes fixed/judge/fallback metadata", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { stream?: boolean; model?: string };
        if (body.stream) {
          const sse = [
            `data: ${JSON.stringify({
              id: "chatcmpl-1",
              object: "chat.completion.chunk",
              model: body.model ?? "gpt-5",
              choices: [
                { index: 0, delta: { content: "66" }, finish_reason: null },
              ],
            })}`,
            `data: ${JSON.stringify({
              id: "chatcmpl-1",
              object: "chat.completion.chunk",
              model: body.model ?? "gpt-5",
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
              usage: {
                prompt_tokens: 100_000,
                completion_tokens: 10_000,
                total_tokens: 110_000,
              },
            })}`,
            "data: [DONE]",
            "",
          ].join("\n\n");
          return new Response(sse, {
            headers: { "content-type": "text/event-stream" },
          });
        }
        return Response.json({
          id: "chatcmpl-2",
          object: "chat.completion",
          model: body.model ?? "gpt-5",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "66" },
              finish_reason: "stop",
            },
          ],
          usage: {
            prompt_tokens: 100_000,
            completion_tokens: 10_000,
            total_tokens: 110_000,
          },
        });
      },
    });

    const dir = mkdtempSync(join(tmpdir(), "llmcheck-pricing-e2e-"));
    const engine = new RelayAuditEngine({
      storeOptions: { dataDir: dir, dbPath: join(dir, "db") },
    });

    try {
      const saved = engine.upsertTarget({
        name: "discount-relay",
        baseUrl: server.url.origin,
        apiKeyRef: "sk-local-test-only",
        protocols: ["openai-chat"],
        pricing: {
          multiplier: 0.5,
          models: {
            "custom-priced-model": {
              inputPerMillionUsd: 2,
              outputPerMillionUsd: 6,
            },
          },
        },
      });
      expect(saved.pricing).toEqual({
        multiplier: 0.5,
        models: {
          "custom-priced-model": {
            inputPerMillionUsd: 2,
            outputPerMillionUsd: 6,
          },
        },
      });

      // 1. Dry-run reflects target multiplier on fixed multimodal cases & judge estimates & fallback models
      const mmPlan = await engine.plan(
        RunPlanInputSchema.parse({
          targetName: "discount-relay",
          models: ["mystery-unlisted-model"],
          protocols: ["openai-chat"],
          suites: ["multimodal"],
          multimodal: {
            modalities: ["image-gen", "video-gen", "audio-tts"],
          },
        }),
      );
      expect(mmPlan.pricingMultiplier).toBe(0.5);
      const imgCase = mmPlan.cases.find((c) => c.caseId.includes("image_gen"));
      const vidCase = mmPlan.cases.find((c) => c.caseId.includes("video_gen"));
      const ttsCase = mmPlan.cases.find((c) => c.caseId.includes("audio_tts"));
      expect(imgCase?.pricingBasis).toBe("fixed");
      expect(imgCase?.estimatedUsd).toBe(0.02); // $0.04 * 0.5
      expect(vidCase?.pricingBasis).toBe("fixed");
      expect(vidCase?.estimatedUsd).toBe(0.1); // $0.20 * 0.5
      expect(ttsCase?.pricingBasis).toBe("fixed");
      expect(ttsCase?.estimatedUsd).toBe(0.0005); // $0.001 * 0.5

      // Scenario with AI review separates estimatedJudgeUsd and flags fallback models
      const scenarioPlan = await engine.plan(
        RunPlanInputSchema.parse({
          targetName: "discount-relay",
          models: ["mystery-unlisted-model"],
          protocols: ["openai-chat"],
          suites: ["scenario"],
          scenarios: {
            cases: [
              {
                id: "math",
                prompt: "What is 47 + 19?",
                expectedText: "66",
                streams: [false],
                aiReview: {
                  enabled: true,
                  passScore: 70,
                  rubric: "Exact integer answer",
                  judge: { mode: "self", model: "gpt-4o-mini" },
                },
              },
            ],
          },
        }),
      );
      expect(scenarioPlan.fallbackPricingModels).toEqual([
        "mystery-unlisted-model",
      ]);
      expect(scenarioPlan.estimatedJudgeUsd).toBeGreaterThan(0);

      // 2. Runtime applies target 0.5x multiplier to gpt-5 (100k in * $1.25/M + 10k out * $10/M = $0.225 => * 0.5 = $0.1125)
      const handle = await engine.startRun(
        RunPlanInputSchema.parse({
          targetName: "discount-relay",
          models: ["gpt-5"],
          protocols: ["openai-chat"],
          suites: ["scenario"],
          scenarios: {
            cases: [
              {
                id: "math",
                prompt: "What is 47 + 19?",
                expectedText: "66",
                streams: [false],
              },
            ],
          },
        }),
      );
      const summary = await handle.done;
      expect(summary.status).toBe("completed");
      expect(summary.estimatedCostUsd).toBe(0.1125);
      expect(summary.economics?.targetCostUsd).toBe(0.1125);
      expect(summary.economics?.totalEstimatedCostUsd).toBe(0.1125);
      expect(summary.economics?.pricingMultiplier).toBe(0.5);
      expect(summary.economics?.fallbackPricingModels).toBeUndefined();
    } finally {
      await engine.dispose();
      await server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("local tokenizer fallback protects BudgetGuard when upstream strips usage without polluting audited CaseResult.usage", async () => {
    const longAnswer = "verification token ".repeat(200);
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        // Deliberately omit `usage` entirely like a broken relay
        return Response.json({
          id: "chatcmpl-no-usage",
          object: "chat.completion",
          model: "claude-opus-4-1",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: longAnswer },
              finish_reason: "stop",
            },
          ],
        });
      },
    });

    const dir = mkdtempSync(join(tmpdir(), "llmcheck-local-fallback-"));
    const engine = new RelayAuditEngine({
      storeOptions: { dataDir: dir, dbPath: join(dir, "db") },
    });

    try {
      // Case 1: Normal run records local fallback spend while preserving empty audited usage
      const handle = await engine.startRun(
        RunPlanInputSchema.parse({
          baseUrl: server.url.origin,
          apiKey: "sk-local-test-only",
          models: ["claude-opus-4-1"],
          protocols: ["openai-chat"],
          suites: ["scenario"],
          budget: { maxUsd: 1.0 },
          scenarios: {
            cases: [
              {
                id: "no-usage",
                prompt: "Return a long verification text.",
                streams: [false],
              },
            ],
          },
        }),
      );
      const summary = await handle.done;
      expect(summary.status).toBe("completed");
      expect(summary.estimatedCostUsd).toBeGreaterThan(0);
      expect(summary.economics?.localEstimatedCostUsd).toBe(
        summary.estimatedCostUsd,
      );
      const detail = engine.getRun(summary.id)!;
      // Audited case usage remains untouched (upstream omitted usage)
      expect(detail.cases[0]?.usage?.inputTokens ?? 0).toBe(0);
      expect(detail.cases[0]?.usage?.outputTokens ?? 0).toBe(0);

      // Case 2: Tight budget trips budget_exceeded even when upstream omits usage!
      const trippedHandle = await engine.startRun(
        RunPlanInputSchema.parse({
          baseUrl: server.url.origin,
          apiKey: "sk-local-test-only",
          models: ["claude-opus-4-1"],
          protocols: ["openai-chat"],
          suites: ["scenario"],
          concurrency: 1,
          budget: { maxUsd: 0.001 },
          scenarios: {
            cases: [
              {
                id: "trip-1",
                prompt: "First prompt that exceeds 0.001 USD locally.",
                streams: [false],
              },
              {
                id: "trip-2",
                prompt: "Second prompt must never finish.",
                streams: [false],
              },
            ],
          },
        }),
      );
      const tripped = await trippedHandle.done;
      expect(tripped.status).toBe("budget_exceeded");
      expect(tripped.estimatedCostUsd).toBeGreaterThan(0.001);
      expect(tripped.economics?.localEstimatedCostUsd).toBeGreaterThan(0.001);
    } finally {
      await engine.dispose();
      await server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("separates targetCostUsd from judgeCostUsd and computes model-aware cacheSavingsPct end-to-end", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as {
          model?: string;
          messages?: Array<{ content?: string }>;
        };
        const isJudge = body.model === "gpt-4o-mini";
        if (isJudge) {
          return Response.json({
            id: "chatcmpl-judge",
            object: "chat.completion",
            model: "gpt-4o-mini",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: JSON.stringify({
                    score: 95,
                    passed: true,
                    rationale: "Exact match.",
                  }),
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
        // Audited Gemini model: 80% cached read at 0.25x input => 60% input savings (NOT 72%)
        return Response.json({
          id: "chatcmpl-cand",
          object: "chat.completion",
          model: body.model ?? "gemini-2.5-pro",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "66" },
              finish_reason: "stop",
            },
          ],
          usage: {
            prompt_tokens: 10_000,
            completion_tokens: 1_000,
            total_tokens: 11_000,
            prompt_tokens_details: { cached_tokens: 8_000 },
          },
        });
      },
    });

    const dir = mkdtempSync(join(tmpdir(), "llmcheck-judge-cache-e2e-"));
    const engine = new RelayAuditEngine({
      storeOptions: { dataDir: dir, dbPath: join(dir, "db") },
    });

    try {
      const handle = await engine.startRun(
        RunPlanInputSchema.parse({
          baseUrl: server.url.origin,
          apiKey: "sk-local-test-only",
          models: ["gemini-2.5-pro"],
          protocols: ["openai-chat"],
          suites: ["scenario"],
          scenarios: {
            cases: [
              {
                id: "math-with-judge",
                prompt: "What is 47 + 19?",
                expectedText: "66",
                streams: [false],
                aiReview: {
                  enabled: true,
                  passScore: 70,
                  rubric: "Exact integer answer",
                  judge: { mode: "self", model: "gpt-4o-mini" },
                },
              },
            ],
          },
        }),
      );
      const summary = await handle.done;
      expect(summary.status).toBe("completed");
      // Candidate (gemini-2.5-pro): 2k non-cached * $1.25/M + 8k cached * $0.3125/M + 1k out * $10/M
      //   = $0.0025 + $0.0025 + $0.01 = $0.015
      // Judge (gpt-4o-mini): 100k in * $0.15/M + 50k out * $0.60/M = $0.015 + $0.03 = $0.045
      expect(summary.economics?.targetCostUsd).toBe(0.015);
      expect(summary.economics?.judgeCostUsd).toBe(0.045);
      expect(summary.economics?.totalEstimatedCostUsd).toBe(0.06);
      expect(summary.estimatedCostUsd).toBe(0.06);
      // effectiveUsdPer1MOutput must use targetCostUsd ($0.015 / 1k out = $15/1M), NOT total ($60/1M)
      expect(summary.economics?.effectiveUsdPer1MOutput).toBe(15);
      // Model-aware cacheSavingsPct for Gemini (75% discount * 80% hit = 60%, NOT hardcoded 72%)
      expect(summary.economics?.cacheHitRatePct).toBe(80);
      expect(summary.economics?.cacheSavingsPct).toBe(60);
    } finally {
      await engine.dispose();
      await server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("isolates separate judge target pricing, uses real cache.savingsPct in TestSet evaluation, and skips fixed billing on 404 or $0 free override", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        if (path.includes("/images/") || path.includes("/videos")) {
          return Response.json(
            { error: { message: "not found" } },
            { status: 404 },
          );
        }
        const body = (await req.json()) as { model?: string };
        if (body.model === "gpt-4o-mini") {
          return Response.json({
            id: "chatcmpl-judge-target",
            object: "chat.completion",
            model: "gpt-4o-mini",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: JSON.stringify({
                    score: 90,
                    passed: true,
                    reason: "ok",
                  }),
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
        return Response.json({
          id: "chatcmpl-cand-gpt4o",
          object: "chat.completion",
          model: body.model ?? "gpt-4o",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "66" },
              finish_reason: "stop",
            },
          ],
          usage: {
            prompt_tokens: 10_000,
            completion_tokens: 1_000,
            total_tokens: 11_000,
            prompt_tokens_details: { cached_tokens: 8_000 },
          },
        });
      },
    });

    const dir = mkdtempSync(join(tmpdir(), "llmcheck-judge-isolation-"));
    const engine = new RelayAuditEngine({
      storeOptions: { dataDir: dir, dbPath: join(dir, "db") },
    });

    try {
      // Expensive 5x candidate target vs default 1x judge target
      engine.upsertTarget({
        name: "expensive-candidate",
        baseUrl: server.url.origin,
        apiKeyRef: "sk-local-test-only",
        protocols: ["openai-chat"],
        pricing: { multiplier: 5 },
      });
      engine.upsertTarget({
        name: "cheap-judge",
        baseUrl: server.url.origin,
        apiKeyRef: "sk-local-test-only",
        protocols: ["openai-chat"],
        defaultModel: "gpt-4o-mini",
      });

      const ts = engine.createTestSet(
        TestSetCreateInputSchema.parse({
          name: "judge-and-cache-eval",
          title: "Judge & Cache Savings Eval",
          definition: {
            defaults: {
              protocols: ["openai-chat"],
              judge: { mode: "target", targetName: "cheap-judge" },
            },
            cases: [
              {
                id: "math",
                prompt: "What is 47 + 19?",
                expectedText: "66",
                streams: [false],
                aiReview: {
                  enabled: true,
                  passScore: 70,
                  rubric: "Exact answer",
                },
              },
            ],
            standard: {
              baseRubric: "relay-production",
              rules: [
                {
                  id: "cache-savings",
                  label: "Cache savings >= 50%",
                  field: "cache.savingsPct",
                  op: "gte",
                  target: 50,
                  severity: "hard_fail",
                },
              ],
            },
          },
        }),
      );

      // Dry-run resolves defaults.judge -> cheap-judge (gpt-4o-mini at 1x, NOT o1-pro at 5x)
      const planned = await engine.plan(
        RunRequestSchema.parse({
          targetName: "expensive-candidate",
          testSetId: ts.id,
          models: ["gpt-4o"],
        }),
      );
      expect(planned.estimatedJudgeUsd).toBeGreaterThan(0);
      expect(planned.estimatedJudgeUsd!).toBeLessThan(0.01);

      // Runtime: judge must be billed at 1x ($0.045), NOT candidate's 5x ($0.225);
      // gpt-4o 80% cache hit = 40% real savings (NOT hardcoded 72%), so rule >= 50% must FAIL
      const handle = await engine.startRun(
        RunRequestSchema.parse({
          targetName: "expensive-candidate",
          testSetId: ts.id,
          models: ["gpt-4o"],
          budget: { maxUsd: 5.0 },
        }),
      );
      const summary = await handle.done;
      // C4: Judge billed at 1x ($0.045) without leaking 5x candidate multiplier into targetCostUsd!
      // Candidate gpt-4o @ 5x: (2k*$2.5 + 8k*$1.25 + 1k*$10)/1M * 5 = $0.025 * 5 = $0.125
      expect(summary.economics?.judgeCostUsd).toBe(0.045);
      expect(summary.economics?.targetCostUsd).toBe(0.125);
      expect(summary.economics?.totalEstimatedCostUsd).toBe(0.17);
      expect(summary.economics?.judgeInputTokens).toBe(100_000);
      expect(summary.economics?.judgeOutputTokens).toBe(50_000);
      expect(summary.economics?.effectiveUsdPer1MOutput).toBe(125);
      expect(summary.economics?.cacheSavingsPct).toBe(40);
      expect(summary.evaluation?.metrics["cache.savingsPct"]).toBe(40);
      expect(summary.evaluation?.verdict).toBe("fail");

      // Failed 404 multimodal probes must NOT record fixed USD charges
      const mmHandle = await engine.startRun(
        RunPlanInputSchema.parse({
          baseUrl: server.url.origin,
          apiKey: "sk-local-test-only",
          models: ["gpt-image-1"],
          protocols: ["openai-chat"],
          suites: ["multimodal"],
          multimodal: { modalities: ["image-gen", "video-gen"] },
        }),
      );
      const mmSummary = await mmHandle.done;
      expect(mmSummary.estimatedCostUsd).toBe(0);
    } finally {
      await engine.dispose();
      await server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

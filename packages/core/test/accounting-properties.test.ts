import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forAll } from "@llmcheck/spec/testing";
import { RunPlanInputSchema, UsageMetricsSchema } from "@llmcheck/spec";
import {
  extractUsageFromWires,
  getProtocolAdapter,
  getModelPricing,
  mergeUsage,
  streamFailure,
} from "@llmcheck/protocols";
import { BudgetGuard } from "../src/budget.ts";
import { RelayAuditEngine } from "../src/engine.ts";

test("Pi Gemini wire enrichment splits combined output without charging thinking twice", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pi-gemini-"));
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () =>
      Response.json({
        usageMetadata: {
          promptTokenCount: 100,
          cachedContentTokenCount: 40,
          candidatesTokenCount: 10,
          thoughtsTokenCount: 5,
          toolUsePromptTokenCount: 7,
          totalTokenCount: 122,
        },
      }),
  });
  const engine = new RelayAuditEngine({
    storeOptions: { dataDir, dbPath: join(dataDir, "test.db") },
    optionalDriverLoader: async () => ({
      complete: async () => ({}),
      createAgentSession: async ({ model }: { model: { baseUrl: string } }) => {
        let emit: (event: unknown) => void;
        return {
          session: {
            subscribe(fn: typeof emit) {
              emit = fn;
              return () => {};
            },
            async prompt() {
              const resp = await fetch(
                model.baseUrl + "/models/test:generateContent",
                {
                  method: "POST",
                  body: "{}",
                },
              );
              await resp.text();
              emit({
                type: "turn_end",
                text: "x".repeat(120),
                usage: {
                  input: 60,
                  cacheRead: 40,
                  output: 15,
                  totalTokens: 122,
                },
              });
            },
          },
        };
      },
    }),
  });
  try {
    const run = await engine.startRun(
      RunPlanInputSchema.parse({
        baseUrl: server.url.origin,
        apiKey: "test-pi-gemini",
        models: ["gemini-2.5-pro"],
        protocols: ["gemini-generate"],
        drivers: ["pi-agent"],
        suites: ["long-task"],
        longTask: { templates: ["long-output"], steps: 1 },
        budget: { maxTokens: 122, maxUsd: 1 },
      }),
    );
    const summary = await run.done;
    expect(summary).toMatchObject({
      totalInputTokens: 107,
      totalOutputTokens: 15,
    });
    const [result] = engine.getRun(summary.id)!.cases;
    const usage = {
      inputTokens: 100,
      cacheReadInputTokens: 40,
      toolInputTokens: 7,
      outputTokens: 10,
      reasoningTokens: 5,
      totalTokens: 122,
    };
    expect(result?.usage).toMatchObject(usage);
    expect(result?.metrics.steps).toMatchObject([{ usage }]);
  } finally {
    await engine.dispose();
    await server.stop(true);
    rmSync(dataDir, { recursive: true, force: true });
  }
});

function frames(...data: unknown[]) {
  return data.map((value) => ({
    data: JSON.stringify(value),
    isComment: false,
  }));
}

test("Gemini JSON, incremental SSE, wire, and repeated reconciliation charge each token once", () => {
  const protocol = "gemini-generate";
  const model = "gemini-2.5-pro";
  const price = getModelPricing(model);
  const adapter = getProtocolAdapter(protocol);
  forAll({ seed: 0x33000, trials: 120 }, (rng, i) => {
    const prompt = i ? rng.int(3, 25000) : 24000;
    const output = i ? rng.int(1, 5000) : 4000;
    const tool = i ? rng.pick([0, rng.int(1, 3000)]) : 3000;
    const thoughts = i ? rng.int(0, prompt) : 2000;
    const cached = i ? rng.pick([0, thoughts, rng.int(0, prompt)]) : 4000;
    const total = prompt + tool + output + thoughts;
    const start = {
      promptTokenCount: prompt,
      cachedContentTokenCount: cached,
      toolUsePromptTokenCount: tool,
    };
    const end = {
      candidatesTokenCount: output,
      thoughtsTokenCount: thoughts,
      totalTokenCount: total,
    };
    const candidates = [
      { index: 0, finishReason: "STOP", content: { parts: [{ text: "OK" }] } },
    ];
    const raw = JSON.stringify({
      candidates,
      usageMetadata: { ...start, ...end },
    });
    const sseFrames = frames(
      { usageMetadata: start },
      { candidates, usageMetadata: end },
    );
    const json = adapter.parseJson(200, raw, {}, { totalMs: 5 });
    const sse = adapter.parseSse({
      statusCode: 200,
      frames: sseFrames,
      utf8Corrupted: false,
      invalidJsonFrames: 0,
      abortedEarly: false,
      rawBodyText: "",
      headers: {},
      totalMs: 5,
    });
    expect(streamFailure(sse)).toBeUndefined();
    const wire = extractUsageFromWires([
      { protocol, responseBodyPreview: "", sseFrames },
    ]);
    for (const usage of [json.usage, sse.usage, wire]) {
      const abort = new AbortController();
      const guard = new BudgetGuard(
        { maxTokens: total * 2 - 1, maxUsd: 100 },
        abort,
      );
      const attempt = guard.beginAttempt(model, protocol);
      attempt.record(model, UsageMetricsSchema.parse(usage));
      expect(guard.snapshot()).toMatchObject({
        totalTokens: total,
        totalInputTokens: prompt + tool,
        totalOutputTokens: output + thoughts,
        exceeded: false,
      });
      const usd =
        ((prompt + tool - cached) * price.inputPerMillionUsd +
          cached * price.cacheReadPerMillionUsd +
          (output + thoughts) * price.outputPerMillionUsd) /
        1e6;
      expect(guard.snapshot().estimatedCostUsd).toBeCloseTo(usd, 5);
      const both = mergeUsage(usage, usage);
      attempt.reconcile(both);
      attempt.reconcile(both);
      expect(guard.snapshot().totalTokens).toBe(2 * total);
      expect(abort.signal.aborted).toBe(true);
    }
  });
});

test("Anthropic split cumulative usage always has the final total, including cache reads and writes", () => {
  forAll({ seed: 0xa113, trials: 80 }, (rng) => {
    const input = rng.int(1, 200);
    const read = rng.int(0, 500);
    const write = rng.int(0, 300);
    const output = rng.int(2, 300);
    const sseFrames = frames(
      {
        type: "message_start",
        message: {
          usage: {
            input_tokens: input,
            output_tokens: 1,
            cache_read_input_tokens: read,
            cache_creation_input_tokens: write,
          },
        },
      },
      { type: "message_delta", usage: { output_tokens: output } },
      { type: "message_stop" },
    );
    const wire = {
      protocol: "anthropic-messages",
      responseBodyPreview: "",
      sseFrames,
    };
    const repeats = rng.int(1, 4);
    expect(extractUsageFromWires(Array(repeats).fill(wire)).totalTokens).toBe(
      repeats * (input + output + read + write),
    );
  });
});

test("splitting cached reads across small requests preserves cost and trips the same budget", () => {
  for (const [model, protocol] of [
    ["gpt-4o-mini", "openai-chat"],
    ["gemini-2.5-flash", "gemini-generate"],
  ] as const) {
    const rate = getModelPricing(model).cacheReadPerMillionUsd;
    forAll({ seed: 0x51ce, trials: 42 }, (rng) => {
      const count = rng.int(16, 100);
      const expected = (count * rate) / 1_000_000;
      for (const parts of [[count], Array<number>(count).fill(1)]) {
        const guard = new BudgetGuard(
          { maxUsd: expected * 0.99, timeoutMs: 10000 },
          new AbortController(),
        );
        for (const n of parts)
          guard.record(
            model,
            { inputTokens: n, cacheReadInputTokens: n },
            protocol,
          );
        expect(guard.snapshot().estimatedCostUsd).toBeCloseTo(expected, 12);
        expect(guard.isExceeded()).toBe(true);
      }
    });
  }
});

test("step deltas and cumulative wire receipts commute, including repeated snapshots and paid retries", () => {
  const model = "gpt-4o";
  const rates = getModelPricing(model);
  forAll({ seed: 0x51e9, trials: 64 }, (rng, trial) => {
    const steps = Array.from({ length: trial ? rng.int(1, 6) : 1 }, () => ({
      inputTokens: trial ? rng.int(1, 120) : 100,
      outputTokens: trial ? rng.int(1, 24) : 20,
    }));
    const total = steps.reduce(
      (sum, step) => sum + step.inputTokens + step.outputTokens,
      0,
    );
    const guard = new BudgetGuard(
      { maxTokens: total, maxUsd: 100 },
      new AbortController(),
    );
    for (let retry = 0; retry <= 1; retry++) {
      const attempt = guard.beginAttempt(model, "openai-responses");
      let inputTokens = 0,
        outputTokens = 0;
      for (const step of steps) {
        inputTokens += step.inputTokens;
        outputTokens += step.outputTokens;
        const snapshot = { inputTokens, outputTokens };
        const wireFirst = trial === 0 || rng.bool();
        if (wireFirst) attempt.reconcile(snapshot);
        attempt.record(model, step);
        attempt.reconcile(snapshot);
        attempt.reconcile(snapshot);
        expect(guard.snapshot().totalTokens).toBe(
          retry * total + inputTokens + outputTokens,
        );
        expect(guard.isExceeded()).toBe(retry > 0);
      }
      const cost =
        (inputTokens * rates.inputPerMillionUsd +
          outputTokens * rates.outputPerMillionUsd) /
        1e6;
      expect(guard.snapshot().estimatedCostUsd).toBeCloseTo(
        (retry + 1) * cost,
        10,
      );
    }
  });
});

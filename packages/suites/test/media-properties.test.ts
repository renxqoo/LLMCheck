import { expect, spyOn, test } from "bun:test";
import * as protocols from "@llmcheck/protocols";
import {
  ALL_PROTOCOLS,
  RunPlanInputSchema,
  type UsageMetrics,
  type WireExchange,
} from "@llmcheck/spec";
import { buildPlannedRun, buildSuiteCases } from "../src/index.ts";
import { suiteContext, sampleWire } from "./context.ts";

const plan = RunPlanInputSchema.parse({
  models: ["fixture"],
  suites: ["multimodal"],
  multimodal: { modalities: ["image-edit", "image-gen", "video-gen"] },
});
const cases = buildSuiteCases(plan);

test("media estimates match successful outputs without usage; rejected jobs do not spend the fallback cost", async () => {
  const context = suiteContext();
  const usage: UsageMetrics[] = [];
  const ctx = {
    ...context,
    plan,
    recordUsage: (_: string, u: UsageMetrics) => usage.push(u),
  };
  using edit = spyOn(protocols, "callImageEdit");
  using image = spyOn(protocols, "callImageGeneration");
  using video = spyOn(protocols, "callVideoGenerationAsync");
  for (const statusCode of [401, 403, 500, 200]) {
    const response = {
      statusCode,
      latencyMs: 1,
      bytes:
        statusCode === 200 ? protocols.createTestPngBytes(64, 64) : undefined,
    };
    edit.mockResolvedValue(response);
    image.mockResolvedValue(response);
    video.mockResolvedValue({
      ...response,
      pollCount: 0,
      bytes: statusCode === 200 ? protocols.createTestMp4Bytes() : undefined,
    });
    usage.length = 0;
    for (const c of cases)
      await c.run({ ...ctx, model: c.model, protocol: c.protocol });
    expect(usage.map((x) => x.estimatedCostUsd)).toEqual(
      statusCode === 200 ? [0.04, 0.04, 0.2] : [],
    );
  }
  const estimate = buildPlannedRun("fixture", plan);
  expect(estimate.cases.map((c) => c.estimatedUsd)).toEqual([0.04, 0.04, 0.2]);
  expect(estimate.estimatedTotalUsd).toBe(0.28);
});

test("a failed download keeps the estimate for a generated image or a completed video job", async () => {
  const usage: UsageMetrics[] = [];
  const ctx = {
    ...suiteContext(),
    plan,
    recordUsage: (_: string, u: UsageMetrics) => usage.push(u),
  };
  using edit = spyOn(protocols, "callImageEdit");
  using image = spyOn(protocols, "callImageGeneration");
  using video = spyOn(protocols, "callVideoGenerationAsync");
  for (const statusCode of [200, 503]) {
    const failedDownload = {
      statusCode,
      latencyMs: 1,
      error: "Download failed (503)",
    };
    for (const finalStatus of [
      "completed",
      "succeeded",
      "failed",
      "cancelled",
      "timeout",
    ]) {
      const generated =
        finalStatus === "completed" || finalStatus === "succeeded";
      const imageResult = {
        ...failedDownload,
        imageUrl: generated ? "https://fixture.invalid/sample.png" : undefined,
      };
      image.mockResolvedValue(imageResult);
      edit.mockResolvedValue(imageResult);
      video.mockResolvedValue({ ...failedDownload, finalStatus, pollCount: 1 });
      usage.length = 0;
      for (const c of cases) {
        const outcome = await c.run({
          ...ctx,
          model: c.model,
          protocol: c.protocol,
        });
        expect(outcome.status).not.toBe("passed");
      }
      expect(usage.map((u) => u.estimatedCostUsd)).toEqual(
        generated ? [0.04, 0.04, 0.2] : [],
      );
    }
  }
});

test("vision verification requires a leading YES even when the explanation mentions a blue cube", async () => {
  const ctx = suiteContext();
  const visionPlan = RunPlanInputSchema.parse({
    models: ["fixture"],
    suites: ["multimodal"],
    multimodal: { modalities: ["image-gen"], verifyWithVision: true },
  });
  const probe = buildSuiteCases(visionPlan)[0]!;
  using _image = spyOn(protocols, "callImageGeneration").mockResolvedValue({
    statusCode: 200,
    latencyMs: 1,
    bytes: protocols.createTestPngBytes(64, 64),
  });
  using raw = spyOn(protocols, "executeRawProtocolRequest");
  for (const [content, expected] of [
    ["NO, the image does not show a blue cube.", false],
    ["A blue cube would be required for YES.", false],
    ["Yesterday I saw a blue cube.", false],
    ["YES", true],
    ["  Yes, a blue cube.", true],
  ] as const) {
    raw.mockResolvedValue(
      protocols.parseOpenAiChatJson(
        200,
        JSON.stringify({
          choices: [{ message: { content }, finish_reason: "stop" }],
        }),
        {},
        { totalMs: 1 },
      ),
    );
    const result = await probe.run({
      ...ctx,
      plan: visionPlan,
      model: probe.model,
    });
    expect(result.metrics?.visionRoundtripOk).toBe(expected);
    expect(
      result.assertions.find((a) => a.id === "image_vlm_roundtrip")?.passed,
    ).toBe(expected);
  }
});

test("each media input stays on the selected protocol and unsupported audio sends no request", async () => {
  const ctx = suiteContext();
  using raw = spyOn(protocols, "executeRawProtocolRequest").mockResolvedValue(
    protocols.parseOpenAiChatJson(401, "{}", {}, { totalMs: 1 }),
  );
  for (const protocol of ALL_PROTOCOLS) {
    const inputPlan = RunPlanInputSchema.parse({
      models: ["m"],
      protocols: [protocol],
      suites: ["multimodal"],
      multimodal: {
        modalities: [
          "image-vision",
          "multi-image-vision",
          "document-pdf",
          "audio-input",
        ],
      },
    });
    const inputs = buildSuiteCases(inputPlan);
    expect(inputs).toHaveLength(4);
    for (const c of inputs) {
      expect(c.protocol).toBe(protocol);
      raw.mockClear();
      const outcome = await c.run({
        ...ctx,
        plan: inputPlan,
        model: c.model,
        protocol: c.protocol,
      });
      if (
        protocol === "anthropic-messages" &&
        c.caseId.endsWith(".audio_input")
      ) {
        expect(outcome.status).toBe("skipped");
        expect(raw).not.toHaveBeenCalled();
      } else {
        expect(raw.mock.calls.map(([, , req]) => req.protocol)).toEqual([
          protocol,
        ]);
      }
    }
  }
});

test("reported media tokens take precedence over a flat estimate, independent of previous attempts", async () => {
  const ctx = suiteContext();
  const usage: UsageMetrics[] = [];
  const wires: WireExchange[] = [];
  const observed = {
    ...sampleWire(),
    responseBodyPreview: JSON.stringify({
      usage: { input_tokens: 2, output_tokens: 30 },
    }),
  };
  using _image = spyOn(protocols, "callImageGeneration").mockImplementation(
    async () => {
      if (!wires.length) wires.push(observed);
      return {
        statusCode: 200,
        latencyMs: 1,
        bytes: protocols.createTestPngBytes(64, 64),
      };
    },
  );
  for (let i = 0; i < 2; i++)
    await cases[1]!.run({
      ...ctx,
      plan,
      getWireExchanges: () => wires,
      recordUsage: (_, u) => usage.push(u),
    });
  expect(usage).toHaveLength(2);
  expect(usage[0]).toMatchObject({ inputTokens: 2, outputTokens: 30 });
  expect(usage[0]?.estimatedCostUsd).toBeUndefined();
  expect(usage[1]?.estimatedCostUsd).toBe(0.04);
});

test("a polling deadline bounds both the interval and a pending response body", async () => {
  let hits = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      hits++;
      if (new URL(req.url).pathname === "/slow")
        return new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode("{"));
              const timer = setTimeout(() => {
                c.enqueue(new TextEncoder().encode("}"));
                c.close();
              }, 300);
              req.signal.addEventListener("abort", () => clearTimeout(timer), {
                once: true,
              });
            },
          }),
        );
      return Response.json({});
    },
  });
  const poll = (
    path: string,
    interval: number,
    timeout: number,
    signal?: AbortSignal,
  ) =>
    protocols.pollAsyncJob({
      pollUrl: server.url.origin + path,
      headers: {},
      initialState: false,
      isDone: (s) => s,
      parseState: () => ({ ok: true, state: true }),
      startedAtMs: performance.now(),
      pollIntervalMs: interval,
      pollTimeoutMs: timeout,
      signal,
      timeoutError: "deadline",
      httpError: String,
      invalidJsonError: "syntax",
    });
  try {
    expect(await poll("/ok", 50, 5)).toMatchObject({
      ok: false,
      statusCode: 504,
      pollCount: 0,
    });
    expect(hits).toBe(0);
    expect(await poll("/slow", 1, 80)).toMatchObject({
      ok: false,
      statusCode: 504,
      pollCount: 1,
    });
    expect(await poll("/ok", 1, 200, AbortSignal.abort())).toMatchObject({
      ok: false,
      statusCode: 499,
      pollCount: 0,
    });
    expect(await poll("/ok", 1, 500)).toEqual({
      ok: true,
      pollCount: 1,
      state: true,
    });
  } finally {
    await server.stop(true);
  }
});

test("the case timeout reaches off-chat endpoints and realtime sessions", async () => {
  const ctx = suiteContext();
  const plan = RunPlanInputSchema.parse({
    models: ["m"],
    suites: ["multimodal", "embeddings"],
    multimodal: { modalities: ["audio-realtime", "image-gen"] },
  });
  using ws = spyOn(protocols, "callRealtimeWebSocketProbe").mockResolvedValue({
    connected: true,
    messagesReceived: 1,
    eventTypes: ["ok"],
  });
  using image = spyOn(protocols, "callImageGeneration").mockResolvedValue({
    statusCode: 401,
    latencyMs: 0,
  });
  using emb = spyOn(protocols, "callEmbeddings").mockResolvedValue({
    statusCode: 401,
    ok: false,
    vectors: [],
    indices: [],
    usage: {},
    rawBodyText: "",
    latencyMs: 1,
  });
  for (const c of buildSuiteCases(plan))
    await c.run({ ...ctx, plan, timeoutMs: 5 });
  await Bun.sleep(25);
  expect(ws.mock.calls[0]?.[0]?.timeoutMs).toBe(5);
  expect(image.mock.calls[0]?.[0]?.signal?.aborted).toBe(true);
  expect(emb.mock.calls[0]?.[0]?.signal?.aborted).toBe(true);
  expect(ctx.signal.aborted).toBe(false);
});

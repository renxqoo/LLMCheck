import { expect, spyOn, test } from "bun:test";
import * as protocols from "@llmcheck/protocols";
import {
  ALL_PROTOCOLS,
  RunPlanInputSchema,
  type WireExchange,
} from "@llmcheck/spec";
import { buildSuiteCases, buildSdkDeepCompatCase } from "../src/index.ts";
import { buildStructuredOutputDeepCase } from "../src/protocol/structured-output.ts";
import { suiteContext, sampleWire } from "./context.ts";

test("HTTP 200 without an answer cannot satisfy a required scenario", async () => {
  const ctx = suiteContext();
  const plan = RunPlanInputSchema.parse({
    models: ["fixture"],
    protocols: ALL_PROTOCOLS,
    scenarios: { cases: [{ id: "q", prompt: "Answer", required: true }] },
  });
  using execute = spyOn(ctx.driverRegistry.get("raw"), "executePrompt");
  for (const c of buildSuiteCases(plan)) {
    const adapter = protocols.getProtocolAdapter(c.protocol);
    const empty = adapter.parseJson(200, "{}", {}, { totalMs: 1 });
    for (const text of ["", "   ", "answer"]) {
      execute.mockResolvedValue({
        ...empty,
        text,
        ...(text
          ? {
              ok: true,
              finishReason: "stop",
              rawFinishReason: "completed",
            }
          : {}),
      });
      const outcome = await c.run({ ...ctx, plan, protocol: c.protocol });
      expect(outcome.status).toBe(text.trim() ? "passed" : "failed");
    }
  }
});

test("structured output is a checked scenario objective even without a separate rule", async () => {
  const ctx = suiteContext();
  const plan = RunPlanInputSchema.parse({
    models: ["fixture"],
    scenarios: {
      cases: [
        {
          id: "q",
          prompt: "Answer",
          responseJsonSchema: {
            name: "tags",
            schema: { type: "array", items: { type: "string" } },
          },
        },
      ],
    },
  });
  const c = buildSuiteCases(plan)[0]!;
  using execute = spyOn(ctx.driverRegistry.get("raw"), "executePrompt");
  for (const text of ['["ok"]', "[false]", "{}", "not-json"]) {
    execute.mockResolvedValue(
      protocols.parseOpenAiChatJson(
        200,
        JSON.stringify({
          choices: [{ message: { content: text }, finish_reason: "stop" }],
        }),
        {},
        { totalMs: 1 },
      ),
    );
    const outcome = await c.run({ ...ctx, plan });
    expect(outcome.metrics?.compareOnly).toBe(false);
    expect(outcome.status).toBe(text === '["ok"]' ? "passed" : "failed");
  }
});

test("SDK probes check the declared tool and schema, including array items and unknown fields", async () => {
  const ctx = suiteContext();
  const driver = "openai-sdk";
  const probe = buildSdkDeepCompatCase({
    protocol: ctx.protocol,
    driver,
    model: ctx.model,
  });
  const wires: WireExchange[] = [];
  const wire = {
    ...sampleWire(),
    sseStats: {
      isEventStream: true,
      hasDoneSentinel: true,
      frameCount: 2,
      commentCount: 0,
      utf8ReplacementCount: 0,
      invalidJsonFrames: 0,
      stallCount: 0,
      totalStallMs: 0,
      abortedByClient: false,
      abortedMidStream: false,
    },
  };
  const valid = { status: "ok", score: 99, tags: ["pass"] };
  using execute = spyOn(ctx.driverRegistry.get(driver), "executePrompt");
  for (const invalid of ["name", "args", "tags", "extra", "none"]) {
    execute.mockImplementation(async (_, req) => {
      if (req.stream) wires.push(wire);
      const payload =
        invalid === "tags"
          ? { ...valid, tags: [false] }
          : invalid === "extra"
            ? { ...valid, more: "oops" }
            : valid;
      const message = req.tools
        ? {
            tool_calls: [
              {
                id: "id",
                function: {
                  name: invalid === "name" ? "unknown" : "get_weather",
                  arguments: JSON.stringify({
                    city: invalid === "args" ? 7 : "Tokyo",
                  }),
                },
              },
            ],
          }
        : { content: req.stream ? "hello" : JSON.stringify(payload) };
      return protocols.parseOpenAiChatJson(
        200,
        JSON.stringify({
          choices: [
            { message, finish_reason: req.tools ? "tool_calls" : "stop" },
          ],
        }),
        {},
        { totalMs: 1 },
      );
    });
    const result = await probe.run({
      ...ctx,
      driverId: driver,
      getWireExchanges: () => wires,
    });
    expect(result.assertions.filter((a) => !a.passed).map((a) => a.id)).toEqual(
      invalid === "none"
        ? []
        : [
            invalid === "name" || invalid === "args"
              ? "sdk_stream_tools_ok"
              : "sdk_structured_output_ok",
          ],
    );
  }
});

test("deep schema validation requires a complete stream and recursively checks additional properties", async () => {
  const ctx = suiteContext();
  const probe = buildStructuredOutputDeepCase(ctx);
  using raw = spyOn(protocols, "executeRawProtocolRequest");
  for (const invalid of ["terminal", "extra", "enum", "empty-checks", "none"]) {
    const content = JSON.stringify({
      severity: invalid === "enum" ? ["low"] : "low",
      note: null,
      metadata: {
        region: "us",
        retries: 2,
        ...(invalid === "extra" ? { unknown: 1 } : {}),
      },
      checks: invalid === "empty-checks" ? [] : [{ id: "tls", passed: true }],
    });
    raw.mockResolvedValue(
      protocols.parseOpenAiChatSse({
        frames: [
          {
            data: JSON.stringify({
              choices: [{ delta: { content }, finish_reason: "stop" }],
            }),
            isComment: false,
          },
        ],
        hasDoneSentinel: invalid !== "terminal",
        statusCode: 200,
        headers: {},
        totalMs: 1,
        invalidJsonFrames: 0,
        utf8Corrupted: false,
        abortedEarly: false,
        rawBodyText: "",
      }),
    );
    const result = await probe.run(ctx);
    expect(result.status).toBe(invalid === "none" ? "passed" : "failed");
  }
});

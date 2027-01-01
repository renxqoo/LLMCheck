import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CaseResultSchema,
  RunPlanInputSchema,
  RunRequestSchema,
} from "@llmcheck/spec";
import {
  RelayAuditEngine,
  exportRunReport,
  compatibilityTables,
} from "../src/index.ts";

async function fixture(fn: (engine: RelayAuditEngine) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "rp-matrix-"));
  const engine = new RelayAuditEngine({
    storeOptions: { dataDir: dir, dbPath: join(dir, "test.db") },
  });
  try {
    await fn(engine);
  } finally {
    await engine.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
}
test("the GPT example schedules four protocols, separate thinking controls and exactly one Pi chain per model", async () => {
  const config = Bun.YAML.parse(
    await Bun.file(
      join(import.meta.dir, "../../../examples/gpt6-compat.yaml"),
    ).text(),
  );
  await fixture(async (engine) => {
    const plan = await engine.plan(RunPlanInputSchema.parse(config));
    expect(plan.cases).toHaveLength(216);
    expect(new Set(plan.cases.map((c) => c.caseId)).size).toBe(216);
    const pi = plan.cases.filter((c) => c.driver === "pi-agent");
    expect(pi).toHaveLength(8);
    expect(
      pi.every(
        (c) => c.protocol === "openai-responses" && c.suiteId === "long-task",
      ),
    ).toBe(true);
  });
});
test("a disabled request is distinct from a missing option on all four upstream protocols", async () => {
  const bodies: Record<string, unknown[]> = {};
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const obj = (await req.json()) as Record<string, unknown>;
      const gemini = path.endsWith(":generateContent");
      const isChat = path.endsWith("/chat/completions");
      const isResponses = path.endsWith("/responses");
      const value = gemini
        ? (obj.generationConfig as Record<string, unknown>).thinkingConfig
        : isChat
          ? obj.reasoning_effort
          : isResponses
            ? obj.reasoning
            : obj.thinking;
      (bodies[path] ??= []).push(value ?? null);
      return Response.json(
        gemini
          ? {
              candidates: [
                {
                  content: { role: "model", parts: [{ text: "OK" }] },
                  finishReason: "STOP",
                },
              ],
            }
          : isChat
            ? {
                choices: [
                  {
                    message: { role: "assistant", content: "OK" },
                    finish_reason: "stop",
                  },
                ],
                usage: { completion_tokens_details: { reasoning_tokens: 7 } },
              }
            : isResponses
              ? {
                  status: "completed",
                  output: [
                    {
                      type: "message",
                      content: [{ type: "output_text", text: "OK" }],
                    },
                  ],
                }
              : {
                  type: "message",
                  content: [{ type: "text", text: "OK" }],
                  stop_reason: "end_turn",
                },
      );
    },
  });
  try {
    await fixture(async (engine) => {
      const plan = RunPlanInputSchema.parse({
        models: ["demo"],
        baseUrl: server.url.origin,
        apiKey: "fixture-value",
        protocols: [
          "openai-chat",
          "openai-responses",
          "anthropic-messages",
          "gemini-generate",
        ],
        drivers: ["raw"],
        concurrency: 1,
        thinking: { budgetTokens: 1024, highEffort: "medium" },
        scenarios: {
          cases: [
            {
              id: "check",
              prompt: "respond OK",
              expectedText: "OK",
              thinkingModes: ["default", "enabled", "disabled"],
            },
          ],
        },
      });
      const h = await engine.startRun(plan);
      await h.done;
      expect(bodies["/v1/chat/completions"]).toEqual([null, "medium", "none"]);
      expect(bodies["/v1/responses"]).toEqual([
        null,
        { effort: "medium", summary: "auto" },
        { effort: "none" },
      ]);
      expect(bodies["/v1/messages"]).toEqual([
        null,
        { type: "enabled", budget_tokens: 1024 },
        { type: "disabled" },
      ]);
      expect(bodies["/v1beta/models/demo:generateContent"]).toEqual([
        null,
        { thinkingBudget: 1024, includeThoughts: true },
        { thinkingBudget: 0, includeThoughts: false },
      ]);
      const r = engine.getRun(h.runId)!;
      expect(r.cases).toHaveLength(12);
      expect(r.cases.filter((c) => c.status === "failed")).toEqual([]);
      const off = r.cases.find(
        (c) =>
          c.caseId.includes("openai-chat") && c.caseId.endsWith(".disabled"),
      );
      expect(off?.metrics?.reasoningTokensByTurn).toEqual([7]);
      expect(off?.metrics?.thinkingConflict).toBe(true);
      expect(off?.status).toBe("warning");
      expect(off?.metrics?.stepsExecuted).toBe(1);
      const markdown = exportRunReport(engine, r, "md").content;
      expect(markdown).toContain(
        "| check · raw · json · disabled | 0/1 (1 warning) | 1/1 | 1/1 | 1/1 |",
      );
      expect(exportRunReport(engine, r, "html").content).toContain(
        "0/1 (1 warning)",
      );
    });
  } finally {
    await server.stop(true);
  }
});

test("Gemini can forward the second generated tool result without reusing the first lookup value", async () => {
  const history: unknown[][] = [];
  const choices: unknown[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const { contents, toolConfig } = (await req.json()) as {
        toolConfig: unknown;
        contents: {
          parts: { functionResponse?: { response: Record<string, string> } }[];
        }[];
      };
      choices.push(toolConfig);
      const outputs = contents.flatMap((item) =>
        item.parts.flatMap((p) =>
          p.functionResponse ? [p.functionResponse.response] : [],
        ),
      );
      history.push(outputs);
      const part =
        outputs.length === 2
          ? { text: outputs[1]?.ticket }
          : {
              functionCall: {
                name: "lookup",
                args: { id: outputs[0]?.next ?? "first" },
              },
            };
      return Response.json({
        candidates: [
          { content: { role: "model", parts: [part] }, finishReason: "STOP" },
        ],
      });
    },
  });
  try {
    await fixture(async (engine) => {
      const plan = RunPlanInputSchema.parse({
        models: ["demo"],
        baseUrl: server.url.origin,
        apiKey: "fixture-value",
        protocols: ["gemini-generate"],
        scenarios: {
          tools: [
            {
              name: "lookup",
              description: "Fetch ticket",
              parameters: {
                type: "object",
                properties: { id: { type: "string" } },
              },
            },
          ],
          cases: [
            {
              id: "forward",
              toolChoice: "named",
              prompt: "look up first",
              calls: [
                {
                  name: "lookup",
                  arguments: { id: "first" },
                  output: '{"next":"P{{code}}"}',
                },
                {
                  name: "lookup",
                  arguments: { id: "P{{code}}" },
                  output: '{"ticket":"V{{receipt}}"}',
                },
              ],
              expectedText: "V{{receipt}}",
            },
          ],
        },
      });
      const run = await engine.startRun(plan);
      await run.done;
      expect(history).toHaveLength(3);
      expect(choices).toEqual([
        {
          functionCallingConfig: {
            mode: "ANY",
            allowedFunctionNames: ["lookup"],
          },
        },
        {
          functionCallingConfig: {
            mode: "ANY",
            allowedFunctionNames: ["lookup"],
          },
        },
        { functionCallingConfig: { mode: "NONE" } },
      ]);
      expect(history[1]).toEqual([{ next: expect.stringMatching(/^P\d{6}$/) }]);
      expect(history[2]).toEqual([
        history[1]?.[0],
        { ticket: expect.stringMatching(/^V\d{6}$/) },
      ]);
      const detail = engine.getRun(run.runId)!;
      expect(detail.casePassed).toBe(1);
      expect(detail.cases[0]?.metrics?.toolsExecuted).toBe(2);
    });
  } finally {
    await server.stop(true);
  }
});

test("Messages rejects a missing tool ID before transmitting a fabricated result", async () => {
  let attempts = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      attempts++;
      return Response.json({
        type: "message",
        content: [{ type: "tool_use", name: "lookup", input: { id: "A" } }],
        stop_reason: "tool_use",
      });
    },
  });
  try {
    await fixture(async (engine) => {
      const plan = RunPlanInputSchema.parse({
        models: ["demo"],
        baseUrl: server.url.origin,
        apiKey: "fixture-value",
        protocols: ["anthropic-messages"],
        scenarios: {
          tools: [
            {
              name: "lookup",
              description: "Fetch ticket",
              parameters: { type: "object" },
            },
          ],
          cases: [
            {
              id: "bad",
              prompt: "get A",
              calls: [
                { name: "lookup", arguments: { id: "A" }, output: "ticket" },
              ],
              expectedText: "ticket",
            },
          ],
        },
      });
      const run = await engine.startRun(plan);
      await run.done;
      expect(attempts).toBe(1);
      const detail = engine.getRun(run.runId)!;
      expect(detail.caseFailed).toBe(1);
      expect(detail.cases[0]?.assertions[0]?.message).toBe(
        "Missing or repeated tool call ID",
      );
    });
  } finally {
    await server.stop(true);
  }
});

test("an upstream error after the expected answer is reported as an embedded stream error even on HTTP 200", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const { model } = (await req.json()) as { model: string };
      const end =
        model === "ok"
          ? "[DONE]"
          : JSON.stringify({ error: { code: "upstream_error" } });
      const chunk = JSON.stringify({
        choices: [
          { index: 0, delta: { content: "OK" }, finish_reason: "stop" },
        ],
      });
      return new Response("data: " + chunk + "\n\ndata: " + end + "\n\n", {
        headers: { "Content-Type": "text/event-stream" },
      });
    },
  });
  try {
    await fixture(async (engine) => {
      const h = await engine.startRun(
        RunPlanInputSchema.parse({
          models: ["ok", "broken"],
          baseUrl: server.url.origin,
          apiKey: "fixture-value",
          protocols: ["openai-chat"],
          drivers: ["raw"],
          scenarios: {
            cases: [
              {
                id: "end",
                prompt: "respond OK",
                expectedText: "OK",
                streams: [true],
              },
            ],
          },
        }),
      );
      await h.done;
      const detail = engine.getRun(h.runId)!;
      expect(detail.cases.find((c) => c.model === "ok")?.status).toBe("passed");
      const failed = detail.cases.find((c) => c.model === "broken")!;
      expect(failed.status).toBe("failed");
      expect(failed.assertions[0]?.message).toContain("upstream_error");
      expect(failed.diagnostics?.[0]).toMatchObject({
        category: "HTTP_200_FAKE_ALIVE",
        statusCode: 200,
        linkedWireId: failed.wireIds[0],
      });
      const md = exportRunReport(engine, detail, "md").content;
      expect(md).toContain("| ok | 1 | 0 | 0 | 0 |");
      expect(md).toContain("| broken | 0 | 0 | 1 | 0 |");
    });
  } finally {
    await server.stop(true);
  }
});

test("multi-agent plan assigns each selected SDK exactly once to its native protocol and never substitutes Pi", async () => {
  const config = Bun.YAML.parse(
    await Bun.file(
      join(import.meta.dir, "../../../examples/agents-30.yaml"),
    ).text(),
  ) as Record<string, unknown>;
  await fixture(async (engine) => {
    const p = await engine.plan(RunPlanInputSchema.parse(config));
    expect(p.cases.map((c) => c.driver + ":" + c.protocol).sort()).toEqual([
      "claude-agent-sdk:anthropic-messages",
      "codex-sdk:openai-responses",
      "pi-agent:openai-responses",
    ]);
    const one = await engine.plan(
      RunPlanInputSchema.parse({
        ...config,
        drivers: ["claude-agent-sdk"],
        protocols: ["anthropic-messages"],
      }),
    );
    expect(one.cases.map((c) => c.driver)).toEqual(["claude-agent-sdk"]);
    for (const patch of [
      { protocols: ["openai-responses"] },
      { drivers: ["raw"] },
      { drivers: ["pi-agent", "pi-agent"] },
      { longTask: { templates: ["cursor-chain"], steps: 101 } },
    ]) {
      expect(
        RunPlanInputSchema.safeParse({ ...config, ...patch }).success,
      ).toBe(false);
    }
  });
});

test("stream scenario timing excludes initial heartbeat and retains measurable decode speed", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      const bytes = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        async start(c) {
          c.enqueue(bytes.encode(": connected\n\n"));
          await Bun.sleep(35);
          c.enqueue(
            bytes.encode(
              'data: {"choices":[{"index":0,"delta":{"content":"O"}}]}\n\n',
            ),
          );
          await Bun.sleep(20);
          c.enqueue(
            bytes.encode(
              'data: {"choices":[{"index":0,"delta":{"content":"K"},"finish_reason":"stop"}],"usage":{"completion_tokens":2}}\n\ndata: [DONE]\n\n',
            ),
          );
          c.close();
        },
      });
      return new Response(stream, {
        headers: { "Content-Type": "text/event-stream" },
      });
    },
  });
  try {
    await fixture(async (engine) => {
      const h = await engine.startRun(
        RunPlanInputSchema.parse({
          baseUrl: server.url.origin,
          models: ["m"],
          protocols: ["openai-chat"],
          scenarios: {
            cases: [
              { id: "ping", streams: [true], prompt: "OK", expectedText: "OK" },
            ],
          },
        }),
      );
      await h.done;
      const c = engine.getRun(h.runId)!.cases[0]!;
      expect(c.status).toBe("passed");
      expect(c.ttftMs).toBeGreaterThanOrEqual(25);
      for (const wire of engine.getWireExchanges(h.runId)) {
        expect(wire.timings.ttftMs).toBeGreaterThanOrEqual(25);
      }
      expect(c.waterfall?.decodeTps).toBeGreaterThan(0);
    });
  } finally {
    await server.stop(true);
  }
});

test("Messages plans accept short adaptive limits and reject manual thinking over the same limit", async () => {
  const plan = {
    models: ["claude-opus-5-6"],
    protocols: ["anthropic-messages"],
    modelParams: { maxTokens: 512 },
    scenarios: {
      cases: [
        {
          id: "adaptive",
          prompt: "say OK",
          expectedText: "OK",
          thinkingModes: ["enabled"],
        },
      ],
    },
  };
  const bodies: Record<string, unknown>[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      bodies.push((await req.json()) as Record<string, unknown>);
      return Response.json({
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: "OK" }],
        stop_reason: "end_turn",
      });
    },
  });
  try {
    await fixture(async (engine) => {
      const run = await engine.startRun(
        RunPlanInputSchema.parse({
          ...plan,
          baseUrl: server.url.origin,
          apiKey: "fixture",
        }),
      );
      await run.done;
      expect(engine.getRun(run.runId)?.casePassed).toBe(1);
      expect(bodies[0]?.max_tokens).toBe(512);
      expect(bodies[0]?.thinking).toEqual({ type: "adaptive" });
      expect(
        RunPlanInputSchema.safeParse({ ...plan, models: ["claude-opus-4-6"] })
          .success,
      ).toBe(false);
    });
  } finally {
    await server.stop(true);
  }
});

test("SDK compatibility checks each Chat terminal marker and rejects filtered answers", async () => {
  const failures: Record<string, string[]> = {
    ok: [],
    "delayed-eof": [],
    "bad-text": ["sdk_stream_ok"],
    "bad-tool": ["sdk_stream_tools_ok"],
    filtered: [
      "sdk_stream_ok",
      "sdk_stream_tools_ok",
      "sdk_structured_output_ok",
    ],
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const { model, tools, stream } = (await req.json()) as {
        model: string;
        tools?: unknown[];
        stream: boolean;
      };
      // Even a plausible partial answer cannot satisfy a task after refusal.
      const refusal = model === "filtered" ? "不能执行" : null;
      if (!stream) {
        const content = JSON.stringify({
          status: "ok",
          score: 99,
          tags: ["probe"],
        });
        return Response.json({
          choices: [
            {
              message: { role: "assistant", content, refusal },
              finish_reason: "stop",
            },
          ],
        });
      }
      const tool = {
        index: 0,
        id: "call-1",
        type: "function",
        function: { name: "get_weather", arguments: '{"city":"Tokyo"}' },
      };
      const delta = tools
        ? { tool_calls: [tool] }
        : { content: "中转接口流式测试通过🚀" };
      const choice = {
        index: 0,
        delta: { ...delta, refusal },
        finish_reason: tools ? "tool_calls" : "stop",
      };
      const missing = model === (tools ? "bad-tool" : "bad-text");
      const text =
        "data: " +
        JSON.stringify({ choices: [choice] }) +
        "\n\n" +
        (missing ? "" : "data: [DONE]\n\n");
      const body =
        model === "delayed-eof"
          ? new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode(text));
              },
            })
          : text;
      return new Response(body, {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  try {
    await fixture(async (engine) => {
      const run = await engine.startRun(
        RunRequestSchema.parse({
          baseUrl: server.url.origin,
          apiKey: "fixture",
          models: Object.keys(failures),
          protocols: ["openai-chat"],
          drivers: ["openai-sdk"],
          testSet: {
            probes: [
              { id: "sdk", suite: "protocol", includeCases: [".sdk_deep"] },
            ],
          },
        }),
      );
      await run.done;
      const { cases } = engine.getRun(run.runId)!;
      expect(cases).toHaveLength(Object.keys(failures).length);
      for (const c of cases) {
        const failed = c.assertions.filter((a) => !a.passed);
        expect(failed.map((a) => a.id)).toEqual(failures[c.model]!);
        for (const failure of failed)
          expect(failure.message).toContain(
            c.model === "filtered" ? "refused" : "[DONE]",
          );
        expect(c.status).toBe(failures[c.model]!.length ? "failed" : "passed");
      }
    });
  } finally {
    await server.stop(true);
  }
});

test("an explicit refusal fails answer checks without reporting fake-alive or a broken stream", async () => {
  const refusal = "不能执行";
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const { stream } = (await req.json()) as { stream: boolean };
      const chat = new URL(req.url).pathname.endsWith("/chat/completions");
      const response = {
        status: "completed",
        output: [{ type: "message", content: [{ type: "refusal", refusal }] }],
      };
      const choice = {
        finish_reason: "stop",
        [stream ? "delta" : "message"]: { refusal },
      };
      if (!stream)
        return Response.json(chat ? { choices: [choice] } : response);
      const events = chat
        ? [{ choices: [choice] }, "[DONE]"]
        : [
            { type: "response.created" },
            { type: "response.refusal.delta", delta: refusal },
            { type: "response.completed", response },
          ];
      return new Response(
        events
          .map(
            (e) =>
              "data: " +
              (typeof e === "string" ? e : JSON.stringify(e)) +
              "\n\n",
          )
          .join(""),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  try {
    await fixture(async (engine) => {
      const handle = await engine.startRun(
        RunRequestSchema.parse({
          baseUrl: server.url.origin,
          apiKey: "fixture",
          models: ["example"],
          protocols: ["openai-chat", "openai-responses"],
          drivers: ["openai-sdk"],
          testSet: {
            cases: [{ id: "answer", prompt: "Say OK", streams: [true, false] }],
            probes: [
              {
                id: "p",
                suite: "protocol",
                includeCases: [".basic", ".streaming"],
              },
            ],
          },
        }),
      );
      await handle.done;
      const { cases } = engine.getRun(handle.runId)!;
      expect(cases).toHaveLength(8);
      for (const c of cases) {
        expect(c.status).toBe("failed");
        expect(c.diagnostics).toEqual([]);
        expect(
          c.assertions.some((a) => !a.passed && a.message.includes("refused")),
        ).toBe(true);
      }
    });
  } finally {
    await server.stop(true);
  }
});

test("usage reconciliation fails when a plausible terminal Gemini total hides an invalid intermediate frame", async () => {
  const usageMetadata = {
    promptTokenCount: 24,
    candidatesTokenCount: 4,
    totalTokenCount: 28,
  };
  const final = {
    candidates: [
      { content: { parts: [{ text: "OK" }] }, finishReason: "STOP" },
    ],
    usageMetadata,
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      if (!new URL(req.url).pathname.endsWith(":streamGenerateContent"))
        return Response.json(final);
      const invalid = {
        usageMetadata: { ...usageMetadata, thoughtsTokenCount: 2 },
      };
      return new Response(
        [invalid, final]
          .map((event) => "data: " + JSON.stringify(event) + "\n\n")
          .join(""),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  try {
    await fixture(async (engine) => {
      const handle = await engine.startRun(
        RunPlanInputSchema.parse({
          baseUrl: server.url.origin,
          apiKey: "fixture",
          models: ["example"],
          protocols: ["gemini-generate"],
          drivers: ["raw"],
          suites: ["usage"],
          concurrency: 1,
        }),
      );
      await handle.done;
      const audit = engine
        .getRun(handle.runId)!
        .cases.find((c) => c.caseId.endsWith(".reconciliation"));
      expect(
        audit?.assertions.find((a) => a.id === "usage_reported_both")?.passed,
      ).toBe(true);
      expect(audit?.status).toBe("failed");
      expect(
        audit?.assertions.some((a) => !a.passed && a.message.includes("total")),
      ).toBe(true);
    });
  } finally {
    await server.stop(true);
  }
});

test("compatibility rows use the recorded scenario axes even when variant names look like reasoning modes", () => {
  for (const name of ["disabled", "t0", "mt100", "enabled", "a~b"]) {
    for (const stream of [false, true]) {
      const mode = stream ? "stream" : "json";
      const row = CaseResultSchema.parse({
        id: "example",
        runId: "r",
        seq: 1,
        suiteId: "scenario",
        caseId: `scenario.openai-chat.raw.a~b.${mode}.${name}@model`,
        title: "Case",
        protocol: "openai-chat",
        driver: "raw",
        model: "m",
        status: "passed",
        durationMs: 1,
        createdAt: "2027-01-01",
        metrics: { caseBaseId: "a.b", stream, thinkingMode: "default" },
      });
      expect(compatibilityTables([row], ["openai-chat"])[0]?.rows[0]?.[0]).toBe(
        `a.b · raw · ${mode} · default`,
      );
    }
  }
});

import { expect, test } from "bun:test";
import {
  abortableSleep,
  effectiveInputTokens,
  effectiveOutputTokens,
} from "@llmcheck/protocols";
import {
  PiAgentDriver,
  CodeBuddySdkDriver,
  OpenAiSdkDriver,
  AnthropicSdkDriver,
  GeminiSdkDriver,
  type DriverExecutionContext,
} from "../src/index.ts";

const ctx: DriverExecutionContext = {
  protocol: "openai-chat",
  runId: "fixture",
  caseId: "sdk",
  model: "fixture-model",
  apiKey: "fixture",
  proxyBaseUrl: "http://127.0.0.1:4567",
  signal: new AbortController().signal,
};
const req = {
  model: ctx.model,
  protocol: ctx.protocol,
  messages: [{ role: "user" as const, content: "PING" }],
  temperature: 0.3,
  maxTokens: 32,
  timeoutMs: 5_000,
};

test("Pi uses the native endpoint per protocol and rejects errors, aborts and empty output", async () => {
  for (const [protocol, version] of [
    ["openai-chat", "/v1"],
    ["openai-responses", "/v1"],
    ["anthropic-messages", ""],
    ["gemini-generate", "/v1beta"],
  ] as const) {
    const driver = new PiAgentDriver(async () => ({
      complete: async (model: Record<string, unknown>) => {
        expect(model.baseUrl).toBe(ctx.proxyBaseUrl + version);
        expect(model.cost).toMatchObject({ cacheRead: 0, cacheWrite: 0 });
        expect(model.maxTokens).toBe(32);
        return {
          content: [{ type: "text", text: "PONG" }],
          usage: {
            input: 6,
            output: 2,
            totalTokens: 11,
            cacheRead: 3,
            reasoning: 1,
          },
        };
      },
    }));
    const response = await driver.executePrompt(
      { ...ctx, protocol },
      { ...req, protocol },
    );
    expect(response.ok).toBe(true);
    expect(response.usage).toMatchObject({
      inputTokens: protocol === "gemini-generate" ? 9 : 6,
      outputTokens: protocol === "gemini-generate" ? 1 : 2,
      reasoningTokens: 1,
      totalTokens: 11,
      cacheReadInputTokens: 3,
    });
  }
  for (const stopReason of ["stop", "error", "aborted"]) {
    const driver = new PiAgentDriver(async () => ({
      complete: async () => ({
        stopReason,
        content:
          stopReason === "stop" ? [] : [{ type: "text", text: "partial" }],
      }),
    }));
    const result = await driver.executePrompt(ctx, req);
    expect(result.ok).toBe(false);
    expect(result.statusCode).toBe(stopReason === "aborted" ? 499 : 502);
  }
  expect(
    (await new PiAgentDriver(async () => ({})).checkAvailability()).available,
  ).toBe(false);
});

test("Pi Gemini counts cached input, tool prompts and thinking once per turn", async () => {
  const protocol = "gemini-generate";
  const turns = [0, 40, 100].flatMap((cacheRead) =>
    [0, 5].flatMap((reasoning) =>
      [0, 7].map((tool) => ({
        cacheRead,
        reasoning,
        tool,
        input: 100 - cacheRead,
        output: 10 + reasoning,
        totalTokens: 110 + reasoning + tool,
      })),
    ),
  );
  // The standalone Pi provider only exposes combined output. The coding
  // agent additionally reports reasoning as a subset of that output.
  for (const { reasoning, tool, ...usage } of turns) {
    const driver = new PiAgentDriver(async () => ({
      complete: async () => ({ text: "ok", usage }),
    }));
    const response = await driver.executePrompt(
      { ...ctx, protocol },
      { ...req, protocol },
    );
    expect(effectiveInputTokens(response.usage, protocol)).toBe(100 + tool);
    expect(effectiveOutputTokens(response.usage, protocol)).toBe(
      10 + reasoning,
    );
  }
  let emit: (event: unknown) => void;
  const driver = new PiAgentDriver(async () => ({
    createAgentSession: async () => ({
      session: {
        subscribe(fn: typeof emit) {
          emit = fn;
          return () => {};
        },
        async prompt() {
          for (const { tool: _, ...usage } of turns)
            emit({ type: "turn_end", message: { usage } });
        },
      },
    }),
  }));
  const result = await driver.executeLongTask(
    { ...ctx, protocol },
    {
      template: "long-output",
      steps: turns.length,
      contextPressureTokens: 0,
      thinkingEnabled: true,
      thinkingEffort: "low",
      thinkingBudgetTokens: 1024,
      stepTimeoutMs: 5000,
    },
  );
  for (const [i, { cacheRead, reasoning, tool }] of turns.entries()) {
    const usage = result.steps[i]!.usage;
    expect(usage).toMatchObject({
      inputTokens: 100,
      cacheReadInputTokens: cacheRead,
      outputTokens: 10,
      reasoningTokens: reasoning,
    });
    expect(effectiveInputTokens(usage, protocol)).toBe(100 + tool);
    expect(effectiveOutputTokens(usage, protocol)).toBe(10 + reasoning);
  }
  expect(result.totalUsage).toMatchObject({
    inputTokens: 1200,
    outputTokens: 120,
    reasoningTokens: 30,
    toolInputTokens: 42,
    totalTokens: 1392,
  });
});

test("CodeBuddy uses the SDK query interface, isolated config and one terminal result", async () => {
  const unavailable = new CodeBuddySdkDriver(async (pkg) => {
    expect(pkg).toBe("@tencent-ai/agent-sdk");
    return {};
  });
  expect((await unavailable.checkAvailability()).available).toBe(false);
  await expect(unavailable.executePrompt(ctx, req)).rejects.toMatchObject({
    code: "DRIVER_UNAVAILABLE",
  });
  const driver = new CodeBuddySdkDriver(async (pkg) =>
    pkg === "@tencent-ai/agent-sdk"
      ? {
          async *query({
            options,
          }: {
            options: { cwd: string; tools: unknown[]; maxTurns: number };
          }) {
            expect(options.tools).toEqual([]);
            expect(options.maxTurns).toBe(1);
            const config = await Bun.file(
              options.cwd + "/.codebuddy/models.json",
            ).json();
            expect(config.models[0].url).toBe(
              ctx.proxyBaseUrl + "/v1/chat/completions",
            );
            expect(config.models[0].apiKey).not.toBe(ctx.apiKey);
            yield {
              type: "assistant",
              message: {
                content: [{ type: "text", text: "PONG" }],
                usage: { input_tokens: 7, output_tokens: 2 },
              },
            };
            yield { type: "result", subtype: "success", result: "PONG" };
          },
        }
      : null,
  );
  const r = await driver.executePrompt(ctx, req);
  expect(r.text).toBe("PONG");
  expect(r.usage.inputTokens).toBe(7);
  const bad = new CodeBuddySdkDriver(async () => ({
    async *query() {
      yield { type: "result", subtype: "error_max_turns", result: "partial" };
    },
  }));
  await expect(bad.executePrompt(ctx, req)).rejects.toThrow("failed");
  const truncated = new CodeBuddySdkDriver(async () => ({
    async *query() {
      yield { type: "assistant", message: { text: "partial" } };
    },
  }));
  await expect(truncated.executePrompt(ctx, req)).rejects.toThrow(
    "without a result",
  );
});

test("Responses recovers only a rejected previous ID with an explicit full transcript", async () => {
  const inputs: Record<string, unknown>[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(r) {
      const body = await r.json();
      inputs.push(body);
      if (body.previous_response_id)
        return Response.json(
          {
            error: {
              code: "invalid_parameter",
              param: "previous_response_id",
              message: "unavailable",
            },
          },
          { status: 400 },
        );
      return Response.json({
        id: "resp_new",
        status: "completed",
        output: [
          { type: "message", content: [{ type: "output_text", text: "N37" }] },
        ],
        usage: { input_tokens: 9, output_tokens: 1, total_tokens: 10 },
      });
    },
  });
  try {
    const driver = new OpenAiSdkDriver();
    const protocol = "openai-responses" as const;
    const context = { ...ctx, protocol, proxyBaseUrl: server.url.origin };
    const request = {
      ...req,
      protocol,
      store: true,
      previousResponseId: "resp_old",
    };
    const first = await driver.executePrompt(context, request);
    expect(first.statusCode).toBe(400);
    expect(inputs).toHaveLength(1);
    const result = await driver.executePrompt(context, {
      ...request,
      previousResponseHistory: [
        { role: "user", content: "remember N37" },
        { role: "assistant", content: "OK" },
      ],
    });
    expect(inputs).toHaveLength(3);
    expect(inputs[1]).toMatchObject({
      previous_response_id: "resp_old",
      store: true,
      temperature: 0.3,
    });
    expect(inputs[2]).not.toHaveProperty("previous_response_id");
    expect(inputs[2]?.input).toEqual([
      { role: "user", content: "remember N37" },
      { role: "assistant", content: "OK" },
      { role: "user", content: "PING" },
    ]);
    expect(result.text).toBe("N37");
    expect(result.usage.totalTokens).toBe(10);
  } finally {
    server.stop(true);
  }
});

test("Responses history recovery shares the original request deadline", async () => {
  let calls = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      calls++;
      // Either attempt fits the deadline on its own, but both cannot.
      await abortableSleep(150, request.signal);
      if (calls === 1) {
        return Response.json(
          {
            error: { code: "previous_response_not_found", message: "expired" },
          },
          { status: 400 },
        );
      }
      return Response.json({ id: "resp_new", status: "completed", output: [] });
    },
  });
  try {
    const protocol = "openai-responses";
    const result = await new OpenAiSdkDriver().executePrompt(
      { ...ctx, protocol, proxyBaseUrl: server.url.origin },
      {
        ...req,
        protocol,
        previousResponseId: "resp_expired",
        previousResponseHistory: [{ role: "user", content: "earlier" }],
        timeoutMs: 240,
      },
    );
    expect(calls).toBe(2);
    expect(result).toMatchObject({
      ok: false,
      aborted: true,
      statusCode: 499,
      errorBody: { message: "Request timeout" },
    });
  } finally {
    await server.stop(true);
  }
});

test("native SDKs send real message roles, sampling and JSON schema", async () => {
  const inputs: Record<string, unknown>[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(r) {
      inputs.push(await r.json());
      if (r.url.endsWith("/messages"))
        return Response.json({
          id: "msg_1",
          content: [{ type: "text", text: "PONG" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 5, output_tokens: 1 },
        });
      return Response.json({
        candidates: [
          {
            content: { role: "model", parts: [{ text: "PONG" }] },
            finishReason: "STOP",
          },
        ],
        usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 2 },
      });
    },
  });
  try {
    const context = { ...ctx, proxyBaseUrl: server.url.origin };
    const a = await new AnthropicSdkDriver().executePrompt(
      { ...context, protocol: "anthropic-messages" },
      { ...req, protocol: "anthropic-messages" },
    );
    expect(a.text).toBe("PONG");
    expect(inputs[0]?.temperature).toBe(0.3);
    const schema = {
      type: "object",
      properties: { answer: { type: "string" } },
    };
    const g = await new GeminiSdkDriver().executePrompt(
      { ...context, protocol: "gemini-generate" },
      {
        ...req,
        protocol: "gemini-generate",
        messages: [
          ...req.messages,
          { role: "assistant", content: "OK" },
          ...req.messages,
        ],
        responseJsonSchema: { name: "label", schema },
      },
    );
    expect(g.text).toBe("PONG");
    expect(inputs[1]?.generationConfig).toMatchObject({
      responseMimeType: "application/json",
      responseJsonSchema: schema,
    });
    expect(inputs[1]?.contents).toMatchObject([{}, { role: "model" }, {}]);
  } finally {
    server.stop(true);
  }
});

test("Claude and Codex cannot report an empty or failed run as a success", async () => {
  const { ClaudeAgentSdkDriver, CodexSdkDriver } =
    await import("../src/index.ts");
  const claude = new ClaudeAgentSdkDriver(async () => ({
    async *query() {
      yield {
        type: "result",
        subtype: "error_max_turns",
        is_error: true,
        result: "partial",
      };
    },
  }));
  await expect(
    claude.executePrompt(
      { ...ctx, protocol: "anthropic-messages" },
      { ...req, protocol: "anthropic-messages" },
    ),
  ).rejects.toThrow("failed");
  const codex = new CodexSdkDriver(async () => ({
    Codex: class {
      startThread() {
        return { run: async () => ({ finalResponse: "" }) };
      }
    },
  }));
  expect(codex.supportedProtocols).toEqual(["openai-responses"]);
  await expect(
    codex.executePrompt(
      { ...ctx, protocol: "openai-responses" },
      { ...req, protocol: "openai-responses" },
    ),
  ).rejects.toThrow("no final response");
});

test("a truncated Responses stream is not a success and never replays", async () => {
  let calls = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      calls++;
      return new Response(
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"partial"}\n\n',
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  try {
    const protocol = "openai-responses";
    const response = await new OpenAiSdkDriver().executePrompt(
      { ...ctx, protocol, proxyBaseUrl: server.url.origin },
      {
        ...req,
        protocol,
        stream: true,
        previousResponseId: "resp_fixture",
        previousResponseHistory: [{ role: "user", content: "earlier" }],
      },
    );
    expect(response.ok).toBe(false);
    expect(calls).toBe(1);
  } finally {
    server.stop(true);
  }
});

test("failed terminal events retain cumulative usage without counting assistant twice", async () => {
  const { ClaudeAgentSdkDriver } = await import("../src/index.ts");
  for (const Driver of [ClaudeAgentSdkDriver, CodeBuddySdkDriver]) {
    for (const terminal of [false, true]) {
      const driver = new Driver(async () => ({
        async *query() {
          yield {
            type: "assistant",
            message: {
              content: [{ type: "text", text: "partial" }],
              usage: { input_tokens: 7, output_tokens: 2 },
            },
          };
          yield {
            type: "result",
            subtype: "error_max_turns",
            is_error: true,
            usage: terminal
              ? { input_tokens: 12, output_tokens: 3 }
              : undefined,
          };
        },
      }));
      const protocol =
        Driver === ClaudeAgentSdkDriver ? "anthropic-messages" : "openai-chat";
      await expect(
        driver.executePrompt({ ...ctx, protocol }, { ...req, protocol }),
      ).rejects.toMatchObject({
        code: "UPSTREAM_ERROR",
        details: {
          usage: {
            inputTokens: terminal ? 12 : 7,
            outputTokens: terminal ? 3 : 2,
          },
        },
      });
    }
  }
});

test("Core SDKs support streaming tool calls and custom auth schemes (Azure api-key, Anthropic/Gemini bearer)", async () => {
  const seenHeaders: Record<string, string>[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(r) {
      const h: Record<string, string> = {};
      r.headers.forEach((v, k) => {
        h[k.toLowerCase()] = v;
      });
      seenHeaders.push(h);
      const path = new URL(r.url).pathname;
      if (path.endsWith("/chat/completions")) {
        return Response.json({
          id: "chatcmpl-az",
          choices: [
            {
              message: { role: "assistant", content: "AZ_OK" },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
        });
      }
      if (path.endsWith("/messages")) {
        const frames = [
          {
            event: "message_start",
            data: {
              type: "message_start",
              message: {
                id: "msg_s1",
                type: "message",
                role: "assistant",
                model: "claude-opus-4-6",
                content: [],
                stop_reason: null,
                usage: { input_tokens: 8, output_tokens: 0 },
              },
            },
          },
          {
            event: "content_block_start",
            data: {
              type: "content_block_start",
              index: 0,
              content_block: {
                type: "tool_use",
                id: "toolu_1",
                name: "get_weather",
                input: {},
              },
            },
          },
          {
            event: "content_block_delta",
            data: {
              type: "content_block_delta",
              index: 0,
              delta: {
                type: "input_json_delta",
                partial_json: '{"city":"Tokyo"}',
              },
            },
          },
          {
            event: "content_block_stop",
            data: { type: "content_block_stop", index: 0 },
          },
          {
            event: "message_delta",
            data: {
              type: "message_delta",
              delta: { stop_reason: "tool_use" },
              usage: { output_tokens: 5 },
            },
          },
          { event: "message_stop", data: { type: "message_stop" } },
        ]
          .map((f) => `event: ${f.event}\ndata: ${JSON.stringify(f.data)}\n\n`)
          .join("");
        return new Response(frames, {
          headers: { "content-type": "text/event-stream" },
        });
      }
      const gemChunk = {
        candidates: [
          {
            content: {
              role: "model",
              parts: [
                {
                  functionCall: {
                    name: "get_weather",
                    args: { city: "Tokyo" },
                  },
                },
              ],
            },
            finishReason: "STOP",
          },
        ],
        usageMetadata: {
          promptTokenCount: 9,
          candidatesTokenCount: 4,
          totalTokenCount: 13,
        },
      };
      return new Response(`data: ${JSON.stringify(gemChunk)}\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  try {
    const tools = [
      {
        name: "get_weather",
        description: "weather",
        parameters: {
          type: "object",
          properties: { city: { type: "string" } },
          required: ["city"],
        },
      },
    ];
    const az = await new OpenAiSdkDriver().executePrompt(
      {
        ...ctx,
        protocol: "openai-chat",
        proxyBaseUrl: server.url.origin,
        apiKey: "az-secret",
        authScheme: "api-key",
      },
      { ...req, protocol: "openai-chat", authScheme: "api-key" },
    );
    expect(az.ok).toBe(true);
    expect(az.text).toBe("AZ_OK");
    expect(seenHeaders[0]?.["api-key"]).toBe("az-secret");
    expect(seenHeaders[0]?.authorization).toBeUndefined();

    const ant = await new AnthropicSdkDriver().executePrompt(
      {
        ...ctx,
        protocol: "anthropic-messages",
        proxyBaseUrl: server.url.origin,
        apiKey: "ant-bearer-secret",
        authScheme: "bearer",
      },
      {
        ...req,
        protocol: "anthropic-messages",
        authScheme: "bearer",
        tools,
        stream: true,
      },
    );
    expect(ant.ok).toBe(true);
    expect(ant.toolCalls[0]).toMatchObject({
      id: "toolu_1",
      name: "get_weather",
      argumentsParsed: { city: "Tokyo" },
      jsonValid: true,
    });
    expect(seenHeaders[1]?.authorization).toBe("Bearer ant-bearer-secret");
    expect(seenHeaders[1]?.["x-api-key"]).toBeUndefined();

    const gem = await new GeminiSdkDriver().executePrompt(
      {
        ...ctx,
        protocol: "gemini-generate",
        proxyBaseUrl: server.url.origin,
        apiKey: "gem-bearer-secret",
        authScheme: "bearer",
      },
      {
        ...req,
        protocol: "gemini-generate",
        authScheme: "bearer",
        tools,
        stream: true,
      },
    );
    expect(gem.ok).toBe(true);
    expect(gem.toolCalls[0]).toMatchObject({
      name: "get_weather",
      argumentsParsed: { city: "Tokyo" },
      jsonValid: true,
    });
    expect(seenHeaders[2]?.authorization).toBe("Bearer gem-bearer-secret");
    expect(seenHeaders[2]?.["x-goog-api-key"]).toBeUndefined();
  } finally {
    server.stop(true);
  }
});

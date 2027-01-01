import { expect, test } from "bun:test";
import {
  buildAnthropicMessagesRequest,
  buildGeminiGenerateRequest,
  callImageGeneration,
  assistantMessage,
  executeRawProtocolRequest,
  parseAnthropicMessagesJson,
  parseAnthropicMessagesSse,
  parseGeminiGenerateJson,
  parseGeminiGenerateSse,
  parseOpenAiChatJson,
  buildOpenAiChatRequest,
  parseOpenAiChatSse,
  parseOpenAiResponsesJson,
  parseOpenAiResponsesSse,
  type NormalizedMessage,
} from "../src/index.ts";

const tools = [
  {
    name: "lookup",
    description: "Look up a number",
    parameters: { type: "object", properties: {} },
  },
];
const user = { role: "user" as const, content: "Find the number" };
test("Messages replays each thinking block unchanged across JSON and every signature split", () => {
  const first = { type: "thinking", thinking: "first", signature: "sig-A" };
  const hidden = { type: "redacted_thinking", data: "opaque" };
  const last = { type: "thinking", thinking: "last", signature: "sig-B" };
  const content = [first, hidden, last];
  const json = parseAnthropicMessagesJson(
    200,
    JSON.stringify({ content }),
    {},
    { totalMs: 1 },
  );
  function replay(message: NormalizedMessage) {
    return buildAnthropicMessagesRequest("http://localhost", "fixture", {
      protocol: "anthropic-messages",
      model: "fixture",
      messages: [message],
    }).body.messages;
  }
  expect(replay(assistantMessage(json))).toEqual([
    { role: "assistant", content },
  ]);

  for (let cut = 0; cut <= last.signature.length; cut++) {
    const events = [
      { type: "message_start" },
      ...content.flatMap((block, index) => [
        {
          type: "content_block_start",
          index,
          content_block:
            "signature" in block
              ? {
                  type: "thinking",
                  thinking: block.thinking.slice(0, 1),
                  signature: block.signature.slice(0, cut),
                }
              : block,
        },
        ...("signature" in block
          ? [
              {
                type: "content_block_delta",
                index,
                delta: {
                  type: "thinking_delta",
                  thinking: block.thinking.slice(1),
                },
              },
              {
                type: "content_block_delta",
                index,
                delta: {
                  type: "signature_delta",
                  signature: block.signature.slice(cut),
                },
              },
            ]
          : []),
        { type: "content_block_stop", index },
      ]),
      { type: "message_stop" },
    ];
    const sse = parseAnthropicMessagesSse({
      statusCode: 200,
      frames: events.map((event) => ({
        data: JSON.stringify(event),
        isComment: false,
      })),
      utf8Corrupted: false,
      invalidJsonFrames: 0,
      abortedEarly: false,
      rawBodyText: "",
      headers: {},
      totalMs: 1,
    });
    expect(sse.streamValidation?.stateTransitionsValid).toBe(true);
    expect(assistantMessage(sse)).toEqual(assistantMessage(json));
    expect(replay(assistantMessage(sse))).toEqual([
      { role: "assistant", content },
    ]);
  }
  expect(
    replay({ ...assistantMessage(json), thinkingSignature: "override" }),
  ).toEqual([
    {
      role: "assistant",
      content: [first, hidden, { ...last, signature: "override" }],
    },
  ]);
});

for (const stream of [false, true]) {
  test(
    "Gemini signed parallel calls and native IDs survive three Agent turns stream=" +
      stream,
    async () => {
      const parts = [
        {
          functionCall: { id: "call-A", name: "lookup", args: { x: 1 } },
          thoughtSignature: "first-signature",
        },
        ...(stream
          ? [{ text: "signed note", thoughtSignature: "text-signature" }]
          : []),
        { functionCall: { id: "call-B", name: "lookup", args: { x: 2 } } },
      ];
      const next = [
        {
          functionCall: { name: "lookup", args: { x: 3 } },
          thoughtSignature: "second-signature",
        },
      ];
      const turns: Record<string, unknown>[] = [];
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
          turns.push((await request.json()) as Record<string, unknown>);
          const content = {
            role: "model",
            parts:
              turns.length === 1
                ? parts
                : turns.length === 2
                  ? next
                  : [{ text: "6" }],
          };
          const response = { candidates: [{ content, finishReason: "STOP" }] };
          return stream
            ? new Response("data: " + JSON.stringify(response) + "\n\n", {
                headers: { "content-type": "text/event-stream" },
              })
            : Response.json(response);
        },
      });
      try {
        const messages: NormalizedMessage[] = [user];
        for (let i = 0; i < 3; i++) {
          const response = await executeRawProtocolRequest(
            server.url.origin,
            "fixture",
            {
              protocol: "gemini-generate",
              model: "gemini-3-flash-preview",
              messages,
              stream,
              tools,
              toolChoice: i === 0 ? { name: "lookup" } : "auto",
            },
          );
          expect(response.ok).toBe(true);
          if (i === 2) {
            expect(response.text).toBe("6");
            break;
          }
          expect(response.toolCalls.length).toBe(i === 0 ? 2 : 1);
          const assistant = assistantMessage(response);
          if (!stream) delete assistant.geminiParts;
          messages.push(assistant);
          for (const call of response.toolCalls)
            messages.push({
              role: "tool",
              toolName: call.name,
              toolCallId: call.id,
              content: JSON.stringify({ result: call.argumentsParsed?.x }),
            });
        }
        expect(turns[2]?.contents).toEqual([
          { role: "user", parts: [{ text: user.content }] },
          { role: "model", parts },
          {
            role: "user",
            parts: [
              {
                functionResponse: {
                  name: "lookup",
                  id: "call-A",
                  response: { result: 1 },
                },
              },
              {
                functionResponse: {
                  name: "lookup",
                  id: "call-B",
                  response: { result: 2 },
                },
              },
            ],
          },
          { role: "model", parts: next },
          {
            role: "user",
            parts: [
              { functionResponse: { name: "lookup", response: { result: 3 } } },
            ],
          },
        ]);
        expect(turns[0]?.toolConfig).toEqual({
          functionCallingConfig: {
            mode: "ANY",
            allowedFunctionNames: ["lookup"],
          },
        });
        for (const turn of turns)
          expect(turn.tools).toEqual([{ functionDeclarations: tools }]);
      } finally {
        await server.stop(true);
      }
    },
  );
}
for (const model of [
  "claude-sonnet-5-6",
  "claude-opus-5-6",
  "claude-haiku-5-5",
]) {
  test(
    model + " adaptive thinking respects output limit and structured format",
    () => {
      const { body } = buildAnthropicMessagesRequest(
        "http://localhost",
        "fixture",
        {
          protocol: "anthropic-messages",
          model,
          messages: [user],
          maxTokens: 512,
          thinking: { enabled: true, budgetTokens: 1024, effort: "medium" },
          responseJsonSchema: { name: "result", schema: { type: "object" } },
        },
      );
      expect(body.thinking).toEqual({ type: "adaptive" });
      expect(body.output_config).toEqual({
        effort: "medium",
        format: { type: "json_schema", schema: { type: "object" } },
      });
      expect(body.max_tokens).toBe(512);
    },
  );
}
test("tool choice reaches native Messages and Gemini", () => {
  const request = {
    model: "fixture",
    messages: [user],
    tools,
    toolChoice: { name: "lookup" },
  };
  expect(
    buildAnthropicMessagesRequest("http://localhost", "fixture", {
      ...request,
      protocol: "anthropic-messages",
    }).body.tool_choice,
  ).toEqual({ type: "tool", name: "lookup" });
  expect(
    buildGeminiGenerateRequest("http://localhost", "fixture", {
      ...request,
      protocol: "gemini-generate",
      toolChoice: "none",
    }).body.toolConfig,
  ).toEqual({ functionCallingConfig: { mode: "NONE" } });
});
for (const parse of [
  parseOpenAiChatSse,
  parseOpenAiResponsesSse,
  parseAnthropicMessagesSse,
  parseGeminiGenerateSse,
]) {
  test(
    parse.name +
      " rejects terminal error even after text and on malformed error frames",
    () => {
      for (const data of [
        '{"code":"upstream_error","type":"server_error"}',
        "overloaded",
      ]) {
        const result = parse({
          statusCode: 200,
          frames: [
            {
              data: JSON.stringify({
                choices: [{ delta: { content: "hi" } }],
                candidates: [
                  {
                    content: { parts: [{ text: "hi" }] },
                    finishReason: "STOP",
                  },
                ],
              }),
              isComment: false,
            },
            { event: "error", data, isComment: false },
          ],
          hasDoneSentinel: true,
          utf8Corrupted: false,
          invalidJsonFrames: 0,
          abortedEarly: false,
          rawBodyText: "",
          headers: {},
          totalMs: 1,
        });
        expect(result.ok).toBe(false);
        expect(result.errorBody).toBeDefined();
      }
    },
  );
}
test("image requests follow endpoint-specific size and encoding contracts", async () => {
  const requests: unknown[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      requests.push(await request.json());
      return Response.json({ data: [{ b64_json: "AQID" }] });
    },
  });
  try {
    for (const model of [
      "gpt-image-2.6-fast",
      "seedream-4.5",
      "flux-3-klein",
    ]) {
      const result = await callImageGeneration({
        baseUrl: server.url.origin,
        apiKey: "fixture",
        protocol: "openai-chat",
        model,
        prompt: "square",
      });
      expect(result.bytes).toEqual(new Uint8Array([1, 2, 3]));
    }
    expect(requests).toEqual([
      {
        model: "gpt-image-2.6-fast",
        prompt: "square",
        n: 1,
        size: "1024x1024",
        quality: "medium",
        output_format: "png",
      },
      {
        model: "seedream-4.5",
        prompt: "square",
        resolution: "2K",
        aspect_ratio: "1:1",
        response_format: "b64_json",
      },
      {
        model: "flux-3-klein",
        prompt: "square",
        size: "1024x1024",
        response_format: "b64_json",
      },
    ]);
  } finally {
    await server.stop(true);
  }
});

for (const type of [
  "response.error",
  "response.cancelled",
  "response.canceled",
  "response.failed",
]) {
  test(type + " closes a partial Responses stream as failed", () => {
    const result = parseOpenAiResponsesSse({
      statusCode: 200,
      frames: [
        {
          data: JSON.stringify({
            type: "response.created",
            response: { status: "in_progress" },
          }),
          isComment: false,
        },
        {
          data: JSON.stringify({
            type: "response.output_text.delta",
            delta: "partial",
          }),
          isComment: false,
        },
        { event: type, data: JSON.stringify({ type }), isComment: false },
      ],
      utf8Corrupted: false,
      invalidJsonFrames: 0,
      abortedEarly: false,
      rawBodyText: "",
      headers: {},
      totalMs: 1,
    });
    expect(result.text).toBe("partial");
    expect(result.ok).toBe(false);
    expect(result.errorBody).toBeDefined();
  });
}

test("Gemini level override retains output limit, MIME type and schema without a second thinking budget", () => {
  const { body } = buildGeminiGenerateRequest("http://localhost", "fixture", {
    protocol: "gemini-generate",
    model: "gemini-3-flash-preview",
    messages: [user],
    maxTokens: 1536,
    thinking: { enabled: true, budgetTokens: 1024 },
    responseJsonSchema: { name: "result", schema: { type: "object" } },
    extraBody: {
      generationConfig: {
        thinkingConfig: { thinkingLevel: "MEDIUM", includeThoughts: true },
      },
    },
  });
  expect(body.generationConfig).toEqual({
    maxOutputTokens: 1536,
    responseMimeType: "application/json",
    responseSchema: { type: "object" },
    thinkingConfig: { thinkingLevel: "MEDIUM", includeThoughts: true },
  });
});
test("Messages explicit adaptive effort retains structured output schema", () => {
  const { body } = buildAnthropicMessagesRequest(
    "http://localhost",
    "fixture",
    {
      protocol: "anthropic-messages",
      model: "claude-opus-5-6",
      messages: [user],
      maxTokens: 512,
      thinking: { enabled: true },
      responseJsonSchema: { name: "result", schema: { type: "object" } },
      extraBody: { output_config: { effort: "high" } },
    },
  );
  expect(body.output_config).toEqual({
    effort: "high",
    format: { type: "json_schema", schema: { type: "object" } },
  });
});

test("Messages omits normal temperature/top_p on Claude 5.x and 4.7 while preserving out-of-range negative test temperature", () => {
  for (const model of [
    "claude-opus-5-6",
    "claude-opus-4-7",
    "claude-fable-5-2",
  ]) {
    const normal = buildAnthropicMessagesRequest(
      "http://localhost",
      "fixture",
      {
        protocol: "anthropic-messages",
        model,
        messages: [user],
        maxTokens: 128,
        temperature: 1,
        topP: 0.9,
      },
    );
    expect(normal.body.temperature).toBeUndefined();
    expect(normal.body.top_p).toBeUndefined();

    const invalid = buildAnthropicMessagesRequest(
      "http://localhost",
      "fixture",
      {
        protocol: "anthropic-messages",
        model,
        messages: [user],
        maxTokens: 128,
        temperature: 99,
      },
    );
    expect(invalid.body.temperature).toBe(99);
  }
});

for (const stream of [false, true]) {
  test(
    "Responses misses reasoning counts in matching completion details stream=" +
      stream,
    () => {
      function parse(changes: Record<string, unknown>) {
        const response = {
          status: "completed",
          output: [
            {
              type: "message",
              content: [{ type: "output_text", text: "1341" }],
            },
          ],
          usage: {
            input_tokens: 25,
            output_tokens: 157,
            total_tokens: 182,
            completion_tokens: 157,
            completion_tokens_details: { reasoning_tokens: 153 },
            ...changes,
          },
        };
        if (!stream)
          return parseOpenAiResponsesJson(
            200,
            JSON.stringify(response),
            {},
            { totalMs: 1 },
          );
        return parseOpenAiResponsesSse({
          statusCode: 200,
          frames: [
            { type: "response.created", response: { status: "in_progress" } },
            { type: "response.output_text.delta", delta: "1341" },
            { type: "response.completed", response },
          ].map((event) => ({ data: JSON.stringify(event), isComment: false })),
          utf8Corrupted: false,
          invalidJsonFrames: 0,
          abortedEarly: false,
          rawBodyText: "",
          headers: {},
          totalMs: 1,
        });
      }
      const result = parse({});
      expect(result.ok).toBe(true);
      expect(result.usage).toMatchObject({
        reasoningTokens: 153,
        outputTokens: 157,
        totalTokens: 182,
      });
      expect(
        parse({ output_tokens_details: { reasoning_tokens: 0 } }).usage
          .reasoningTokens,
      ).toBe(0);
      for (const completion_tokens of [156, undefined]) {
        expect(
          parse({ completion_tokens }).usage.reasoningTokens,
        ).toBeUndefined();
      }
      for (const reasoning_tokens of [-1, 158, 1.5, "153"]) {
        expect(
          parse({ completion_tokens_details: { reasoning_tokens } }).usage
            .reasoningTokens,
        ).toBeUndefined();
      }
    },
  );
}

function chatToolStream(deltas: unknown[]) {
  return parseOpenAiChatSse({
    statusCode: 200,
    frames: deltas.map((delta, i) => ({
      data: JSON.stringify({
        choices: [
          {
            delta,
            finish_reason: i === deltas.length - 1 ? "tool_calls" : null,
          },
        ],
      }),
      isComment: false,
    })),
    utf8Corrupted: false,
    invalidJsonFrames: 0,
    hasDoneSentinel: true,
    abortedEarly: false,
    rawBodyText: "",
    headers: {},
    totalMs: 1,
  });
}

test("Chat rejects conflicting signatures across fragments of the same tool call", () => {
  const first = {
    tool_calls: [
      {
        index: 0,
        id: "call_1",
        thought_signature: "original",
        function: { name: "lookup", arguments: "{" },
      },
    ],
  };
  const finish = (signature: string) => ({
    tool_calls: [
      { index: 0, thought_signature: signature, function: { arguments: "}" } },
    ],
  });
  const valid = chatToolStream([first, finish("original")]);
  expect(valid.streamValidation?.stateTransitionsValid).toBe(true);
  const invalid = chatToolStream([first, finish("conflict")]);
  expect(invalid.streamValidation?.stateTransitionsValid).toBe(false);
  expect(invalid.streamValidation?.stateViolations).toContain(
    "Conflicting tool thought signatures",
  );
});

for (const stream of [false, true]) {
  test(
    "Chat returns parallel tool signatures to the matching calls stream=" +
      stream,
    () => {
      const calls = ["left", "right"].map((name, index) => ({
        index,
        id: "call_" + index,
        type: "function",
        thought_signature: "signature_" + name,
        function: { name, arguments: "{}" },
      }));
      const msg = { role: "assistant", tool_calls: calls };
      const reply = stream
        ? chatToolStream([msg])
        : parseOpenAiChatJson(
            200,
            JSON.stringify({
              choices: [{ message: msg, finish_reason: "tool_calls" }],
            }),
            {},
            { totalMs: 1 },
          );
      expect(reply.ok).toBe(true);
      const { body } = buildOpenAiChatRequest("http://localhost", "fixture", {
        protocol: "openai-chat",
        model: "fixture",
        messages: [user, assistantMessage(reply)],
      });
      expect(body.messages).toMatchObject([
        user,
        {
          role: "assistant",
          tool_calls: [
            { id: "call_0", thought_signature: "signature_left" },
            { id: "call_1", thought_signature: "signature_right" },
          ],
        },
      ]);
    },
  );
}

test("all adapters reject the same HTTP 200 error envelopes as the wire observer", () => {
  for (const envelope of [
    { type: "error", message: "bad request" },
    { error: { message: "overloaded" } },
    { type: "response.failed" },
    { status: "failed" },
    { status: "cancelled" },
    {
      type: "response.completed",
      response: { status: "failed", usage: { output_tokens: 3 } },
    },
  ]) {
    const data = JSON.stringify(envelope);
    for (const [json, stream] of [
      [parseOpenAiChatJson, parseOpenAiChatSse],
      [parseOpenAiResponsesJson, parseOpenAiResponsesSse],
      [parseAnthropicMessagesJson, parseAnthropicMessagesSse],
      [parseGeminiGenerateJson, parseGeminiGenerateSse],
    ] as const) {
      const result = json(200, data, {}, { totalMs: 1 });
      expect(result.ok).toBe(false);
      expect(result.errorBody).toBeDefined();
      const streamed = stream({
        statusCode: 200,
        frames: [{ data, isComment: false }],
        hasDoneSentinel: false,
        utf8Corrupted: false,
        invalidJsonFrames: 0,
        abortedEarly: false,
        rawBodyText: data,
        headers: {},
        totalMs: 1,
      });
      expect(streamed.ok).toBe(false);
      expect(streamed.errorBody).toBeDefined();
      if (stream === parseOpenAiResponsesSse && envelope.response)
        expect(streamed.usage.outputTokens).toBe(3);
    }
  }
});

import { expect, test } from "bun:test";
import {
  ALL_PROTOCOLS,
  AuthSchemeSchema,
  type ProtocolId,
} from "@llmcheck/spec";
import { forAll } from "@llmcheck/spec/testing";
import {
  callModelsList,
  callCountTokens,
  executeRawProtocolRequest,
  getProtocolAdapter,
  streamFailure,
} from "../src/index.ts";

const done = "[DONE]";
const chat = (index: number, content: string, finish = false) => ({
  choices: [
    { index, delta: { content }, finish_reason: finish ? "stop" : null },
  ],
});
const gemini = (index: number, text: string, finishReason?: string) => ({
  candidates: [{ index, content: { parts: [{ text }] }, finishReason }],
});

function parse(protocol: ProtocolId, events: unknown[], statusCode = 200) {
  const frames = events.map((event) => ({
    data: event === done ? done : JSON.stringify(event),
    isComment: false,
  }));
  return getProtocolAdapter(protocol).parseSse({
    statusCode,
    frames,
    hasDoneSentinel: events.includes(done),
    abortedEarly: false,
    invalidJsonFrames: 0,
    utf8Corrupted: false,
    rawBodyText: "",
    headers: {},
    totalMs: 100,
  });
}

for (const protocol of ALL_PROTOCOLS) {
  test(
    protocol + " never accepts a non-2xx HTTP response, even with valid data",
    () => {
      const adapter = getProtocolAdapter(protocol);
      for (const status of [0, 101, 199, 300, 301, 307, 399, 400, 503]) {
        const response = adapter.parseJson(status, "{}", {}, { totalMs: 1 });
        expect(response.ok).toBe(false);
        expect(parse(protocol, [chat(0, "ok", true), done], status).ok).toBe(
          false,
        );
      }
    },
  );
}

for (const protocol of ["openai-chat", "gemini-generate"] as const) {
  test(
    protocol +
      " keeps primary text isolated and requires every started candidate to finish",
    () => {
      const choice =
        protocol === "openai-chat"
          ? chat
          : (i: number, s: string, finish?: boolean) =>
              gemini(i, s, finish ? "STOP" : "FINISH_REASON_UNSPECIFIED");
      const tail =
        protocol === "openai-chat"
          ? [done]
          : [{ usageMetadata: { promptTokenCount: 1 } }];
      forAll({ seed: 0xfeed, trials: 40 }, (rng) => {
        const id = rng.int(1, 8);
        const starts = rng.shuffle([choice(0, "A"), choice(id, "other")]);
        const ends = rng.shuffle([
          choice(0, "B", true),
          choice(id, "other", true),
        ]);
        const result = parse(protocol, [...starts, ...ends, ...tail]);
        expect(streamFailure(result)).toBeUndefined();
        expect(result.text).toBe("AB");
        for (const end of ends) {
          expect(
            streamFailure(parse(protocol, [...starts, end, ...tail])),
          ).toBeDefined();
        }
        expect(
          streamFailure(
            parse(protocol, [...starts, ...ends, ...tail, choice(0, "late")]),
          ),
        ).toBeDefined();
        expect(
          streamFailure(parse(protocol, [choice(0, "A"), ...tail])),
        ).toBeDefined();
      });
    },
  );
}

test("Chat DONE is terminal, including duplicate sentinels and early markers", () => {
  const body: unknown[] = [chat(0, "a"), chat(0, "b", true)];
  for (let i = 0; i <= body.length; i++) {
    const events = body.toSpliced(i, 0, done);
    expect(!streamFailure(parse("openai-chat", events))).toBe(
      i === body.length,
    );
    expect(
      streamFailure(parse("openai-chat", [...events, done])),
    ).toBeDefined();
  }
});

test("Responses accepts exactly one ordered lifecycle, independent of how text is split", () => {
  const start = { type: "response.created", response: { id: "r" } };
  for (const status of ["completed", "incomplete"]) {
    const end = { type: "response." + status, response: { id: "r", status } };
    forAll({ seed: 345, trials: 32 }, (rng) => {
      const body = Array.from({ length: rng.int(1, 8) }, () => ({
        type: "response.output_text.delta",
        delta: "中🚀",
      }));
      const valid = [start, ...body, end];
      const result = parse("openai-responses", valid);
      expect(streamFailure(result)).toBeUndefined();
      expect(result.text).toBe("中🚀".repeat(body.length));
      for (const invalid of [
        [start, end, ...body],
        [...body, start, end],
        [...valid, end],
        [start, ...valid],
        [end, start],
        [start, ...body, { ...end, response: { id: "different", status } }],
      ]) {
        expect(streamFailure(parse("openai-responses", invalid))).toBeDefined();
      }
    });
  }
});

test("Messages deltas require a matching open block, message boundaries and unique block IDs", () => {
  const start = { type: "message_start", message: { id: "m" } };
  const end = { type: "message_stop" };
  const stop = { type: "message_delta", delta: { stop_reason: "end_turn" } };
  forAll({ seed: 0x127, trials: 45 }, (rng) => {
    const index = rng.int(0, 40);
    const open = {
      type: "content_block_start",
      index,
      content_block: { type: "text" },
    };
    const delta = {
      type: "content_block_delta",
      index,
      delta: { type: "text_delta", text: "x" },
    };
    const close = { type: "content_block_stop", index };
    const block = [open, delta, close];
    const valid = [start, ...block, stop, end];
    expect(streamFailure(parse("anthropic-messages", valid))).toBeUndefined();
    for (const bad of [
      [delta],
      [open, { ...delta, index: index + 1 }, close],
      [...block, delta],
      [open, ...block],
      [...block, ...block],
      [stop, ...block],
    ]) {
      expect(
        streamFailure(parse("anthropic-messages", [start, ...bad, stop, end])),
      ).toBeDefined();
    }
    for (const bad of [
      [...block, start, stop, end],
      [start, ...valid],
      [...valid, delta],
    ]) {
      expect(streamFailure(parse("anthropic-messages", bad))).toBeDefined();
    }
  });
});

test("The raw client reports TTFT at the first output, never at a heartbeat or metadata", async () => {
  const prelude = ": ping\n\ndata: " + JSON.stringify(chat(0, "")) + "\n\n";
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const withText = req.headers.get("x-content") === "yes";
      return new Response(
        new ReadableStream({
          async start(controller) {
            controller.enqueue(new TextEncoder().encode(prelude));
            await Bun.sleep(15);
            controller.enqueue(
              new TextEncoder().encode(
                "data: " +
                  JSON.stringify(chat(0, withText ? "ok" : "", true)) +
                  "\n\ndata: [DONE]\n\n",
              ),
            );
            controller.close();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  try {
    for (const content of ["yes", "no"]) {
      const result = await executeRawProtocolRequest(
        server.url.origin,
        "fixture",
        {
          protocol: "openai-chat",
          model: "fixture",
          messages: [],
          stream: true,
          headers: { "x-content": content },
        },
      );
      expect(result.ttftMs).toBe(result.waterfall?.ttftMs);
      expect(result.ttftMs).toBe(result.waterfall?.ttfcMs);
      expect(result.ttftMs !== undefined).toBe(content === "yes");
    }
  } finally {
    await server.stop(true);
  }
});

test("Each configured auth scheme supplies exactly one credential for every protocol and stream mode", () => {
  for (const protocol of ALL_PROTOCOLS) {
    for (const authScheme of AuthSchemeSchema.options) {
      for (const stream of [true, false]) {
        const key = "fixture /?&+✓=";
        const { url, headers } = getProtocolAdapter(protocol).buildRequest(
          "https://relay.test/v1?region=test",
          key,
          { protocol, authScheme, model: "fixture", stream, messages: [] },
        );
        const query = new URL(url).searchParams;
        expect(query.get("region")).toBe("test");
        expect(query.getAll("key")).toEqual(
          authScheme === "query-key" ? [key] : [],
        );
        for (const name of [
          "authorization",
          "x-api-key",
          "api-key",
          "x-goog-api-key",
        ]) {
          expect(headers[name]).toBe(
            name === authScheme
              ? key
              : name === "authorization" && authScheme === "bearer"
                ? "Bearer " + key
                : undefined,
          );
        }
      }
    }
  }
});

test("Model discovery and native count endpoints use the configured query key", async () => {
  const seen: string[][] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      seen.push(new URL(req.url).searchParams.getAll("key"));
      return Response.json({ data: [{ id: "fixture" }], input_tokens: 1 });
    },
  });
  try {
    for (const protocol of ALL_PROTOCOLS) {
      const options = {
        protocol,
        baseUrl: server.url.origin + "?key=stale",
        authScheme: "query-key" as const,
        apiKey: "x+ &/=test",
      };
      await callModelsList(options);
      if (protocol !== "openai-chat")
        await callCountTokens({ ...options, model: "fixture", text: "hello" });
    }
    expect(seen).toEqual(Array(7).fill(["x+ &/=test"]));
  } finally {
    await server.stop(true);
  }
});

// Small independent language specifications. Exhaust every event sequence
// through length five, including every prefix and every out-of-order trace.
function checkTraces(
  protocol: ProtocolId,
  alphabet: Record<string, unknown>,
  language: RegExp,
) {
  test(
    protocol + " agrees with its single-output event language through length 5",
    () => {
      function visit(trace: string) {
        const events = Array.from(trace, (letter) => alphabet[letter]);
        const reason = streamFailure(parse(protocol, events));
        expect(
          reason === undefined,
          protocol + " " + JSON.stringify(trace) + " " + (reason ?? "accepted"),
        ).toBe(language.test(trace));
        if (trace.length < 5)
          for (const letter of Object.keys(alphabet)) visit(trace + letter);
      }
      visit("");
    },
  );
}
checkTraces(
  "openai-chat",
  {
    d: chat(0, "x"),
    f: chat(0, "", true),
    u: { choices: [], usage: { prompt_tokens: 1 } },
    t: done,
  },
  /^d*fu*t$/,
);
checkTraces(
  "openai-responses",
  {
    c: { type: "response.created", response: { id: "r" } },
    d: { type: "response.output_text.delta", delta: "x" },
    t: {
      type: "response.completed",
      response: { id: "r", status: "completed" },
    },
    i: {
      type: "response.incomplete",
      response: { id: "r", status: "incomplete" },
    },
  },
  /^cd*[ti]$/,
);
checkTraces(
  "anthropic-messages",
  {
    m: { type: "message_start", message: { id: "m" } },
    o: {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text" },
    },
    d: {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "x" },
    },
    c: { type: "content_block_stop", index: 0 },
    s: { type: "message_stop" },
  },
  /^m(od*c)?s$/,
);
checkTraces(
  "gemini-generate",
  {
    d: gemini(0, "x"),
    f: gemini(0, "y", "STOP"),
    u: { usageMetadata: { promptTokenCount: 1 } },
  },
  /^[du]*fu*$/,
);

test("Gemini prompt blocks and filtered candidates are terminal, never empty successes or broken streams", () => {
  const protocol = "gemini-generate";
  const adapter = getProtocolAdapter(protocol);
  for (const reason of [
    "SAFETY",
    "BLOCKLIST",
    "PROHIBITED_CONTENT",
    "IMAGE_SAFETY",
    "OTHER",
    "SPII",
    "IMAGE_PROHIBITED_CONTENT",
    "IMAGE_RECITATION",
    "RECITATION",
  ]) {
    const prompt = { promptFeedback: { blockReason: reason } };
    const candidate = { candidates: [{ index: 0, finishReason: reason }] };
    const usageMetadata = { promptTokenCount: 8, totalTokenCount: 8 };
    for (const event of [prompt, candidate]) {
      if (event === candidate && reason === "OTHER") continue;
      const results = [
        adapter.parseJson(
          200,
          JSON.stringify({ ...event, usageMetadata }),
          {},
          { totalMs: 1 },
        ),
        parse(protocol, [event, { usageMetadata }]),
        parse(protocol, [{ ...event, usageMetadata }]),
      ];
      for (const result of results) {
        expect(result).toMatchObject({
          ok: true,
          finishReason: "content_filter",
          rawFinishReason: reason,
          text: "",
          usage: { inputTokens: 8 },
        });
        if (result.streamValidation)
          expect(streamFailure(result)).toBeUndefined();
      }
    }
    for (const invalid of [
      [prompt, candidate],
      [candidate, prompt],
      [prompt, prompt],
    ])
      expect(streamFailure(parse(protocol, invalid))).toBeDefined();
  }
  const unspecified = {
    promptFeedback: { blockReason: "BLOCK_REASON_UNSPECIFIED" },
  };
  expect(streamFailure(parse(protocol, [unspecified]))).toBeDefined();
  expect(
    parse(protocol, [unspecified, gemini(0, "ok", "STOP")]).finishReason,
  ).toBe("stop");
});

test("Responses orders interleaved content by index and consumes final snapshots exactly once", () => {
  const protocol = "openai-responses";
  const start = { type: "response.created" };
  const finish = {
    type: "response.completed",
    response: { status: "completed" },
  };
  forAll({ seed: 0x212, trials: 30 }, (rng) => {
    const text = ["hello", "世界", "!"].map((s) => s + rng.int(0, 9));
    const output = [
      {
        type: "message",
        content: text.map((t) => ({ type: "output_text", text: t })),
      },
    ];
    const terminal = { ...finish, response: { ...finish.response, output } };
    const order = rng.shuffle([0, 1, 2]);
    const deltas = order.flatMap((content_index) =>
      Array.from(text[content_index]!, (delta) => ({
        type: "response.output_text.delta",
        delta,
        content_index,
        output_index: 0,
      })),
    );
    const doneEvents = order.map((content_index) => ({
      type: "response.output_text.done",
      content_index,
      output_index: 0,
      text: text[content_index],
    }));
    const parts = order.map((content_index) => ({
      type: "response.content_part.done",
      content_index,
      output_index: 0,
      part: output[0]!.content[content_index],
    }));
    for (const trace of [
      [...parts, finish],
      [...deltas, ...parts, terminal],
      [...deltas, finish],
      [...doneEvents, finish],
      [terminal],
      [...deltas, ...doneEvents, terminal],
      [{ type: "response.output_item.done", item: output[0] }, finish],
    ]) {
      const reply = parse(protocol, [start, ...trace]);
      expect(streamFailure(reply)).toBeUndefined();
      expect(reply.text).toBe(text.join(""));
    }
    for (const trace of [
      [
        ...deltas,
        {
          ...terminal,
          response: {
            ...terminal.response,
            output: [
              { type: "message", content: [{ type: "output_text", text: "" }] },
            ],
          },
        },
      ],
      [...doneEvents, ...deltas, finish],
      [
        ...deltas,
        {
          ...terminal,
          response: { ...terminal.response, status: "incomplete" },
        },
      ],
      [
        ...deltas,
        {
          ...terminal,
          response: {
            ...terminal.response,
            output: [
              {
                type: "message",
                content: [{ type: "output_text", text: "substituted" }],
              },
            ],
          },
        },
      ],
    ])
      expect(streamFailure(parse(protocol, [start, ...trace]))).toBeDefined();
  });
});

test("Responses final function inventory supersedes partial tool deltas for every subset", () => {
  const output = ["first", "second", "third"].map((name, i) => ({
    type: "function_call",
    name,
    id: "item" + i,
    call_id: "call" + i,
    arguments: JSON.stringify({ i }),
  }));
  const start = { type: "response.created" };
  const response = { status: "completed", output };
  const expected = getProtocolAdapter("openai-responses").parseJson(
    200,
    JSON.stringify(response),
    {},
    { totalMs: 1 },
  );
  for (let mask = 0; mask < 8; mask++) {
    const added = output.flatMap((item, i) =>
      mask & (1 << i)
        ? [
            {
              type: "response.output_item.added",
              output_index: i,
              item: { ...item, arguments: "" },
            },
            {
              type: "response.function_call_arguments.delta",
              item_id: item.id,
              delta: item.arguments.slice(0, 2),
            },
          ]
        : [],
    );
    const result = parse("openai-responses", [
      start,
      ...added,
      { type: "response.completed", response },
    ]);
    expect(result.toolCalls).toEqual(expected.toolCalls);
    expect(streamFailure(result)).toBeUndefined();
  }
});

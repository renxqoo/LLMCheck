import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunPlanInputSchema } from "@llmcheck/spec";
import { RelayAuditEngine, exportRunReport } from "../src/index.ts";

const lookup = {
  id: "lookup",
  prompt: "Find the code for abc",
  calls: [{ name: "lookup", arguments: { id: "abc" }, output: "{{code}}" }],
  expectedText: "{{code}}",
};

const options = {
  tools: ["hours", "lookup"].map((name) => ({
    name,
    description: name,
    parameters: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
      additionalProperties: false,
    },
  })),
  cases: [lookup],
};

type FixtureRequest = {
  messages?: Array<{ role: string; tool_call_id?: string; content: string }>;
  input?: Array<{ type: string; call_id?: string; output?: string }>;
  stream: boolean;
  tool_choice: unknown;
  tools: unknown[];
};

function reply(body: FixtureRequest, fault: string, id: string) {
  const chat = !!body.messages;
  const last = body.messages?.at(-1);
  const item = body.input?.at(-1);
  const value =
    last?.role === "tool" &&
    ["real-id", "next-id"].includes(last.tool_call_id ?? "")
      ? last.content
      : item?.type === "function_call_output" &&
          ["real-id", "next-id"].includes(item.call_id ?? "")
        ? item.output
        : undefined;
  const forward = fault === "chain" && value && value !== "done";
  const call = !value || fault === "repeat" || forward;
  const fn = forward
    ? { name: "submit", arguments: JSON.stringify({ id: value }) }
    : {
        name: "lookup",
        arguments: JSON.stringify({
          id: fault === "arguments" ? "xyz" : "abc",
        }),
      };
  const callId = forward
    ? "next-id"
    : fault === "missing-id"
      ? undefined
      : "real-id";
  const text = fault === "wrong-answer" ? "BAD" : value;
  const headers = { "x-request-id": id };
  function stream(parts: unknown[]) {
    const frames = parts
      .map((x) => "data: " + JSON.stringify(x) + "\n\n")
      .join("");
    return new Response(frames + (chat ? "data: [DONE]\n\n" : ""), {
      headers: { ...headers, "content-type": "text/event-stream" },
    });
  }
  if (chat) {
    const msg = call
      ? {
          reasoning_content: "synthetic lookup context",
          tool_calls: [
            { index: 0, id: callId, type: "function", function: fn },
          ],
        }
      : { content: text };
    const finish_reason = call ? "tool_calls" : "stop";
    const usage = { prompt_tokens: 10, completion_tokens: 4 };
    return body.stream
      ? stream([{ choices: [{ delta: msg, finish_reason }], usage }])
      : Response.json(
          { choices: [{ message: msg, finish_reason }], usage },
          { headers },
        );
  }
  const output = call
    ? { type: "function_call", id: "fc-1", call_id: callId, ...fn }
    : { type: "message", content: [{ type: "output_text", text }] };
  const response = {
    status: "completed",
    output: [output],
    usage: { input_tokens: 10, output_tokens: 4 },
  };
  if (!body.stream) return Response.json(response, { headers });
  return stream([
    { type: "response.created", response: { status: "in_progress" } },
    ...(call
      ? [
          {
            type: "response.output_item.added",
            item: { ...output, arguments: "" },
          },
          {
            type: "response.function_call_arguments.delta",
            item_id: "fc-1",
            delta: fn.arguments,
          },
          { type: "response.output_item.done", item: output },
        ]
      : [{ type: "response.output_text.delta", delta: text }]),
    { type: "response.completed", response },
  ]);
}

async function verify(
  fault: string,
  scenarios: unknown,
  check: (
    engine: RelayAuditEngine,
    runId: string,
    requests: FixtureRequest[],
  ) => void,
) {
  const requests: FixtureRequest[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as FixtureRequest;
      requests.push(body);
      if (fault === "timeout" && !req.signal.aborted)
        await new Promise<void>((resolve) =>
          req.signal.addEventListener("abort", () => resolve(), { once: true }),
        );
      return reply(body, fault, "req-" + requests.length);
    },
  });
  const dir = mkdtempSync(join(tmpdir(), "rp-scenario-"));
  const engine = new RelayAuditEngine({
    storeOptions: { dataDir: dir, dbPath: join(dir, "test.db") },
  });
  try {
    const input = RunPlanInputSchema.parse({
      baseUrl: server.url.origin,
      apiKey: "sk-local-fixture-private",
      models: ["alpha", "beta"],
      protocols: ["openai-chat", "openai-responses"],
      drivers: ["openai-sdk", "raw"],
      scenarios,
      qualityGate: { maxFailedCases: 0 },
    });
    const handle = await engine.startRun(input);
    await handle.done;
    check(engine, handle.runId, requests);
  } finally {
    await engine.dispose();
    await server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}

test("models that share a normalized suffix keep separate case and artifact IDs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rp-scenario-plan-"));
  const engine = new RelayAuditEngine({
    storeOptions: { dataDir: dir, dbPath: join(dir, "test.db") },
  });
  try {
    const plan = await engine.plan(
      RunPlanInputSchema.parse({
        models: ["a/b", "a+b", "a_b_2"],
        scenarios: options,
      }),
    );
    expect(new Set(plan.cases.map((c) => c.caseId)).size).toBe(3);
  } finally {
    await engine.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SDK and raw JSON and SSE record both turns and reconcile per-request usage once", async () => {
  await verify(
    "",
    { ...options, cases: [{ ...lookup, streams: [false, true] }] },
    (engine, id, requests) => {
      const run = engine.getRun(id)!;
      expect(
        run.cases
          .filter((c) => c.status !== "passed")
          .map((c) => [c.caseId, c.assertions.at(-1)?.message]),
      ).toEqual([]);
      expect(run.casePassed).toBe(16);
      const html = exportRunReport(engine, run, "html").content;
      expect(html).toContain("req-32");
      expect(html).not.toContain("sk-local-fixture-private");
      expect(run.scorecard.protocolCompliance.testedCount).toBe(16);
      expect(run.totalInputTokens).toBe(320);
      expect(run.totalOutputTokens).toBe(128);
      expect(requests).toHaveLength(32);
      for (const req of requests) {
        expect(req.tool_choice).toBe("auto");
        expect(req.tools).toHaveLength(2);
        expect(req.tools[1]).toMatchObject(
          req.messages ? { function: { strict: true } } : { strict: true },
        );
      }
      const events = engine
        .getRunEvents(id)
        .filter((e) => e.type === "step.completed");
      expect(events).toHaveLength(32);
      expect(events.every((e) => e.totalSteps === 2)).toBe(true);
      for (const c of run.cases) {
        const artifact = engine.getCaseArtifact(id, c.caseId)!;
        expect(artifact.objectivePassed).toBe(true);
        const code = artifact.turns[1]!.toolResults[0]!.output;
        expect(code).toMatch(/^\d{6}$/);
        expect(artifact.turns[2]?.content).toBe(code);
        expect(c.wireIds).toHaveLength(2);
        const recorded = artifact.turns.slice(1);
        expect(recorded.map((t) => t.wireId)).toEqual(c.wireIds);
        expect(c.metrics.requestIds).toEqual(recorded.map((t) => t.requestId));
        expect(c.metrics.requestIds).toEqual(
          c.wireIds.map(
            (w) =>
              engine.getWireExchangeById(id, w)!.responseHeaders[
                "x-request-id"
              ],
          ),
        );
        expect(c.metrics.requestIds).toHaveLength(2);
      }
      expect(JSON.stringify(engine.getWireExchanges(id))).not.toContain(
        "sk-local-fixture-private",
      );
    },
  );
});

test.each([
  ["arguments", "Tool arguments mismatch", 1],
  ["missing-id", "Missing or repeated tool call ID", 1],
  ["repeat", "Unexpected tool call instead of final answer", 2],
  ["wrong-answer", "Final answer mismatch", 2],
] as const)(
  "an HTTP 200 %s failure keeps the failed turn and stops",
  async (fault, message, steps) => {
    await verify(fault, options, (engine, id, requests) => {
      const run = engine.getRun(id)!;
      expect(run.gatePassed).toBe(false);
      expect(run.caseFailed).toBe(8);
      expect(requests).toHaveLength(8 * steps);
      for (const c of run.cases) {
        expect(c.assertions.at(-1)).toMatchObject({
          passed: false,
          message,
          linkedWireIds: [c.wireIds.at(-1)],
        });
        const trace = engine.getCaseArtifact(id, c.caseId)!;
        expect(trace.objectivePassed).toBe(false);
        expect(trace.turns.at(-1)?.toolResults).toHaveLength(0);
      }
    });
  },
);

test("named selection uses each protocol's native format and ends with no tools", async () => {
  await verify(
    "",
    { ...options, cases: [{ ...lookup, toolChoice: "named" }] },
    (engine, id, requests) => {
      expect(engine.getRun(id)?.casePassed).toBe(8);
      for (const r of requests) {
        const first = (r.messages ?? r.input)?.length === 1;
        expect(r.tool_choice).toEqual(
          !first
            ? "none"
            : r.messages
              ? { type: "function", function: { name: "lookup" } }
              : { type: "function", name: "lookup" },
        );
      }
    },
  );
});

test("a prompt with the answer rejects an unsolicited tool call", async () => {
  await verify(
    "",
    {
      ...options,
      cases: [{ id: "provided", prompt: "Return abc", expectedText: "abc" }],
    },
    (engine, id, requests) => {
      expect(requests).toHaveLength(8);
      expect(engine.getRun(id)?.caseFailed).toBe(8);
      expect(
        engine
          .listCaseArtifacts(id)
          .every((a) => a.turns[1]?.toolResults.length === 0),
      ).toBe(true);
    },
  );
});

test("another tool consumes the random result before the final reply", async () => {
  await verify(
    "chain",
    {
      tools: [...options.tools, { ...options.tools[0], name: "submit" }],
      cases: [
        {
          ...lookup,
          calls: [
            ...lookup.calls,
            { name: "submit", arguments: { id: "{{code}}" }, output: "done" },
          ],
          expectedText: "done",
        },
      ],
    },
    (engine, id, requests) => {
      expect(engine.getRun(id)?.casePassed).toBe(8);
      expect(requests).toHaveLength(24);
      for (const a of engine.listCaseArtifacts(id)) {
        expect(a.turns[2]?.toolResults[0]?.toolCallId).toBe("next-id");
        expect(a.turns[3]?.content).toBe("done");
      }
    },
  );
});

test("turn timeouts keep failed traces for SDK and raw drivers", async () => {
  await verify("timeout", { ...options, timeoutMs: 100 }, (engine, id) => {
    const run = engine.getRun(id)!;
    expect(run.caseFailed).toBe(8);
    expect(engine.listCaseArtifacts(id)).toHaveLength(8);
    for (const c of run.cases) {
      expect(c.assertions[0]?.message).toBe("Turn timed out after 100ms");
    }
  });
});

test("Chat SDK records each complete tool stream before EOF and still rejects a missing DONE", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as FixtureRequest & { model: string };
      const response = reply(body, "", "turn-" + body.messages!.length);
      const text = await response.text();
      if (body.model === "missing-end") {
        return new Response(text.replace("data: [DONE]\n\n", ""), {
          headers: response.headers,
        });
      }
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(text));
          },
        }),
        { headers: response.headers },
      );
    },
  });
  const dir = mkdtempSync(join(tmpdir(), "rp-chat-stream-"));
  const engine = new RelayAuditEngine({
    storeOptions: { dataDir: dir, dbPath: join(dir, "test.db") },
  });
  try {
    const handle = await engine.startRun(
      RunPlanInputSchema.parse({
        baseUrl: server.url.origin,
        apiKey: "fixture",
        models: ["delayed-eof", "missing-end"],
        protocols: ["openai-chat"],
        drivers: ["openai-sdk"],
        scenarios: {
          ...options,
          timeoutMs: 3000,
          cases: [{ ...lookup, streams: [true] }],
        },
      }),
    );
    await handle.done;
    const cases = engine.getRun(handle.runId)!.cases;
    const complete = cases.find((c) => c.model === "delayed-eof")!;
    const missing = cases.find((c) => c.model === "missing-end")!;
    expect(complete.status).toBe("passed");
    expect(complete.wireIds).toHaveLength(2);
    const wires = engine.getWireExchanges(handle.runId, complete.caseId);
    expect(wires.map((w) => w.id)).toEqual(complete.wireIds);
    expect(wires.map((w) => w.responseHeaders["x-request-id"])).toEqual([
      "turn-1",
      "turn-3",
    ]);
    const second = JSON.parse(wires[1]!.requestBodyPreview);
    expect(second.messages[1].reasoning_content).toBe(
      "synthetic lookup context",
    );
    expect(missing.status).toBe("failed");
    expect(missing.assertions.at(-1)?.message).toContain("incomplete SSE");
  } finally {
    await engine.dispose();
    await server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("anthropic-sdk and gemini-sdk run multi-turn JSON and SSE tool scenarios end-to-end", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const body = (await req.json()) as Record<string, unknown>;
      if (path.endsWith("/messages")) {
        const msgs = (body.messages ?? []) as Array<{ content: unknown[] }>;
        const toolResult = msgs
          .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
          .find(
            (b) =>
              b &&
              typeof b === "object" &&
              (b as Record<string, unknown>).type === "tool_result",
          ) as { content?: string } | undefined;
        const val = toolResult?.content;
        const headers = { "x-request-id": `ant-${msgs.length}` };
        if (!body.stream) {
          return Response.json(
            {
              id: "msg_sc1",
              type: "message",
              role: "assistant",
              model: body.model,
              content: val
                ? [{ type: "text", text: val }]
                : [
                    {
                      type: "tool_use",
                      id: "toolu_sc1",
                      name: "lookup",
                      input: { id: "abc" },
                    },
                  ],
              stop_reason: val ? "end_turn" : "tool_use",
              usage: { input_tokens: 10, output_tokens: 4 },
            },
            { headers },
          );
        }
        const frames = [
          {
            event: "message_start",
            data: {
              type: "message_start",
              message: {
                id: "msg_sc_sse",
                type: "message",
                role: "assistant",
                model: body.model,
                content: [],
                stop_reason: null,
                usage: { input_tokens: 10, output_tokens: 0 },
              },
            },
          },
          ...(val
            ? [
                {
                  event: "content_block_start",
                  data: {
                    type: "content_block_start",
                    index: 0,
                    content_block: { type: "text", text: "" },
                  },
                },
                {
                  event: "content_block_delta",
                  data: {
                    type: "content_block_delta",
                    index: 0,
                    delta: { type: "text_delta", text: val },
                  },
                },
                {
                  event: "content_block_stop",
                  data: { type: "content_block_stop", index: 0 },
                },
              ]
            : [
                {
                  event: "content_block_start",
                  data: {
                    type: "content_block_start",
                    index: 0,
                    content_block: {
                      type: "tool_use",
                      id: "toolu_sc_sse",
                      name: "lookup",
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
                      partial_json: '{"id":"abc"}',
                    },
                  },
                },
                {
                  event: "content_block_stop",
                  data: { type: "content_block_stop", index: 0 },
                },
              ]),
          {
            event: "message_delta",
            data: {
              type: "message_delta",
              delta: { stop_reason: val ? "end_turn" : "tool_use" },
              usage: { output_tokens: 4 },
            },
          },
          { event: "message_stop", data: { type: "message_stop" } },
        ]
          .map((f) => `event: ${f.event}\ndata: ${JSON.stringify(f.data)}\n\n`)
          .join("");
        return new Response(frames, {
          headers: { ...headers, "content-type": "text/event-stream" },
        });
      }

      // Gemini endpoint
      const contents = (body.contents ?? []) as Array<{ parts?: unknown[] }>;
      const fnResp = contents
        .flatMap((c) => (Array.isArray(c.parts) ? c.parts : []))
        .find(
          (p) =>
            p &&
            typeof p === "object" &&
            "functionResponse" in (p as Record<string, unknown>),
        ) as
        { functionResponse?: { response?: { result?: string } } } | undefined;
      const val = fnResp?.functionResponse?.response?.result;
      const payload = {
        candidates: [
          {
            content: {
              role: "model",
              parts: val
                ? [{ text: val }]
                : [{ functionCall: { name: "lookup", args: { id: "abc" } } }],
            },
            finishReason: "STOP",
          },
        ],
        usageMetadata: {
          promptTokenCount: 10,
          candidatesTokenCount: 4,
          totalTokenCount: 14,
        },
      };
      const headers = { "x-request-id": `gem-${contents.length}` };
      if (path.includes(":streamGenerateContent")) {
        return new Response(`data: ${JSON.stringify(payload)}\n\n`, {
          headers: { ...headers, "content-type": "text/event-stream" },
        });
      }
      return Response.json(payload, { headers });
    },
  });
  const dir = mkdtempSync(join(tmpdir(), "rp-sdk-scenarios-"));
  const engine = new RelayAuditEngine({
    storeOptions: { dataDir: dir, dbPath: join(dir, "test.db") },
  });
  try {
    const handle = await engine.startRun(
      RunPlanInputSchema.parse({
        baseUrl: server.url.origin,
        apiKey: "fixture-key",
        models: ["multi-model"],
        protocols: ["anthropic-messages", "gemini-generate"],
        drivers: ["anthropic-sdk", "gemini-sdk"],
        scenarios: {
          ...options,
          cases: [{ ...lookup, streams: [false, true] }],
        },
      }),
    );
    await handle.done;
    const run = engine.getRun(handle.runId)!;
    expect(run.cases).toHaveLength(4);
    expect(
      run.cases
        .filter((c) => c.status !== "passed")
        .map((c) => [c.caseId, c.assertions.at(-1)?.message]),
    ).toEqual([]);
    expect(run.casePassed).toBe(4);
    for (const c of run.cases) {
      expect(c.wireIds).toHaveLength(2);
      const art = engine.getCaseArtifact(handle.runId, c.caseId)!;
      expect(art.objectivePassed).toBe(true);
    }
  } finally {
    await engine.dispose();
    await server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

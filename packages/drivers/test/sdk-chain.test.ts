import { test, expect } from "bun:test";
import {
  CodexSdkDriver,
  ClaudeAgentSdkDriver,
  type LongTaskSpec,
} from "../src/index.ts";

const task: LongTaskSpec = {
  template: "cursor-chain",
  steps: 1,
  contextPressureTokens: 0,
  stepTimeoutMs: 2000,
  thinkingEnabled: false,
  thinkingEffort: "medium",
  thinkingBudgetTokens: 1024,
};
const context = {
  model: "test",
  caseId: "fake-chain",
  runId: "test-run",
  apiKey: "only-in-proxy",
  proxyBaseUrl: "http://localhost:65534/r",
  signal: new AbortController().signal,
};
type PageEvents = (page: { id: string }) => object[];
const started = (item: object) => ({ type: "item.started", item });
const completed = (item: object) => ({ type: "item.completed", item });
const exec = { type: "tool_call", tool: "exec", id: "outer" };
const wrapped: PageEvents = (page) => {
  const outer = { ...exec, id: "exec-" + page.id };
  return [
    started(outer),
    started({ ...page, status: "in_progress" }),
    completed(page),
    completed(outer),
  ];
};
async function codex(
  phase: string,
  {
    spec = task,
    pageEvents = (page) => [completed(page)],
    preambleEvents = [],
    cancel = false,
  }: {
    spec?: LongTaskSpec;
    pageEvents?: PageEvents;
    preambleEvents?: object[];
    cancel?: boolean;
  } = {},
) {
  const controller = new AbortController();
  let url = "";
  class Codex {
    constructor(options: {
      config: { mcp_servers: { inventory: { url: string } } };
    }) {
      url = options.config.mcp_servers.inventory.url;
    }
    startThread() {
      return {
        async runStreamed(prompt: string) {
          async function* events() {
            yield* preambleEvents;
            let cursor = prompt.match(/cursor (C\d+)/)?.[1];
            let receipt: string | undefined;
            let total = 0;
            for (let i = 1; i <= spec.steps; i++) {
              const response = await fetch(url, {
                method: "POST",
                body: JSON.stringify({
                  jsonrpc: "2.0",
                  method: "tools/call",
                  id: i,
                  params: { name: "read_page", arguments: { cursor } },
                }),
              });
              const body = (await response.json()) as {
                result: { content: { text: string }[] };
              };
              const output = JSON.parse(body.result.content[0]!.text);
              const page = {
                type: "mcp_tool_call",
                server: "inventory",
                tool: "read_page",
                arguments: { cursor },
                id: "call" + i,
                status: "completed",
              };
              yield* pageEvents(page);
              cursor = output.next_cursor;
              receipt = output.receipt;
              total += output.units ?? 0;
            }
            if (cancel) controller.abort();
            const text =
              spec.template === "inventory-sum"
                ? receipt + ":" + total
                : receipt;
            yield completed({ type: "agent_message", text, phase });
            yield {
              type: "turn.completed",
              usage: { input_tokens: 30, output_tokens: 9 },
            };
          }
          return { events: events() };
        },
      };
    }
  }
  const driver = new CodexSdkDriver(async () => ({ Codex }));
  const result = await driver.executeLongTask(
    { ...context, signal: controller.signal, protocol: "openai-responses" },
    spec,
  );
  return { result, url };
}
for (const template of ["cursor-chain", "inventory-sum"] as const) {
  test(`Codex ${template} counts each read_page once when exec also completes`, async () => {
    const { result } = await codex("final_answer", {
      spec: { ...task, template, steps: 2 },
      pageEvents: wrapped,
    });
    expect(result.error).toBeUndefined();
    expect(result.completed).toBe(true);
    expect(result.stepsExecuted).toBe(2);
    expect(result.steps.map((step) => step.action)).toEqual([
      "tool_call",
      "tool_call",
      "answer",
    ]);
    expect(
      result.artifact?.turns.flatMap((t) => t.toolCalls.map((c) => c.id)),
    ).toEqual(["call1", "call2"]);
  });
}
const invalidEvents: [string, PageEvents][] = [
  ["unpaired exec after direct MCP", (p) => [completed(p), completed(exec)]],
  ["standalone exec", (p) => [completed(p), started(exec), completed(exec)]],
  [
    "duplicate exec completion",
    (p) => [started(exec), completed(p), completed(exec), completed(exec)],
  ],
  [
    "mismatched exec ID",
    (p) => [started(exec), completed(p), completed({ ...exec, id: "other" })],
  ],
  [
    "other tool",
    (p) => [started(exec), completed(p), completed({ ...exec, tool: "other" })],
  ],
  ["unfinished exec", (p) => [started(exec), completed(p)]],
  [
    "failed exec",
    (p) => [
      started(exec),
      completed(p),
      completed({ ...exec, error: { message: "failed" } }),
    ],
  ],
];
for (const [fault, pageEvents] of invalidEvents) {
  test(`Codex rejects ${fault} even when the correct page was read`, async () => {
    const { result } = await codex("final_answer", { pageEvents });
    expect(result.stepsExecuted).toBe(1);
    expect(result.completed).toBe(false);
    expect(result.error).toContain("tool_call");
  });
}
test("Codex allows pre-first-page discovery exec before exec-wrapped read_page calls", async () => {
  const discover1 = { ...exec, id: "discover-1" };
  const discover2 = { ...exec, id: "discover-2" };
  for (const preambleEvents of [
    [started(discover1), completed(discover1)],
    [
      started(discover1),
      completed(discover1),
      started(discover2),
      completed(discover2),
    ],
  ]) {
    const { result } = await codex("final_answer", {
      spec: { ...task, steps: 2 },
      preambleEvents,
      pageEvents: wrapped,
    });
    expect(result.error).toBeUndefined();
    expect(result.completed).toBe(true);
    expect(result.stepsExecuted).toBe(2);
    expect(
      result.artifact?.turns.flatMap((t) => t.toolCalls.map((c) => c.id)),
    ).toEqual(["call1", "call2"]);
  }
});
test("Codex rejects excessive, failed, unpaired, or post-page empty exec calls", async () => {
  const d1 = { ...exec, id: "d1" };
  const d2 = { ...exec, id: "d2" };
  const d3 = { ...exec, id: "d3" };
  const tooMany = await codex("final_answer", {
    preambleEvents: [
      started(d1),
      completed(d1),
      started(d2),
      completed(d2),
      started(d3),
      completed(d3),
    ],
    pageEvents: wrapped,
  });
  expect(tooMany.result.completed).toBe(false);
  expect(tooMany.result.error).toContain("tool_call");

  const failedDiscover = await codex("final_answer", {
    preambleEvents: [
      started(d1),
      completed({ ...d1, error: { message: "boom" } }),
    ],
    pageEvents: wrapped,
  });
  expect(failedDiscover.result.completed).toBe(false);
  expect(failedDiscover.result.error).toContain("tool_call");

  const unpairedDiscover = await codex("final_answer", {
    preambleEvents: [completed(d1)],
    pageEvents: wrapped,
  });
  expect(unpairedDiscover.result.completed).toBe(false);
  expect(unpairedDiscover.result.error).toContain("tool_call");

  const postPageEmptyExec = await codex("final_answer", {
    pageEvents: (page) => [
      ...wrapped(page),
      started({ ...exec, id: "after-" + page.id }),
      completed({ ...exec, id: "after-" + page.id }),
    ],
  });
  expect(postPageEmptyExec.result.completed).toBe(false);
  expect(postPageEmptyExec.result.error).toContain("tool_call");
});
test("Codex rejects a reused exec ID across separate read_page calls", async () => {
  const { result } = await codex("final_answer", {
    spec: { ...task, steps: 2 },
    pageEvents: (page) => [started(exec), completed(page), completed(exec)],
  });
  expect(result.stepsExecuted).toBe(2);
  expect(result.completed).toBe(false);
  expect(result.error).toContain("tool_call");
});
test("Codex must reject a receipt present only in commentary or a partial answer", async () => {
  expect((await codex("final_answer")).result.completed).toBe(true);
  for (const phase of ["commentary", "partial_answer"])
    expect((await codex(phase)).result.completed).toBe(false);
});
test("cancellation releases the task tool server and cannot be converted into success by a late SDK answer", async () => {
  const { result, url } = await codex("final_answer", { cancel: true });
  expect(result.completed).toBe(false);
  expect(result.stepsExecuted).toBe(1);
  expect(result.error).toContain("cancelled");
  await expect(fetch(url)).rejects.toThrow();
});
test("Claude terminal error usage is included even when no previous assistant event reported it", async () => {
  const driver = new ClaudeAgentSdkDriver(async () => ({
    async *query() {
      yield {
        type: "result",
        subtype: "error_max_turns",
        is_error: true,
        usage: { input_tokens: 314, output_tokens: 42 },
      };
    },
  }));
  const result = await driver.executeLongTask(
    { ...context, protocol: "anthropic-messages" },
    task,
  );
  expect(result.completed).toBe(false);
  expect(result.totalUsage).toMatchObject({
    inputTokens: 314,
    outputTokens: 42,
  });
});
test("symptom: Codex sandbox env omits NO_PROXY loopback bypass causing HTTP 502 via macOS system proxy on local MCP", async () => {
  let seenEnv: Record<string, string> | undefined;
  class Codex {
    constructor(options: { env?: Record<string, string> }) {
      seenEnv = options.env;
    }
    startThread() {
      return {
        async runStreamed() {
          async function* events() {
            yield { type: "turn.completed", usage: {} };
          }
          return { events: events() };
        },
      };
    }
  }
  const driver = new CodexSdkDriver(async () => ({ Codex }));
  await driver.executeLongTask(
    { ...context, protocol: "openai-responses" },
    task,
  );
  expect(seenEnv?.NO_PROXY?.split(",")).toEqual(
    expect.arrayContaining(["127.0.0.1", "localhost", "::1"]),
  );
  expect(seenEnv?.no_proxy?.split(",")).toEqual(
    expect.arrayContaining(["127.0.0.1", "localhost", "::1"]),
  );
});

test("Codex preserves cached_input_tokens, cache_write_input_tokens, and reasoning_output_tokens from turn.completed", async () => {
  class Codex {
    constructor(
      private readonly options: {
        config: { mcp_servers?: { inventory?: { url: string } } };
      },
    ) {}
    startThread() {
      const mcpUrl = this.options.config.mcp_servers?.inventory?.url;
      return {
        async run() {
          return {
            finalResponse: "OK",
            items: [],
            usage: {
              input_tokens: 8899,
              cached_input_tokens: 8834,
              cache_write_input_tokens: 0,
              output_tokens: 7,
              reasoning_output_tokens: 3,
            },
          };
        },
        async runStreamed(prompt: string) {
          async function* events() {
            const cursor = prompt.match(/cursor (C\d+)/)?.[1];
            const res = await fetch(mcpUrl!, {
              method: "POST",
              body: JSON.stringify({
                jsonrpc: "2.0",
                method: "tools/call",
                id: 1,
                params: { name: "read_page", arguments: { cursor } },
              }),
            });
            const body = (await res.json()) as {
              result: { content: { text: string }[] };
            };
            const output = JSON.parse(body.result.content[0]!.text);
            yield completed({
              type: "mcp_tool_call",
              server: "inventory",
              tool: "read_page",
              arguments: { cursor },
              id: "call1",
              status: "completed",
            });
            yield completed({
              type: "agent_message",
              text: output.receipt,
              phase: "final_answer",
            });
            yield {
              type: "turn.completed",
              usage: {
                input_tokens: 102505,
                cached_input_tokens: 93840,
                cache_write_input_tokens: 1200,
                output_tokens: 287,
                reasoning_output_tokens: 42,
              },
            };
          }
          return { events: events() };
        },
      };
    }
  }

  const driver = new CodexSdkDriver(async () => ({ Codex }));
  const longRes = await driver.executeLongTask(
    { ...context, protocol: "openai-responses" },
    task,
  );
  expect(longRes.completed).toBe(true);
  expect(longRes.totalUsage).toMatchObject({
    inputTokens: 102505,
    cacheReadInputTokens: 93840,
    cacheCreationInputTokens: 1200,
    outputTokens: 287,
    reasoningTokens: 42,
  });

  const promptRes = await driver.executePrompt(
    { ...context, protocol: "openai-responses" },
    {
      protocol: "openai-responses",
      model: "gpt-6.3-astra",
      messages: [{ role: "user", content: "ping" }],
    },
  );
  expect(promptRes.ok).toBe(true);
  expect(promptRes.usage).toMatchObject({
    inputTokens: 8899,
    cacheReadInputTokens: 8834,
    cacheCreationInputTokens: 0,
    outputTokens: 7,
    reasoningTokens: 3,
  });

  // Direct extractEventUsage checks for nested details & non-finite/negative rejection
  const { extractEventUsage } = await import("../src/shared/agent-helpers.ts");
  expect(
    extractEventUsage({
      prompt_tokens: 1200,
      completion_tokens: 40,
      prompt_tokens_details: { cached_tokens: 1000, cache_write_tokens: 100 },
      completion_tokens_details: { reasoning_tokens: 15 },
    }),
  ).toMatchObject({
    inputTokens: 1200,
    outputTokens: 40,
    cacheReadInputTokens: 1000,
    cacheCreationInputTokens: 100,
    reasoningTokens: 15,
  });
  expect(
    extractEventUsage({
      input_tokens: -5,
      cached_input_tokens: Number.NaN,
      output_tokens: Number.POSITIVE_INFINITY,
    }),
  ).toEqual({
    inputTokens: undefined,
    outputTokens: undefined,
    reasoningTokens: undefined,
    cacheCreationInputTokens: undefined,
    cacheReadInputTokens: undefined,
    totalTokens: undefined,
  });
});

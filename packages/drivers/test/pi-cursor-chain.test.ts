import { expect, test } from "bun:test";
import { PiAgentDriver, type LongTaskSpec } from "../src/index.ts";

const task: LongTaskSpec = {
  template: "cursor-chain",
  steps: 3,
  contextPressureTokens: 0,
  thinkingEnabled: true,
  thinkingEffort: "medium",
  thinkingBudgetTokens: 1024,
  stepTimeoutMs: 1000,
};
type Tool = {
  execute: (
    id: string,
    args: { cursor: string },
  ) => Promise<{ content: { text: string }[] }>;
};
type Options = {
  streamFn: (model: unknown, ctx: unknown, opts: object) => void;
  initialState: { model: { baseUrl: string }; tools: Tool[] };
};
async function simulate(fault: string, inventory = false) {
  const seen: string[] = [];
  class Agent {
    listener?: (event: unknown) => void;
    constructor(readonly opts: Options) {}
    subscribe(fn: (event: unknown) => void) {
      this.listener = fn;
      return () => {
        this.listener = undefined;
      };
    }
    async prompt(text: string) {
      let cursor = text.match(/cursor (C\d+)/)?.[1];
      let receipt: string | undefined;
      let sum = 0;
      const send = (content: object, stopReason: string) => {
        this.opts.streamFn(this.opts.initialState.model, {}, {});
        this.listener?.({
          type: "message_end",
          message: {
            role: "assistant",
            stopReason,
            content: [content],
            usage: { input: 9, output: 2 },
          },
        });
      };
      const tool = this.opts.initialState.tools[0]!;
      for (let n = 0; n < task.steps; n++) {
        if (!cursor) throw new Error("missing issued cursor");
        if (n === 1 && fault === "early") break;
        const id = fault === "duplicate" ? "same" : "call-" + n;
        const args = {
          cursor: n === 1 && fault === "wrong" ? "not-issued" : cursor,
        };
        send(
          { id, type: "toolCall", name: "read_page", arguments: args },
          "toolUse",
        );
        const result = await tool.execute(id, args);
        const v = JSON.parse(result.content[0]!.text);
        cursor = v.next_cursor;
        receipt = v.receipt;
        if (inventory) sum += v.units;
      }
      send(
        {
          type: "text",
          text: inventory
            ? receipt + ":" + (sum + (fault === "sum" ? 1 : 0))
            : fault === "receipt"
              ? "wrong receipt"
              : (receipt ?? "done"),
        },
        "stop",
      );
    }
  }
  const driver = new PiAgentDriver(async (name) =>
    name.endsWith("pi-agent-core")
      ? { Agent }
      : {
          streamSimple: (
            model: { baseUrl: string },
            _c: unknown,
            o: { apiKey: string; onResponse: (r: object) => void },
          ) => {
            seen.push(model.baseUrl + " " + o.apiKey);
            o.onResponse({
              status: 200,
              headers: { "x-request-id": "request-" + seen.length },
            });
          },
        },
  );
  const result = await driver.executeLongTask(
    {
      protocol: "openai-responses",
      model: "demo",
      caseId: "demo",
      runId: "run",
      apiKey: "private-fixture",
      proxyBaseUrl: "http://localhost:8001/r",
      signal: new AbortController().signal,
    },
    inventory ? { ...task, template: "inventory-sum" } : task,
  );
  return { result, seen };
}
test("Pi counts successful linked tool executions and verifies the separate final answer", async () => {
  const { result, seen } = await simulate("");
  expect(seen).toEqual(
    Array(4).fill("http://localhost:8001/r/v1 lc-proxy-managed"),
  );
  expect(result).toMatchObject({
    objectivePassed: true,
    completed: true,
    stepsExecuted: 3,
    targetSteps: 3,
    totalUsage: { inputTokens: 36, outputTokens: 8 },
  });
  expect(result.artifact?.turns.at(-1)?.requestId).toBe("request-4");
  expect(result.artifact?.turns.flatMap((t) => t.toolResults).length).toBe(3);
});
for (const [fault, completed] of [
  ["wrong", 1],
  ["duplicate", 1],
  ["early", 1],
  ["receipt", 3],
] as const) {
  test(
    "Pi cursor-chain fails on " + fault + " even after partial progress",
    async () => {
      const { result } = await simulate(fault);
      expect(result.stepsExecuted).toBe(completed);
      expect(result.objectivePassed).toBe(false);
      expect(result.completed).toBe(false);
      expect(result.artifact?.objectivePassed).toBe(false);
    },
  );
}

test("inventory chain rejects an incorrect sum even with all cursors and the correct final receipt", async () => {
  const ok = await simulate("", true);
  expect(ok.result.completed).toBe(true);
  const bad = await simulate("sum", true);
  expect(bad.result.stepsExecuted).toBe(3);
  expect(bad.result.completed).toBe(false);
  expect(bad.result.error).toContain("inventory total");
});

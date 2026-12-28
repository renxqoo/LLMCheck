import { randomInt } from "node:crypto";
import type {
  CaseTrajectoryArtifact,
  CursorDriver,
  UsageMetrics,
} from "@llmcheck/spec";
import type {
  AgentStepRecord,
  DriverExecutionContext,
  LongTaskResult,
  LongTaskSpec,
} from "./types.ts";

export const pageTool = {
  name: "read_page",
  description:
    "Read a single page using its exact cursor. Returns next_cursor for the next call, or a receipt at the end.",
  inputSchema: {
    type: "object",
    properties: { cursor: { type: "string" } },
    required: ["cursor"],
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false,
  },
};

export function createCursorChain(
  driver: CursorDriver,
  ctx: DriverExecutionContext,
  task: LongTaskSpec,
) {
  const started = performance.now();
  const steps: AgentStepRecord[] = [];
  const turns: CaseTrajectoryArtifact["turns"] = [];
  const cursors = new Set<string>();
  const callIds = new Set<string>();
  const observed: { id: string; cursor: string }[] = [];
  const executed: string[] = [];
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let last = started;
  let failure: string | undefined;
  let matched = false;
  function nextCursor() {
    let key: string;
    do {
      key = "C" + randomInt(100000, 1000000);
    } while (cursors.has(key));
    cursors.add(key);
    return key;
  }
  let cursor = nextCursor();
  const receipt = "END" + randomInt(100000, 1000000);
  const sumMode = task.template === "inventory-sum";
  let total = 0;
  const prompt =
    "Use read_page starting with cursor " +
    cursor +
    ". After every next_cursor call read_page once with that new cursor. Continue until you get receipt, then " +
    (sumMode
      ? "sum all units from every page, including the final page. Return only the receipt, a colon and the grand total in decimal."
      : "return only the receipt string.") +
    " No extra text. Call only read_page once per turn.";
  turns.push({
    role: "user",
    stepIndex: 0,
    content: prompt,
    toolCalls: [],
    toolResults: [],
    durationMs: 0,
  });
  function fail(reason: string, abort = true) {
    failure ??= reason;
    if (abort) controller.abort();
  }
  const cancel = () => fail("Task cancelled");
  function arm() {
    clearTimeout(timer);
    timer = setTimeout(
      () => fail("Step " + (executed.length + 1) + " timed out"),
      task.stepTimeoutMs,
    );
  }
  ctx.signal.addEventListener("abort", cancel, { once: true });
  if (ctx.signal.aborted) cancel();
  arm();
  function reject(message: string): never {
    fail(message);
    throw new Error(message);
  }
  function readCursor(input: unknown) {
    if (
      !input ||
      typeof input !== "object" ||
      !("cursor" in input) ||
      typeof input.cursor !== "string" ||
      Object.keys(input).length !== 1
    )
      return reject("Expected exactly one cursor argument");
    return input.cursor;
  }
  function observe(id: string, input: unknown) {
    const value = readCursor(input);
    if (
      !id?.trim() ||
      callIds.has(id) ||
      observed.length >= task.steps ||
      value !== (executed[observed.length] ?? cursor) ||
      observed.length > executed.length
    )
      return reject("Invalid, repeated or out-of-order read_page call");
    callIds.add(id);
    const turn = turns[observed.length + 1];
    if (turn?.toolCalls[0] && turn.toolResults[0]) {
      turn.toolCalls[0].id = id;
      turn.toolResults[0].toolCallId = id;
    }
    observed.push({ id, cursor: value });
  }
  type Trace = {
    usage?: UsageMetrics;
    statusCode?: number;
    requestId?: string;
    content?: string;
  };
  function record(output: string | undefined, trace: Trace) {
    const i = steps.length;
    const now = performance.now();
    const durationMs = Math.round(now - last);
    last = now;
    const id = observed[i]?.id ?? "page-" + (i + 1);
    const step: AgentStepRecord = {
      stepIndex: i,
      action: output ? "tool_call" : "answer",
      toolCallsCount: output ? 1 : 0,
      durationMs,
      ok: !failure,
      usage: trace.usage ?? {},
      summary:
        failure ?? (output ? "Matched cursor " + (i + 1) : "Receipt matched"),
      error: failure,
    };
    turns.push({
      stepIndex: i,
      role: "assistant",
      content: trace.content ?? "",
      statusCode: trace.statusCode,
      requestId: trace.requestId,
      durationMs,
      toolCalls: output
        ? [
            {
              id,
              name: pageTool.name,
              argumentsRaw: JSON.stringify({ cursor }),
              jsonValid: true,
            },
          ]
        : [],
      toolResults: output
        ? [{ toolCallId: id, toolName: pageTool.name, output }]
        : [],
    });
    steps.push(step);
    ctx.onStep?.(step);
  }
  function invoke(input: unknown, trace: Trace = {}, id?: string) {
    controller.signal.throwIfAborted();
    if (
      executed.length >= task.steps ||
      readCursor(input) !== cursor ||
      (id !== undefined && observed[executed.length]?.id !== id)
    )
      return reject("Out-of-order cursor");
    executed.push(cursor);
    const next = nextCursor();
    const units = sumMode ? randomInt(1, 21) : undefined;
    total += units ?? 0;
    const output = JSON.stringify(
      executed.length === task.steps
        ? { receipt, units }
        : { next_cursor: next, units },
    );
    record(output, trace);
    cursor = next;
    arm();
    return { content: [{ type: "text", text: output }] };
  }
  function answer(content: string, trace: Trace = {}) {
    if (
      !failure &&
      (matched ||
        observed.length !== task.steps ||
        executed.length !== task.steps ||
        content.trim() !== (sumMode ? receipt + ":" + total : receipt))
    )
      fail(
        sumMode
          ? "Missing steps or incorrect receipt or inventory total"
          : "Missing steps or incorrect final receipt",
        false,
      );
    matched = !failure;
    record(undefined, { ...trace, content });
  }
  function result(totalUsage: UsageMetrics): LongTaskResult {
    const valid = executed.length;
    const passed =
      !failure &&
      !ctx.signal.aborted &&
      matched &&
      valid === task.steps &&
      observed.length === valid &&
      steps.length === task.steps + 1;
    const summary =
      valid +
      "/" +
      task.steps +
      " cursor calls, " +
      (passed ? "receipt matched" : (failure ?? "missing final receipt"));
    return {
      completed: passed,
      stepsExecuted: valid,
      targetSteps: task.steps,
      steps,
      objectivePassed: passed,
      objectiveSummary: summary,
      totalUsage,
      totalDurationMs: performance.now() - started,
      error: passed ? undefined : summary,
      artifact: {
        runId: ctx.runId,
        caseId: ctx.caseId,
        template: task.template,
        driver,
        protocol: ctx.protocol,
        model: ctx.model,
        turns,
        fileDiffs: [],
        objectivePassed: passed,
        verificationOutput: summary,
        createdAt: new Date().toISOString(),
      },
    };
  }
  function dispose() {
    clearTimeout(timer);
    ctx.signal.removeEventListener("abort", cancel);
  }
  return {
    prompt,
    controller,
    observe,
    invoke,
    answer,
    fail,
    result,
    dispose,
    get count() {
      return executed.length;
    },
  };
}
export type CursorChain = ReturnType<typeof createCursorChain>;

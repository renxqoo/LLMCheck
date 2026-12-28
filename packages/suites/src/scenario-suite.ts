import { randomInt } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  assistantMessage,
  diagnoseResponseIssue,
  estimateTokensLocal,
  mergeUsage,
  streamFailure,
  type NormalizedMessage,
  type NormalizedRequest,
  type NormalizedResponse,
} from "@llmcheck/protocols";
import { driverSupportsProtocol, usesAdaptiveThinking } from "@llmcheck/spec";
import type {
  AssertionResult,
  CaseTrajectoryArtifact,
  ErrorDiagnostic,
  ProtocolId,
  RunPlanInput,
  Scenario,
  ScenarioOptions,
  ScenarioThinkingMode,
  UsageMetrics,
  WireExchange,
} from "@llmcheck/spec";
import {
  deriveStatusFromAssertions,
  type SuiteCaseDefinition,
  type SuiteCaseOutcome,
  type SuiteExecutionContext,
} from "./types.ts";

export function buildScenarioCases(
  options: ScenarioOptions,
  plan: RunPlanInput,
  protocol: ProtocolId,
  model: string,
): SuiteCaseDefinition[] {
  const cases: SuiteCaseDefinition[] = [];
  for (const item of options.cases) {
    if (item.protocols && !item.protocols.includes(protocol)) continue;
    const totalSteps = item.calls.length + 1;
    const estimatedTokens =
      totalSteps *
      (estimateTokensLocal(
        item.prompt +
          JSON.stringify(item.useTools ? options.tools : []) +
          JSON.stringify(item.calls),
      ) +
        (plan.modelParams?.maxTokens ?? 768));
    for (const driver of plan.drivers) {
      if (
        driver !== "raw" &&
        driver !== "openai-sdk" &&
        driver !== "anthropic-sdk" &&
        driver !== "gemini-sdk"
      )
        continue;
      if (!driverSupportsProtocol(driver, protocol)) continue;
      for (const thinking of item.thinkingModes) {
        const suffix = thinking === "default" ? "" : "." + thinking;
        for (const stream of item.streams) {
          const mode = stream ? "stream" : "json";
          cases.push({
            suiteId: "scenario",
            caseId: `scenario.${protocol}.${driver}.${item.id}.${mode}${suffix}`,
            title: `[${protocol}/${driver}] ${item.id} (${mode}, ${thinking})`,
            protocol,
            model,
            driver,
            totalSteps,
            estimatedTokens,
            run: (ctx) => runScenario(ctx, options, item, stream, thinking),
          });
        }
      }
    }
  }
  return cases;
}

function embeddedErrorMessage(issue: ErrorDiagnostic, body: unknown) {
  const code =
    body && typeof body === "object" && "code" in body ? body.code : undefined;
  return typeof code === "string" && /^[a-z0-9_.-]{1,64}$/i.test(code)
    ? issue.why + " (" + code + ")"
    : issue.why;
}

function checkTurn(
  response: NormalizedResponse,
  expected: Scenario["calls"][number] | undefined,
  answer: string,
  stream: boolean,
  wire: WireExchange | undefined,
  usedIds: Set<string>,
): string | undefined {
  if (!response.ok || response.aborted)
    return `Request failed (HTTP ${response.statusCode})`;
  if (
    response.protocol === "openai-responses" &&
    response.rawFinishReason !== "completed"
  )
    return "Responses did not complete";
  if (stream) {
    const failure = streamFailure(response);
    if (failure) return failure;
    const sse = wire?.sseStats;
    if (
      !sse?.isEventStream ||
      sse.invalidJsonFrames ||
      sse.utf8ReplacementCount ||
      (response.protocol === "openai-chat" && !sse.hasDoneSentinel)
    ) {
      return "Invalid or incomplete SSE stream";
    }
  }
  if (!expected) {
    if (response.toolCalls.length)
      return "Unexpected tool call instead of final answer";
    if (response.finishReason !== "stop") return "Answer stopped abnormally";
    if (response.text.trim() !== answer) return "Final answer mismatch";
    return;
  }
  const [tool] = response.toolCalls;
  if (
    response.finishReason !== "tool_calls" ||
    response.toolCalls.length !== 1 ||
    !tool
  )
    return "Expected exactly one tool call";
  if (tool.name !== expected.name)
    return `Expected tool ${expected.name}, received ${tool.name}`;
  if (
    tool.missingCallId ||
    !tool.id.trim() ||
    (response.protocol !== "gemini-generate" && usedIds.has(tool.id))
  )
    return "Missing or repeated tool call ID";
  if (
    !tool.jsonValid ||
    !isDeepStrictEqual(tool.argumentsParsed, expected.arguments)
  )
    return "Tool arguments mismatch";
}

async function executeTurn(
  ctx: SuiteExecutionContext,
  request: NormalizedRequest,
  timeoutMs: number,
) {
  const driver = ctx.driverRegistry.get(ctx.driverId);
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), timeoutMs);
  const signal = AbortSignal.any([ctx.signal, deadline.signal]);
  const started = performance.now();
  const before = ctx.getWireExchanges().length;
  let response: NormalizedResponse;
  let failure: string | undefined;
  try {
    response = await driver.executePrompt({ ...ctx, signal }, request);
    if (
      request.stream &&
      response.ok &&
      (ctx.driverId === "openai-sdk" ||
        ctx.driverId === "anthropic-sdk" ||
        ctx.driverId === "gemini-sdk")
    )
      await ctx.waitForWire(before, signal);
  } catch (err) {
    failure = err instanceof Error ? err.message : String(err);
    response = {
      protocol: ctx.protocol,
      ok: false,
      statusCode: 0,
      text: "",
      toolCalls: [],
      usage: {},
      rawBodyText: "",
      headers: {},
      totalMs: performance.now() - started,
      aborted: signal.aborted,
    };
  } finally {
    clearTimeout(timer);
  }
  if (deadline.signal.aborted) failure = `Turn timed out after ${timeoutMs}ms`;
  return {
    response,
    failure,
    wire: ctx.getWireExchanges().slice(before).at(-1),
  };
}

async function runScenario(
  ctx: SuiteExecutionContext,
  options: ScenarioOptions,
  item: Scenario,
  stream: boolean,
  thinkingMode: ScenarioThinkingMode,
): Promise<SuiteCaseOutcome> {
  const code = String(randomInt(100000, 1000000));
  const receipt = String(randomInt(100000, 1000000));
  const render = (template: string) =>
    template.replaceAll("{{code}}", code).replaceAll("{{receipt}}", receipt);
  const budgetTokens = ctx.plan.thinking?.budgetTokens ?? 1024;
  const thinking =
    thinkingMode === "default"
      ? undefined
      : thinkingMode === "disabled"
        ? { enabled: false }
        : {
            enabled: true,
            effort: ctx.plan.thinking?.highEffort ?? "medium",
            budgetTokens,
          };
  const reasoningTokensByTurn: (number | null)[] = [];
  let thinkingConflict = false;
  const answer = render(item.expectedText);
  const calls = item.calls.map((step) => ({
    ...step,
    arguments: JSON.parse(
      render(JSON.stringify(step.arguments)),
    ) as typeof step.arguments,
  }));
  const history: NormalizedMessage[] = [{ role: "user", content: item.prompt }];
  const turns: CaseTrajectoryArtifact["turns"] = [
    {
      stepIndex: 0,
      role: "user",
      content: item.prompt,
      toolCalls: [],
      toolResults: [],
      durationMs: 0,
    },
  ];
  const assertions: AssertionResult[] = [];
  const diagnostics: ErrorDiagnostic[] = [];
  const requestIds: string[] = [];
  const usedIds = new Set<string>();
  let usage: UsageMetrics = {};
  let ttftMs: number | undefined;
  let waterfall: NormalizedResponse["waterfall"];
  for (let index = 0; index <= item.calls.length; index++) {
    ctx.signal.throwIfAborted();
    const expected = calls[index];
    const choice =
      item.toolChoice === "auto"
        ? "auto"
        : expected
          ? { name: expected.name }
          : "none";
    const { response, failure, wire } = await executeTurn(
      ctx,
      {
        ...ctx.plan.modelParams,
        thinking,
        maxTokens:
          ctx.plan.modelParams?.maxTokens ??
          (ctx.protocol === "anthropic-messages" &&
          thinking?.enabled &&
          !usesAdaptiveThinking(ctx.model)
            ? Math.max(1024, budgetTokens) + 512
            : 768),
        protocol: ctx.protocol,
        model: ctx.model,
        authScheme: ctx.authScheme,
        stream,
        messages: history,
        tools: item.useTools ? options.tools : undefined,
        toolChoice: choice,
        timeoutMs: options.timeoutMs,
      },
      options.timeoutMs,
    );
    reasoningTokensByTurn.push(response.usage.reasoningTokens ?? null);
    if (
      thinkingMode === "disabled" &&
      ((response.usage.reasoningTokens ?? 0) > 0 ||
        response.thinkingText?.trim())
    )
      thinkingConflict = true;
    const requestId = wire?.responseHeaders["x-request-id"];
    if (requestId) requestIds.push(requestId);
    const issue =
      !failure &&
      response.errorBody &&
      response.statusCode >= 200 &&
      response.statusCode < 300
        ? diagnoseResponseIssue({ protocol: ctx.protocol, response, wire })
        : undefined;
    if (issue) diagnostics.push(issue);
    const error = issue
      ? embeddedErrorMessage(issue, response.errorBody)
      : (failure ??
        checkTurn(response, expected, answer, stream, wire, usedIds));
    const summary =
      error ?? (expected ? `Matched ${expected.name}` : "Final answer matched");
    const durationMs = Math.round(response.totalMs);
    usage = mergeUsage(usage, response.usage);
    if (index === 0) {
      waterfall = response.waterfall;
      ttftMs = waterfall?.ttftMs ?? response.ttftMs;
    }
    const turn: CaseTrajectoryArtifact["turns"][number] = {
      role: "assistant",
      stepIndex: index,
      content: response.text,
      durationMs,
      wireId: wire?.id,
      requestId,
      statusCode: wire?.statusCode,
      toolCalls: response.toolCalls.map(
        ({ id, name, argumentsRaw, jsonValid }) => ({
          id,
          name,
          argumentsRaw,
          jsonValid,
        }),
      ),
      toolResults: [],
    };
    turns.push(turn);
    assertions.push({
      id: `turn_${index + 1}`,
      name: expected ? `Call ${expected.name}` : "Finish without another call",
      expected: expected
        ? JSON.stringify({ name: expected.name, arguments: expected.arguments })
        : answer,
      actual: turn.toolCalls.length
        ? JSON.stringify(turn.toolCalls)
        : response.text,
      severity: "error",
      passed: !error,
      message: summary,
      linkedWireIds: wire ? [wire.id] : undefined,
    });
    ctx.onStep?.({
      stepIndex: index,
      action: expected ? "tool_call" : "answer",
      toolCallsCount: turn.toolCalls.length,
      durationMs,
      usage: response.usage,
      ok: !error,
      summary,
      error,
    });
    const tool = response.toolCalls[0];
    if (error || !expected || !tool) break;
    usedIds.add(tool.id);
    const output = render(expected.output);
    turn.toolResults.push({ toolCallId: tool.id, toolName: tool.name, output });
    history.push(assistantMessage(response), {
      role: "tool",
      content: output,
      toolCallId: tool.id,
      toolName: tool.name,
    });
  }
  const objectivePassed = deriveStatusFromAssertions(assertions) === "passed";
  const resultMessage = assertions.at(-1)?.message;
  if (thinkingConflict)
    assertions.push({
      id: "disabled_reasoning_observed",
      name: "Explicitly disabled thinking",
      expected: "No reported reasoning tokens or thinking text",
      actual: JSON.stringify(reasoningTokensByTurn),
      severity: "warning",
      passed: false,
      message:
        "Reasoning was reported despite an explicit request to disable thinking",
    });
  const status = deriveStatusFromAssertions(assertions);
  ctx.saveArtifact?.({
    runId: ctx.runId,
    caseId: ctx.caseId,
    template: item.id,
    driver: ctx.driverId,
    protocol: ctx.protocol,
    model: ctx.model,
    turns,
    fileDiffs: [],
    objectivePassed,
    verificationOutput: resultMessage,
    createdAt: new Date().toISOString(),
  });
  return {
    status,
    assertions,
    diagnostics,
    usage,
    ttftMs,
    waterfall,
    artifactId: ctx.caseId,
    ruleId: "LC-SCENARIO-001",
    metrics: {
      stream,
      requestIds,
      stepsExecuted: reasoningTokensByTurn.length,
      toolsExecuted: turns.reduce(
        (count, t) => count + t.toolResults.length,
        0,
      ),
      thinkingMode,
      reasoningTokensByTurn,
      thinkingConflict,
    },
  };
}

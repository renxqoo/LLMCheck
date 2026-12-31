import { randomInt, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  assistantMessage,
  diagnoseResponseIssue,
  effectiveInputTokens,
  effectiveOutputTokens,
  estimateTokensLocal,
  mergeUsage,
  streamFailure,
  type NormalizedContentPart,
  type NormalizedMessage,
  type NormalizedRequest,
  type NormalizedResponse,
} from "@llmcheck/protocols";
import { driverSupportsProtocol, usesAdaptiveThinking } from "@llmcheck/spec";
import type {
  AiJudgeRef,
  AssertionResult,
  CaseAttachment,
  CaseMatrix,
  CaseTrajectoryArtifact,
  ErrorDiagnostic,
  ModelParams,
  ProtocolId,
  RunPlanInput,
  Scenario,
  ScenarioThinkingMode,
  TestSetCase,
  TestSetTool,
  ThinkingEffort,
  UsageMetrics,
  WireExchange,
} from "@llmcheck/spec";
import { runAiReview } from "./evaluators/ai-review.ts";
import { runSandboxCheck } from "./evaluators/sandbox-check.ts";
import { extractJsonFromText } from "./helpers/json-extract.ts";
import {
  evaluateDeclarativeRule,
  isSubsetMatch,
} from "./rules/rule-evaluator.ts";
import {
  deriveStatusFromAssertions,
  type SuiteCaseDefinition,
  type SuiteCaseOutcome,
  type SuiteExecutionContext,
} from "./types.ts";

export interface ScenarioBuildExtras {
  readonly defaultMatrix?: CaseMatrix;
  readonly defaultJudge?: AiJudgeRef;
  readonly defaultTimeoutMs?: number;
}

type UnifiedCase = Scenario | TestSetCase;

interface ExpandedVariant {
  readonly suffix: string;
  readonly label: string;
  readonly stream: boolean;
  readonly thinkingMode: ScenarioThinkingMode;
  readonly thinkingEffort?: ThinkingEffort;
  readonly modelParams?: ModelParams;
  readonly summary: Record<string, unknown>;
}

function mergeMatrix(
  base: CaseMatrix | undefined,
  override: CaseMatrix | undefined,
): CaseMatrix | undefined {
  if (!base && !override) return undefined;
  return {
    streams: override?.streams ?? base?.streams,
    thinkingModes: override?.thinkingModes ?? base?.thinkingModes,
    thinkingEfforts: override?.thinkingEfforts ?? base?.thinkingEfforts,
    temperatures: override?.temperatures ?? base?.temperatures,
    maxTokens: override?.maxTokens ?? base?.maxTokens,
    variants: override?.variants ?? base?.variants,
  };
}

function expandCaseVariants(
  item: UnifiedCase,
  defaultMatrix?: CaseMatrix,
): ExpandedVariant[] {
  const effectiveMatrix = mergeMatrix(defaultMatrix, item.matrix);
  const streams = effectiveMatrix?.streams ?? item.streams ?? [false];
  const thinkingModes = effectiveMatrix?.thinkingModes ??
    item.thinkingModes ?? ["default"];
  const efforts: Array<ThinkingEffort | undefined> = effectiveMatrix
    ?.thinkingEfforts?.length
    ? effectiveMatrix.thinkingEfforts
    : [undefined];
  const temps: Array<number | undefined> = effectiveMatrix?.temperatures?.length
    ? effectiveMatrix.temperatures
    : [undefined];
  const maxToks: Array<number | undefined> = effectiveMatrix?.maxTokens?.length
    ? effectiveMatrix.maxTokens
    : [undefined];
  const namedVariants = effectiveMatrix?.variants?.length
    ? effectiveMatrix.variants
    : [undefined];

  const out: ExpandedVariant[] = [];
  for (const variant of namedVariants) {
    for (const thinking of variant?.thinkingMode
      ? [variant.thinkingMode]
      : thinkingModes) {
      for (const effort of variant?.thinkingEffort
        ? [variant.thinkingEffort]
        : efforts) {
        for (const stream of variant?.stream !== undefined
          ? [variant.stream]
          : streams) {
          for (const temp of temps) {
            for (const maxT of maxToks) {
              const mode = stream ? "stream" : "json";
              const parts: string[] = [mode];
              if (thinking !== "default") parts.push(thinking);
              if (effort) parts.push(`eff_${effort}`);
              if (temp !== undefined)
                parts.push(`t${String(temp).replace(".", "_")}`);
              if (maxT !== undefined) parts.push(`mt${maxT}`);
              if (variant) parts.push(variant.id);

              const labelParts: string[] = [mode, thinking];
              if (effort) labelParts.push(`effort=${effort}`);
              if (temp !== undefined) labelParts.push(`temp=${temp}`);
              if (maxT !== undefined) labelParts.push(`maxTokens=${maxT}`);
              if (variant) labelParts.push(variant.label || variant.id);

              const mergedParams: ModelParams | undefined =
                item.modelParams ||
                variant?.modelParams ||
                temp !== undefined ||
                maxT !== undefined
                  ? {
                      ...item.modelParams,
                      ...variant?.modelParams,
                      ...(temp !== undefined ? { temperature: temp } : {}),
                      ...(maxT !== undefined ? { maxTokens: maxT } : {}),
                    }
                  : undefined;

              out.push({
                suffix: parts.join("."),
                label: labelParts.join(", "),
                stream,
                thinkingMode: thinking,
                thinkingEffort: effort,
                modelParams: mergedParams,
                summary: {
                  stream,
                  thinkingMode: thinking,
                  ...(effort ? { thinkingEffort: effort } : {}),
                  ...(temp !== undefined ? { temperature: temp } : {}),
                  ...(maxT !== undefined ? { maxTokens: maxT } : {}),
                  ...(variant ? { variantId: variant.id } : {}),
                },
              });
              if (out.length >= 24) return out;
            }
          }
        }
      }
    }
  }
  return out;
}

export function buildScenarioCases(
  options: {
    readonly timeoutMs: number;
    readonly tools: readonly TestSetTool[];
    readonly cases: readonly UnifiedCase[];
  },
  plan: RunPlanInput,
  protocol: ProtocolId,
  model: string,
  extras: ScenarioBuildExtras = {},
): SuiteCaseDefinition[] {
  const cases: SuiteCaseDefinition[] = [];
  for (const item of options.cases) {
    if (item.protocols && !item.protocols.includes(protocol)) continue;
    const hasAiReview = Boolean(
      item.aiReview && item.aiReview.enabled !== false,
    );
    const candidateSteps = item.calls.length + 1;
    const totalSteps = candidateSteps + (hasAiReview ? 1 : 0);
    const promptPreviewText =
      (item.system ?? "") +
      (item.prompt ?? "") +
      JSON.stringify(item.messages ?? []);
    const basePromptTokens = estimateTokensLocal(
      promptPreviewText +
        JSON.stringify(item.useTools ? options.tools : []) +
        JSON.stringify(item.calls),
      model,
    );
    const perStepMaxOut =
      item.modelParams?.maxTokens ?? plan.modelParams?.maxTokens ?? 768;
    const estimatedOutputTokens = candidateSteps * perStepMaxOut;
    const estimatedTokens = candidateSteps * (basePromptTokens + perStepMaxOut);
    const judgeRef = item.aiReview?.judge ?? extras.defaultJudge;
    const estimatedJudge = hasAiReview
      ? {
          model: judgeRef?.model,
          mode: judgeRef?.mode ?? (judgeRef?.targetName ? "target" : "self"),
          targetName: judgeRef?.targetName,
          protocol: judgeRef?.protocol,
          inputTokens: basePromptTokens + perStepMaxOut + 300,
          outputTokens: 256,
        }
      : undefined;

    const variants = expandCaseVariants(item, extras.defaultMatrix);

    for (const driver of plan.drivers) {
      if (
        driver !== "raw" &&
        driver !== "openai-sdk" &&
        driver !== "anthropic-sdk" &&
        driver !== "gemini-sdk"
      )
        continue;
      if (!driverSupportsProtocol(driver, protocol)) continue;
      for (const variant of variants) {
        const displayName = item.title?.trim() || item.id;
        const caseMaxOutputTokens: number | null | undefined =
          variant.modelParams?.maxTokens !== undefined
            ? variant.modelParams.maxTokens
            : variant.thinkingMode === "enabled"
              ? null
              : undefined;
        cases.push({
          suiteId: "scenario",
          caseId: `scenario.${protocol}.${driver}.${item.id}.${variant.suffix}`,
          title: `[${protocol}/${driver}] ${displayName} (${variant.label})`,
          protocol,
          model,
          driver,
          totalSteps,
          estimatedTokens,
          estimatedOutputTokens,
          ...(estimatedJudge ? { estimatedJudge } : {}),
          ...(caseMaxOutputTokens !== undefined
            ? { maxOutputTokens: caseMaxOutputTokens }
            : {}),
          required: item.required,
          weight: item.weight,
          tags: item.tags,
          run: (ctx) =>
            runScenario(
              ctx,
              {
                timeoutMs:
                  item.timeoutMs ??
                  extras.defaultTimeoutMs ??
                  options.timeoutMs,
                tools: options.tools,
              },
              item,
              variant,
              extras.defaultJudge,
            ),
        });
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

function createTemplateRenderer(): (template: string) => string {
  const code = String(randomInt(100000, 1000000));
  const receipt = String(randomInt(100000, 1000000));
  const uuid = randomUUID().slice(0, 12);
  const randCache = new Map<string, string>();
  return (template: string): string =>
    template
      .replaceAll("{{code}}", code)
      .replaceAll("{{receipt}}", receipt)
      .replaceAll("{{uuid}}", uuid)
      .replace(/\{\{randInt:(\d+):(\d+)\}\}/g, (full, loStr, hiStr) => {
        const cached = randCache.get(full);
        if (cached !== undefined) return cached;
        const lo = Number(loStr);
        const hi = Number(hiStr);
        const val =
          Number.isSafeInteger(lo) &&
          Number.isSafeInteger(hi) &&
          hi > lo &&
          hi - lo < 281_474_976_710_655
            ? String(randomInt(lo, hi + 1))
            : full;
        randCache.set(full, val);
        return val;
      });
}

function attachmentsToParts(
  text: string,
  attachments: readonly CaseAttachment[] | undefined,
): string | NormalizedContentPart[] {
  if (!attachments || attachments.length === 0) return text;
  const parts: NormalizedContentPart[] = [];
  if (text) parts.push({ type: "text", text });
  for (const att of attachments) {
    parts.push({
      type: att.type,
      mimeType: att.mimeType,
      data: att.data,
      url: att.url,
      filename: att.filename,
    });
  }
  return parts;
}

function buildInitialMessages(
  item: UnifiedCase,
  render: (s: string) => string,
): { messages: NormalizedMessage[]; promptText: string } {
  if (item.messages && item.messages.length > 0) {
    const messages: NormalizedMessage[] = item.messages.map((m) => ({
      role: m.role,
      content: attachmentsToParts(render(m.content), m.attachments),
    }));
    const promptText = item.messages
      .map((m) => `[${m.role}] ${render(m.content)}`)
      .join("\n");
    return { messages, promptText };
  }
  const renderedPrompt = render(item.prompt ?? "");
  return {
    messages: [
      {
        role: "user",
        content: attachmentsToParts(renderedPrompt, item.attachments),
      },
    ],
    promptText: renderedPrompt,
  };
}

function checkTurn(
  response: NormalizedResponse,
  expected: UnifiedCase["calls"][number] | undefined,
  answer: string | undefined,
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
    if (response.finishReason && response.finishReason !== "stop")
      return "Answer stopped abnormally";
    if (answer !== undefined && response.text.trim() !== answer)
      return "Final answer mismatch";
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
  const matchMode = expected.matchMode ?? "strict";
  const argsMatched =
    tool.jsonValid &&
    (matchMode === "subset"
      ? isSubsetMatch(tool.argumentsParsed, expected.arguments)
      : isDeepStrictEqual(tool.argumentsParsed, expected.arguments));
  if (!argsMatched) return "Tool arguments mismatch";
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
    response = await driver.executePrompt(
      { ...ctx, stallThresholdMs: ctx.rubric.thresholds.maxStallMs, signal },
      request,
    );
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
  options: {
    readonly timeoutMs: number;
    readonly tools: readonly TestSetTool[];
  },
  item: UnifiedCase,
  variant: ExpandedVariant,
  defaultJudge?: AiJudgeRef,
): Promise<SuiteCaseOutcome> {
  const render = createTemplateRenderer();
  const budgetTokens = ctx.plan.thinking?.budgetTokens ?? 1024;
  const thinking =
    variant.thinkingMode === "default"
      ? undefined
      : variant.thinkingMode === "disabled"
        ? { enabled: false }
        : {
            enabled: true,
            effort:
              variant.thinkingEffort ??
              ctx.plan.thinking?.highEffort ??
              "medium",
            budgetTokens,
          };
  const reasoningTokensByTurn: (number | null)[] = [];
  let thinkingConflict = false;
  const answer =
    item.expectedText !== undefined ? render(item.expectedText) : undefined;
  const calls = item.calls.map((step) => ({
    ...step,
    arguments: JSON.parse(
      render(JSON.stringify(step.arguments)),
    ) as typeof step.arguments,
  }));
  const { messages: initialMessages, promptText } = buildInitialMessages(
    item,
    render,
  );
  const systemPrompt = item.system ? render(item.system) : undefined;
  const history: NormalizedMessage[] = [...initialMessages];
  const turns: CaseTrajectoryArtifact["turns"] = initialMessages.map(
    (msg, idx) => ({
      stepIndex: idx,
      role: msg.role,
      content:
        typeof msg.content === "string"
          ? msg.content
          : msg.content
              .map((p) => (p.type === "text" ? (p.text ?? "") : `[${p.type}]`))
              .join(" "),
      toolCalls: [],
      toolResults: [],
      durationMs: 0,
    }),
  );

  const assertions: AssertionResult[] = [];
  const diagnostics: ErrorDiagnostic[] = [];
  const requestIds: string[] = [];
  const usedIds = new Set<string>();
  let usage: UsageMetrics = {};
  let ttftMs: number | undefined;
  let waterfall: NormalizedResponse["waterfall"];
  let finalResponseText = "";
  let finalThinkingText = "";
  let totalLatencyMs = 0;
  let lastTurnOk = false;

  const effectiveModelParams: ModelParams = {
    ...ctx.plan.modelParams,
    ...variant.modelParams,
  };

  for (let index = 0; index <= item.calls.length; index++) {
    ctx.signal.throwIfAborted();
    const expected = calls[index];
    const choice: NormalizedRequest["toolChoice"] =
      item.toolChoice === "named"
        ? expected
          ? { name: expected.name }
          : "none"
        : item.toolChoice === "required"
          ? expected
            ? "required"
            : "none"
          : item.toolChoice;

    const { response, failure, wire } = await executeTurn(
      ctx,
      {
        ...effectiveModelParams,
        thinking,
        maxTokens:
          effectiveModelParams.maxTokens ??
          (ctx.protocol === "anthropic-messages" &&
          thinking?.enabled &&
          !usesAdaptiveThinking(ctx.model)
            ? Math.max(1024, budgetTokens) + 512
            : 768),
        protocol: ctx.protocol,
        model: ctx.model,
        authScheme: ctx.authScheme,
        system: systemPrompt,
        systemRole: item.systemRole,
        stream: variant.stream,
        messages: history,
        tools:
          item.useTools && options.tools.length > 0
            ? [...options.tools]
            : undefined,
        toolChoice:
          item.useTools && options.tools.length > 0 ? choice : undefined,
        responseJsonSchema:
          index === item.calls.length ? item.responseJsonSchema : undefined,
        promptCache: item.promptCache,
        timeoutMs: options.timeoutMs,
      },
      options.timeoutMs,
    );
    reasoningTokensByTurn.push(response.usage.reasoningTokens ?? null);
    if (
      variant.thinkingMode === "disabled" &&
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
        checkTurn(response, expected, answer, variant.stream, wire, usedIds));
    const summary =
      error ??
      (expected
        ? `Matched ${expected.name}`
        : answer !== undefined
          ? "Final answer matched"
          : "Response completed");
    const durationMs = Math.round(response.totalMs);
    totalLatencyMs += durationMs;
    usage = mergeUsage(usage, response.usage, ctx.protocol);
    if (index === 0) {
      waterfall = response.waterfall;
      ttftMs = waterfall?.ttftMs ?? response.ttftMs;
    } else if (
      waterfall &&
      waterfall.decodeTps === undefined &&
      response.waterfall?.decodeTps !== undefined
    ) {
      waterfall = {
        ...waterfall,
        decodeTps: response.waterfall.decodeTps,
        tpotMs: response.waterfall.tpotMs,
      };
    }
    finalResponseText = response.text;
    if (response.thinkingText?.trim()) {
      finalThinkingText = finalThinkingText
        ? `${finalThinkingText}\n${response.thinkingText}`
        : response.thinkingText;
    }
    const turn: CaseTrajectoryArtifact["turns"][number] = {
      role: "assistant",
      stepIndex: index,
      content: response.text,
      thinkingText: response.thinkingText,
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
      name: expected
        ? `Call ${expected.name}`
        : answer !== undefined
          ? "Finish without another call"
          : "Complete response",
      expected: expected
        ? JSON.stringify({ name: expected.name, arguments: expected.arguments })
        : (answer ?? "HTTP 2xx completion"),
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
    if (error || !expected || !tool) {
      lastTurnOk = !error && !expected;
      break;
    }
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

  // Optional attached evaluators (non-exclusive; run when enabled and response succeeded)
  let aiReviewResult:
    | {
        score?: number;
        passed?: boolean;
        reason: string;
        judgeModel: string;
        judgeProtocol: ProtocolId;
        usage?: UsageMetrics;
        error?: string;
      }
    | undefined;
  let sandboxResult:
    | {
        passed: boolean;
        exitCode: number;
        output: string;
        timedOut: boolean;
      }
    | undefined;

  if (lastTurnOk && item.aiReview && item.aiReview.enabled !== false) {
    const judgeRef = item.aiReview.judge ?? defaultJudge;
    if (!judgeRef) {
      assertions.push({
        id: "ai_review_config",
        name: "AI Review configuration",
        passed: false,
        severity: item.aiReview.onError === "fail" ? "error" : "warning",
        message: "AI review enabled but no judge configured",
      });
    } else {
      const toolCallsSummary = turns
        .flatMap((t) => t.toolCalls)
        .map((tc) => `${tc.name}(${tc.argumentsRaw})`)
        .join("\n");
      const reviewStarted = performance.now();
      const review = await runAiReview({
        ctx,
        config: item.aiReview,
        judgeRef,
        promptText,
        responseText: finalResponseText,
        thinkingText: finalThinkingText || undefined,
        toolCallsSummary: toolCallsSummary || undefined,
      });
      ctx.onStep?.({
        stepIndex: reasoningTokensByTurn.length,
        action: "ai_review",
        toolCallsCount: 0,
        durationMs: Math.round(performance.now() - reviewStarted),
        ok: review.ok && Boolean(review.passed),
        summary: review.ok
          ? `AI review (${review.judgeModel}): ${review.score}/100 (${review.passed ? "pass" : "below passScore"})`
          : `AI review (${review.judgeModel}): ${review.reason}`,
      });
      aiReviewResult = {
        score: review.score,
        passed: review.passed,
        reason: review.reason,
        judgeModel: review.judgeModel,
        judgeProtocol: review.judgeProtocol,
        usage: review.usage,
        error: review.error,
      };
      if (!review.ok) {
        assertions.push({
          id: "ai_review_exec",
          name: `AI Review (${review.judgeModel})`,
          passed: false,
          severity: item.aiReview.onError === "fail" ? "error" : "warning",
          message: review.reason,
        });
      } else {
        const hasExplicitAiRule = (item.rules ?? []).some((r) =>
          r.field.startsWith("ai."),
        );
        assertions.push({
          id: "ai_review_obs",
          name: `AI Review (${review.judgeModel})`,
          passed: hasExplicitAiRule ? true : Boolean(review.passed),
          severity: hasExplicitAiRule ? "info" : "error",
          observedValue: review.score,
          threshold: String(item.aiReview.passScore),
          message: `Score ${review.score}/100 (${review.passed ? "pass" : "below passScore"}): ${review.reason}`,
        });
      }
    }
  }

  if (lastTurnOk && item.sandboxCheck && item.sandboxCheck.enabled !== false) {
    const sb = await runSandboxCheck({
      responseText: finalResponseText,
      config: item.sandboxCheck,
      sandboxesDir: ctx.sandboxesDir,
      allowCustomSandbox: ctx.allowCustomSandbox,
    });
    sandboxResult = {
      passed: sb.passed,
      exitCode: sb.exitCode,
      output: sb.output,
      timedOut: sb.timedOut,
    };
    const hasExplicitScriptRule = (item.rules ?? []).some((r) =>
      r.field.startsWith("script."),
    );
    assertions.push({
      id: "sandbox_check",
      name: "Sandbox script verification",
      passed: sb.passed,
      severity: hasExplicitScriptRule ? "info" : "error",
      observedValue: sb.passed ? "passed" : `exit ${sb.exitCode}`,
      message: sb.passed
        ? "Sandbox verification passed"
        : sb.output.slice(0, 300) || `Sandbox failed (exit ${sb.exitCode})`,
    });
  }

  // Evaluate unified declarative case-level rules (when configured)
  const parsedJson = extractJsonFromText(finalResponseText);
  const toolsExecutedCount = turns.reduce(
    (count, t) => count + t.toolResults.length,
    0,
  );
  const caseFieldMap: Record<string, unknown> = {
    "output.text": finalResponseText.trim(),
    "output.raw": finalResponseText,
    "output.json": parsedJson,
    "output.length": finalResponseText.trim().length,
    "thinking.text": finalThinkingText.trim(),
    ttftMs,
    latencyMs: totalLatencyMs,
    decodeTps: waterfall?.decodeTps,
    e2eTps: waterfall?.e2eTps,
    "tokens.input":
      usage.inputTokens !== undefined ||
      usage.cacheReadInputTokens !== undefined ||
      usage.cacheCreationInputTokens !== undefined
        ? effectiveInputTokens(usage, ctx.protocol)
        : undefined,
    "tokens.output":
      usage.outputTokens !== undefined || usage.reasoningTokens !== undefined
        ? effectiveOutputTokens(usage, ctx.protocol)
        : undefined,
    "tokens.reasoning": usage.reasoningTokens,
    "tokens.cacheRead": usage.cacheReadInputTokens,
    stepsExecuted: reasoningTokensByTurn.length,
    toolsExecuted: toolsExecutedCount,
    "ai.score": aiReviewResult?.score,
    "ai.passed": aiReviewResult?.passed,
    "ai.reason": aiReviewResult?.reason,
    "script.passed": sandboxResult?.passed,
    "script.exitCode": sandboxResult?.exitCode,
    "script.output": sandboxResult?.output,
  };

  if (lastTurnOk && item.rules && item.rules.length > 0) {
    for (const rule of item.rules) {
      const renderedTarget =
        typeof rule.target === "string" ? render(rule.target) : rule.target;
      const observedForRule =
        rule.field === "output.json" &&
        parsedJson === undefined &&
        finalResponseText.trim().length > 0
          ? finalResponseText.trim()
          : caseFieldMap[rule.field];
      const evalRes = evaluateDeclarativeRule(
        { ...rule, target: renderedTarget },
        observedForRule,
      );
      assertions.push({
        id: `rule_${rule.id}`,
        name: evalRes.label,
        passed:
          evalRes.status === "pass" ||
          evalRes.status === "skipped" ||
          evalRes.severity === "info",
        severity:
          evalRes.status === "fail"
            ? "error"
            : evalRes.status === "warn"
              ? "warning"
              : "info",
        observedValue:
          evalRes.observedValue !== null && evalRes.observedValue !== undefined
            ? typeof evalRes.observedValue === "boolean"
              ? String(evalRes.observedValue)
              : evalRes.observedValue
            : undefined,
        expected:
          renderedTarget !== undefined
            ? typeof renderedTarget === "string"
              ? renderedTarget
              : JSON.stringify(renderedTarget)
            : undefined,
        message: evalRes.message,
      });
    }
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
  const compareOnly =
    answer === undefined &&
    calls.length === 0 &&
    (!item.rules || item.rules.length === 0) &&
    !(item.aiReview && item.aiReview.enabled !== false) &&
    !(item.sandboxCheck && item.sandboxCheck.enabled !== false);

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
    tps: waterfall?.decodeTps,
    waterfall,
    artifactId: ctx.caseId,
    ruleId: "LC-SCENARIO-001",
    metrics: {
      stream: variant.stream,
      requestIds,
      stepsExecuted: reasoningTokensByTurn.length,
      toolsExecuted: toolsExecutedCount,
      thinkingMode: variant.thinkingMode,
      reasoningTokensByTurn,
      thinkingConflict,
      caseBaseId: item.id,
      caseTitle: item.title ?? item.id,
      tags: item.tags ?? [],
      required: Boolean(item.required),
      weight: item.weight ?? 1,
      compareOnly,
      matrixVariant: variant.summary,
      promptPreview: promptText.slice(0, 600),
      outputPreview: finalResponseText.trim().slice(0, 4000),
      ...(finalThinkingText.trim()
        ? { thinkingPreview: finalThinkingText.trim().slice(0, 2000) }
        : {}),
      ...(aiReviewResult ? { aiReview: aiReviewResult } : {}),
      ...(sandboxResult ? { sandboxCheck: sandboxResult } : {}),
    },
  };
}

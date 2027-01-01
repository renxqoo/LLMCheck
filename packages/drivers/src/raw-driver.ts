import {
  DRIVER_SUPPORTED_PROTOCOLS,
  usesAdaptiveThinking,
  type CaseTrajectoryArtifact,
  type UsageMetrics,
} from "@llmcheck/spec";
import {
  assistantMessage,
  executeRawProtocolRequest,
  mergeUsage,
  streamFailure,
  type NormalizedMessage,
  type NormalizedRequest,
  type NormalizedResponse,
  type NormalizedToolDefinition,
} from "@llmcheck/protocols";
import { buildTaskPrompt, withSandbox } from "./shared/agent-helpers.ts";
import type {
  AgentStepRecord,
  DriverAvailability,
  DriverExecutionContext,
  ExecutionDriver,
  LongTaskResult,
  LongTaskSpec,
} from "./types.ts";

export { mergeUsage };

const SANDBOX_TOOLS: NormalizedToolDefinition[] = [
  {
    name: "read_file",
    description: "Read a UTF-8 file relative to the sandbox directory.",
    parameters: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "write_file",
    description:
      "Write UTF-8 content to a file relative to the sandbox directory.",
    parameters: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" } },
      required: ["path", "content"],
      additionalProperties: false,
    },
  },
  {
    name: "list_files",
    description: "List all files in the sandbox directory.",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
];

function buildPaddingText(targetTokens: number): string {
  if (targetTokens <= 0) return "";
  const unit = "LOG_RECORD_SEGMENT_ALPHA_0123456789 ";
  const repeats = Math.min(20_000, Math.ceil(targetTokens / 8));
  return `[CONTEXT_PRESSURE_PADDING]\n${unit.repeat(repeats)}\n[/CONTEXT_PRESSURE_PADDING]`;
}

function stepFailure(resp: NormalizedResponse): string | undefined {
  if (!resp.ok) {
    return resp.statusCode >= 400
      ? `HTTP ${resp.statusCode}`
      : "Stream returned an error";
  }
  const incomplete = streamFailure(resp);
  if (incomplete) return incomplete;
  if (
    resp.protocol === "openai-responses" &&
    resp.rawFinishReason !== "completed"
  ) {
    return "Responses did not complete";
  }
  if (resp.toolCalls.length && resp.finishReason !== "tool_calls") {
    return "Incomplete tool batch";
  }
  const ids = new Set<string>();
  for (const call of resp.toolCalls) {
    if (!call.jsonValid) return "Malformed tool JSON";
    if (
      call.missingCallId ||
      !call.id.trim() ||
      !call.name.trim() ||
      ids.has(call.id)
    ) {
      return "Missing or repeated tool call ID";
    }
    ids.add(call.id);
  }
}

export class RawProtocolDriver implements ExecutionDriver {
  readonly id = "raw" as const;
  readonly kind = "raw" as const;
  readonly supportedProtocols = DRIVER_SUPPORTED_PROTOCOLS.raw;

  async checkAvailability(): Promise<DriverAvailability> {
    return {
      id: this.id,
      kind: this.kind,
      available: true,
      version: "builtin",
      supportedProtocols: [...this.supportedProtocols],
    };
  }

  async executePrompt(
    ctx: DriverExecutionContext,
    req: NormalizedRequest,
  ): Promise<NormalizedResponse> {
    return executeRawProtocolRequest(
      ctx.proxyBaseUrl,
      ctx.apiKey,
      { ...req, authScheme: req.authScheme ?? ctx.authScheme },
      {
        signal: ctx.signal,
        timeoutMs: req.timeoutMs ?? 60_000,
        stallThresholdMs: ctx.stallThresholdMs,
      },
    );
  }

  async executeLongTask(
    ctx: DriverExecutionContext,
    task: LongTaskSpec,
  ): Promise<LongTaskResult> {
    return withSandbox(ctx, task.template, async (sandbox) => {
      const startedAt = performance.now();
      const steps: AgentStepRecord[] = [];
      const turns: CaseTrajectoryArtifact["turns"] = [];
      let totalUsage: UsageMetrics = {};
      let lastAssistantText = "";
      let hadThinkingTrace = false;

      const padding = buildPaddingText(task.contextPressureTokens);
      const messages: NormalizedMessage[] = [
        {
          role: "user",
          content: buildTaskPrompt(task, { mode: "raw", padding }),
        },
      ];

      const manual =
        ctx.protocol === "anthropic-messages" &&
        task.thinkingEnabled &&
        !usesAdaptiveThinking(ctx.model);
      const maxTokens =
        task.maxTokens ??
        Math.max(
          task.template === "long-output" ? 4096 : 1024,
          manual ? task.thinkingBudgetTokens + 1024 : 0,
        );
      if (manual && maxTokens <= 1024) {
        throw new Error(
          "Anthropic manual thinking requires an output limit above 1024",
        );
      }
      let completedNormally = false;

      for (let i = 0; i < task.steps; i++) {
        if (ctx.signal.aborted) {
          throw new Error("Long task aborted by signal");
        }
        const stepStart = performance.now();
        const resp = await executeRawProtocolRequest(
          ctx.proxyBaseUrl,
          ctx.apiKey,
          {
            protocol: ctx.protocol,
            model: ctx.model,
            authScheme: ctx.authScheme,
            system:
              "You are a deterministic autonomous coding test agent. Use tools cleanly and report final status.",
            messages,
            tools: SANDBOX_TOOLS,
            stream: true,
            maxTokens,
            thinking: task.thinkingEnabled
              ? {
                  enabled: true,
                  effort: task.thinkingEffort,
                  budgetTokens: manual
                    ? Math.min(maxTokens - 1, task.thinkingBudgetTokens)
                    : task.thinkingBudgetTokens,
                  includeThoughts: true,
                }
              : undefined,
          },
          {
            signal: ctx.signal,
            timeoutMs: task.stepTimeoutMs,
            stallThresholdMs: ctx.stallThresholdMs,
          },
        );

        const stepDuration = performance.now() - stepStart;
        totalUsage = mergeUsage(totalUsage, resp.usage, ctx.protocol);
        if (resp.text.trim()) lastAssistantText = resp.text;
        if (
          resp.thinkingText ||
          resp.thinkingSignature ||
          resp.encryptedReasoning
        ) {
          hadThinkingTrace = true;
        }

        const allJsonValid = resp.toolCalls.every((tc) => tc.jsonValid);
        const signaturePreserved = !task.thinkingEnabled
          ? true
          : ctx.protocol === "openai-chat"
            ? true
            : Boolean(
                resp.thinkingSignature ||
                resp.encryptedReasoning ||
                resp.thinkingText,
              );

        const sigPreview = (
          resp.thinkingSignature ?? resp.encryptedReasoning?.encryptedContent
        )?.slice(0, 48);

        const turnEntry: CaseTrajectoryArtifact["turns"][number] = {
          stepIndex: i,
          role: "assistant",
          thinkingText: resp.thinkingText?.slice(0, 8000),
          thinkingSignaturePreview: sigPreview,
          content: resp.text.slice(0, 16_000),
          toolCalls: resp.toolCalls.map((tc) => ({
            id: tc.id,
            name: tc.name,
            argumentsRaw: tc.argumentsRaw.slice(0, 4000),
            jsonValid: tc.jsonValid,
          })),
          toolResults: [],
          durationMs: Math.round(stepDuration),
        };
        turns.push(turnEntry);

        const failure = stepFailure(resp);
        const record: AgentStepRecord = {
          stepIndex: i,
          action:
            resp.toolCalls.length > 0
              ? `tool_calls:${resp.toolCalls.map((t) => t.name).join(",")}`
              : "assistant_reply",
          toolCallsCount: resp.toolCalls.length,
          toolCallsJsonValid: allJsonValid,
          thinkingSignaturePreserved: signaturePreserved,
          durationMs: Math.round(stepDuration),
          usage: resp.usage,
          ok: !failure,
          summary:
            failure ??
            (resp.toolCalls.length > 0
              ? `Received ${resp.toolCalls.length} tool call(s)`
              : resp.text.slice(0, 120) || "Empty reply"),
          error: failure,
        };
        steps.push(record);
        ctx.onStep?.(record);

        if (failure) {
          const fileDiffs = await sandbox.captureDiffs();
          const artifact: CaseTrajectoryArtifact = {
            runId: ctx.runId,
            caseId: ctx.caseId,
            template: task.template,
            driver: this.id,
            protocol: ctx.protocol,
            model: ctx.model,
            turns,
            fileDiffs,
            verificationOutput: `Failed at step ${i + 1}: ${failure}`,
            objectivePassed: false,
            createdAt: new Date().toISOString(),
          };
          return {
            completed: false,
            stepsExecuted: steps.length,
            targetSteps: task.steps,
            steps,
            objectivePassed: false,
            objectiveSummary: `Failed at step ${i + 1}: ${failure}`,
            totalUsage,
            totalDurationMs: performance.now() - startedAt,
            artifact,
            error: failure,
          };
        }

        messages.push(assistantMessage(resp));

        if (resp.toolCalls.length === 0) {
          if (i + 1 >= task.steps || task.template === "long-output") {
            completedNormally = true;
            break;
          }
          // Drive next explicit step so user-configured N steps truly execute
          messages.push({
            role: "user",
            content: `Continue to step ${i + 2} of ${task.steps}. Perform the next verification or file update and reply DONE when finished.`,
          });
          continue;
        }

        for (const tc of resp.toolCalls) {
          let toolResult: string;
          try {
            const args = tc.argumentsParsed ?? {};
            if (tc.name === "list_files") {
              toolResult = JSON.stringify({ files: await sandbox.list() });
            } else if (tc.name === "read_file") {
              const p = String(args.path ?? "state.json");
              toolResult = await sandbox.read(p);
            } else if (tc.name === "write_file") {
              const p = String(args.path ?? "output.txt");
              const c = String(args.content ?? "");
              await sandbox.write(p, c);
              toolResult = JSON.stringify({
                written: p,
                bytes: Buffer.byteLength(c, "utf8"),
              });
            } else {
              toolResult = JSON.stringify({ error: `Unknown tool ${tc.name}` });
            }
          } catch (err) {
            toolResult = JSON.stringify({
              error: err instanceof Error ? err.message : String(err),
            });
          }

          turnEntry.toolResults.push({
            toolCallId: tc.id,
            toolName: tc.name,
            output: toolResult.slice(0, 4000),
          });

          messages.push({
            role: "tool",
            toolCallId: tc.id,
            toolName: tc.name,
            content: toolResult,
          });
        }
      }

      const verify = await sandbox.verifyTemplate(task.template, {
        signal: ctx.signal,
        timeoutMs: task.stepTimeoutMs,
        finalText: lastAssistantText,
        hadThinkingTrace,
      });
      const objectivePassed =
        steps.length > 0 && steps.every((s) => s.ok) && verify.passed;
      const verificationOutput = verify.output;
      const objectiveSummary =
        task.template === "repo-bugfix"
          ? verify.passed
            ? "Sandbox unit test passed after bugfix"
            : `Sandbox unit test still failing: ${verify.output.slice(0, 160)}`
          : completedNormally
            ? verify.output
            : `Reached step ceiling ${steps.length}/${task.steps}: ${verify.output}`;

      const fileDiffs = await sandbox.captureDiffs();
      const artifact: CaseTrajectoryArtifact = {
        runId: ctx.runId,
        caseId: ctx.caseId,
        template: task.template,
        driver: this.id,
        protocol: ctx.protocol,
        model: ctx.model,
        turns,
        fileDiffs,
        verificationOutput,
        objectivePassed,
        createdAt: new Date().toISOString(),
      };

      return {
        completed: true,
        stepsExecuted: steps.length,
        targetSteps: task.steps,
        steps,
        objectivePassed,
        objectiveSummary,
        totalUsage,
        totalDurationMs: performance.now() - startedAt,
        artifact,
      };
    });
  }
}

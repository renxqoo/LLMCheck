import {
  DRIVER_SUPPORTED_PROTOCOLS,
  isCursorTemplate,
  LLMCheckError,
  type CaseTrajectoryArtifact,
  type DriverId,
  type ProtocolId,
  type UsageMetrics,
} from "@llmcheck/spec";
import type {
  NormalizedRequest,
  NormalizedResponse,
} from "@llmcheck/protocols";
import { runClaudeChain } from "../cursor-mcp.ts";
import {
  agentMeter,
  assertNotAborted,
  buildPromptText,
  buildSandboxEnv,
  buildTaskPrompt,
  defaultOptionalLoader,
  finalizeAgentLongTask,
  sumUsage,
  withLinkedAbortController,
  withSandbox,
  type OptionalModuleLoader,
} from "../shared/agent-helpers.ts";
import type {
  AgentStepRecord,
  DriverAvailability,
  DriverExecutionContext,
  ExecutionDriver,
  LongTaskResult,
  LongTaskSpec,
} from "../types.ts";

/**
 * Claude Agent SDK Driver (@anthropic-ai/claude-agent-sdk)
 */
export class ClaudeAgentSdkDriver implements ExecutionDriver {
  readonly id: DriverId = "claude-agent-sdk";
  readonly kind = "agent-sdk" as const;
  readonly supportedProtocols: readonly ProtocolId[] =
    DRIVER_SUPPORTED_PROTOCOLS["claude-agent-sdk"];

  constructor(
    private readonly loader: OptionalModuleLoader = defaultOptionalLoader,
  ) {}

  private buildEnv(
    ctx: DriverExecutionContext,
    sandboxDir: string,
    model: string,
    maxTokens: number,
  ): Record<string, string> {
    return buildSandboxEnv(sandboxDir, {
      ANTHROPIC_BASE_URL: ctx.proxyBaseUrl,
      ANTHROPIC_API_KEY: "lc-proxy-managed",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(maxTokens),
      ANTHROPIC_MODEL: model,
    });
  }

  async checkAvailability(): Promise<DriverAvailability> {
    const mod = await this.loader("@anthropic-ai/claude-agent-sdk");
    return {
      id: this.id,
      kind: this.kind,
      available: Boolean(mod && typeof mod.query === "function"),
      version: mod ? "@anthropic-ai/claude-agent-sdk" : undefined,
      reason: mod ? undefined : "Optional Claude Agent SDK is not installed",
      installHint: "bun add @anthropic-ai/claude-agent-sdk",
      supportedProtocols: [...this.supportedProtocols],
    };
  }

  async executePrompt(
    ctx: DriverExecutionContext,
    req: NormalizedRequest,
  ): Promise<NormalizedResponse> {
    assertNotAborted(ctx.signal);
    const mod = await this.loader("@anthropic-ai/claude-agent-sdk");
    if (!mod || typeof mod.query !== "function") {
      throw new LLMCheckError(
        "DRIVER_UNAVAILABLE",
        "Claude Agent SDK (@anthropic-ai/claude-agent-sdk) is not installed.",
      );
    }
    const started = performance.now();
    const queryFn = mod.query as (
      params: Record<string, unknown>,
    ) => AsyncIterable<Record<string, unknown>>;

    return withSandbox(ctx, "deterministic-chain", (sandbox) =>
      withLinkedAbortController(ctx.signal, async (controller) => {
        assertNotAborted(ctx.signal);
        const stream = queryFn({
          prompt: buildPromptText(req),
          options: {
            cwd: sandbox.dir,
            maxTurns: 1,
            tools: [],
            systemPrompt: req.system ?? "Answer the user directly.",
            model: req.model,
            abortController: controller,
            persistSession: false,
            settingSources: [],
            env: this.buildEnv(
              ctx,
              sandbox.dir,
              req.model,
              req.maxTokens ?? 1024,
            ),
          },
        });
        const textParts: string[] = [];
        let usage: UsageMetrics = {};
        const meter = agentMeter("Claude agent", ctx.protocol);
        for await (const msg of stream) {
          assertNotAborted(ctx.signal);
          usage = sumUsage(usage, meter(msg), ctx.protocol);
          if (msg.type !== "result") continue;
          if (typeof msg.result === "string") textParts.push(msg.result);
        }
        assertNotAborted(ctx.signal);
        if (!textParts.join("").trim()) {
          throw new LLMCheckError(
            "UPSTREAM_ERROR",
            "Claude agent returned no result",
          );
        }
        return {
          protocol: "anthropic-messages",
          statusCode: ctx.signal.aborted ? 499 : 200,
          ok: !ctx.signal.aborted,
          text: textParts.join("\n"),
          toolCalls: [],
          finishReason: ctx.signal.aborted ? undefined : "stop",
          usage,
          rawBodyText: textParts.join("\n"),
          headers: {},
          totalMs: performance.now() - started,
          aborted: ctx.signal.aborted,
        };
      }),
    );
  }

  async executeLongTask(
    ctx: DriverExecutionContext,
    task: LongTaskSpec,
  ): Promise<LongTaskResult> {
    assertNotAborted(ctx.signal);
    const mod = await this.loader("@anthropic-ai/claude-agent-sdk");
    if (!mod || typeof mod.query !== "function") {
      throw new LLMCheckError(
        "DRIVER_UNAVAILABLE",
        "Claude Agent SDK (@anthropic-ai/claude-agent-sdk) is not installed.",
      );
    }
    if (isCursorTemplate(task.template)) {
      let accumulated: UsageMetrics = {};
      const meter = agentMeter("Claude agent", ctx.protocol);
      return runClaudeChain(ctx, task, mod, (event) => {
        accumulated = sumUsage(accumulated, meter(event), ctx.protocol);
        return accumulated;
      });
    }

    const queryFn = mod.query as (
      params: Record<string, unknown>,
    ) => AsyncIterable<Record<string, unknown>>;

    return withSandbox(ctx, task.template, (sandbox) =>
      withLinkedAbortController(ctx.signal, async (controller) => {
        const started = performance.now();
        const steps: AgentStepRecord[] = [];
        const turns: CaseTrajectoryArtifact["turns"] = [];
        const textParts: string[] = [];
        let hadThinkingTrace = false;
        let totalUsage: UsageMetrics = {};

        assertNotAborted(ctx.signal);
        const stream = queryFn({
          prompt: buildTaskPrompt(task),
          options: {
            cwd: sandbox.dir,
            maxTurns: task.steps,
            model: ctx.model,
            permissionMode: "acceptEdits",
            abortController: controller,
            persistSession: false,
            settingSources: [],
            env: this.buildEnv(
              ctx,
              sandbox.dir,
              ctx.model,
              task.maxTokens ?? 4096,
            ),
          },
        });

        let idx = 0;
        let lastStepAt = performance.now();
        const meter = agentMeter("Claude agent", ctx.protocol);
        for await (const msg of stream) {
          assertNotAborted(ctx.signal);
          const now = performance.now();
          const stepDurationMs = Math.max(0, Math.round(now - lastStepAt));
          lastStepAt = now;
          const evUsage = meter(msg);
          if (typeof msg.result === "string" && msg.result) {
            textParts.push(msg.result);
          }
          if (typeof msg.thinking === "string" && msg.thinking) {
            hadThinkingTrace = true;
          }
          totalUsage = sumUsage(totalUsage, evUsage);
          const stepIndex = idx++;
          const summary = String(msg.result ?? msg.type ?? "step");
          const rec: AgentStepRecord = {
            stepIndex,
            action: String(msg.type ?? "event"),
            toolCallsCount: msg.type === "tool_use" ? 1 : 0,
            durationMs: stepDurationMs,
            usage: evUsage,
            ok: msg.type !== "error",
            summary: summary.slice(0, 140),
            error: msg.type === "error" ? summary.slice(0, 140) : undefined,
          };
          steps.push(rec);
          turns.push({
            stepIndex,
            role: "assistant",
            thinkingText:
              typeof msg.thinking === "string"
                ? msg.thinking.slice(0, 8000)
                : undefined,
            content: summary.slice(0, 16_000),
            toolCalls: [],
            toolResults: [],
            durationMs: stepDurationMs,
          });
          ctx.onStep?.(rec);
        }

        return finalizeAgentLongTask({
          driverId: this.id,
          ctx,
          task,
          sandbox,
          steps,
          turns,
          finalText: textParts.join("\n"),
          hadThinkingTrace,
          totalUsage,
          startedAt: started,
        });
      }),
    );
  }
}

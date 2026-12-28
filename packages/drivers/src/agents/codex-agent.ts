import {
  DRIVER_SUPPORTED_PROTOCOLS,
  isCursorTemplate,
  LLMCheckError,
  type CaseTrajectoryArtifact,
  type DriverId,
  type ProtocolId,
} from "@llmcheck/spec";
import type {
  NormalizedRequest,
  NormalizedResponse,
} from "@llmcheck/protocols";
import { runCodexChain } from "../cursor-mcp.ts";
import {
  assertNotAborted,
  buildPromptText,
  buildSandboxEnv,
  buildTaskPrompt,
  defaultOptionalLoader,
  extractEventUsage,
  finalizeAgentLongTask,
  withSandbox,
  type OptionalModuleLoader,
} from "../shared/agent-helpers.ts";
import {
  isCodexSdkModule,
  type CodexInstance,
  type CodexRunResult,
  type CodexSdkModule,
  type CodexThread,
} from "../shared/codex-types.ts";
import type {
  AgentStepRecord,
  DriverAvailability,
  DriverExecutionContext,
  ExecutionDriver,
  LongTaskResult,
  LongTaskSpec,
} from "../types.ts";

export {
  isCodexSdkModule,
  type CodexInstance,
  type CodexRunResult,
  type CodexSdkModule,
  type CodexThread,
};

/**
 * OpenAI Codex SDK Driver (@openai/codex-sdk)
 */
export class CodexSdkDriver implements ExecutionDriver {
  readonly id: DriverId = "codex-sdk";
  readonly kind = "agent-sdk" as const;
  readonly supportedProtocols: readonly ProtocolId[] =
    DRIVER_SUPPORTED_PROTOCOLS["codex-sdk"];

  constructor(
    private readonly loader: OptionalModuleLoader = defaultOptionalLoader,
  ) {}

  private options(ctx: DriverExecutionContext, dir: string) {
    const baseUrl =
      ctx.proxyBaseUrl.replace(/\/+$/, "").replace(/\/v1$/, "") + "/v1";
    return {
      baseUrl,
      apiKey: "lc-proxy-managed",
      env: buildSandboxEnv(dir, { CODEX_HOME: dir }),
      config: {
        model_provider: "llmcheck",
        model_providers: {
          llmcheck: {
            name: "LLMCheck",
            base_url: baseUrl,
            wire_api: "responses",
            env_key: "CODEX_API_KEY",
            supports_websockets: false,
            request_max_retries: 0,
            stream_max_retries: 0,
          },
        },
      },
    };
  }

  private async loadSdk(): Promise<CodexSdkModule> {
    const mod = await this.loader("@openai/codex-sdk");
    if (!isCodexSdkModule(mod)) {
      throw new LLMCheckError(
        "DRIVER_UNAVAILABLE",
        "OpenAI Codex SDK (@openai/codex-sdk) is not installed.",
      );
    }
    return mod;
  }

  async checkAvailability(): Promise<DriverAvailability> {
    const mod = await this.loader("@openai/codex-sdk");
    const available = isCodexSdkModule(mod);
    return {
      id: this.id,
      kind: this.kind,
      available,
      version: available ? "@openai/codex-sdk" : undefined,
      reason: available
        ? undefined
        : "Optional OpenAI Codex SDK is not installed",
      installHint: "bun add @openai/codex-sdk",
      supportedProtocols: [...this.supportedProtocols],
    };
  }

  async executePrompt(
    ctx: DriverExecutionContext,
    req: NormalizedRequest,
  ): Promise<NormalizedResponse> {
    assertNotAborted(ctx.signal);
    const mod = await this.loadSdk();
    const started = performance.now();

    return withSandbox(ctx, "deterministic-chain", async (sandbox) => {
      const codex = new mod.Codex(this.options(ctx, sandbox.dir));
      const thread = codex.startThread({
        model: req.model,
        workingDirectory: sandbox.dir,
        skipGitRepoCheck: true,
        sandboxMode: "read-only",
        webSearchMode: "disabled",
        approvalPolicy: "never",
      });
      if (typeof thread.run !== "function") {
        throw new LLMCheckError(
          "DRIVER_UNAVAILABLE",
          "Codex thread does not support run()",
        );
      }
      const res = await thread.run(buildPromptText(req), {
        signal: ctx.signal,
      });
      assertNotAborted(ctx.signal);
      if (!res.finalResponse?.trim()) {
        throw new LLMCheckError(
          "UPSTREAM_ERROR",
          "Codex returned no final response",
        );
      }
      return {
        protocol: ctx.protocol,
        statusCode: 200,
        ok: true,
        text: res.finalResponse ?? "",
        toolCalls: [],
        finishReason: "stop",
        usage: extractEventUsage(res.usage),
        rawBodyText: JSON.stringify(res),
        headers: {},
        totalMs: performance.now() - started,
        aborted: false,
      };
    });
  }

  async executeLongTask(
    ctx: DriverExecutionContext,
    task: LongTaskSpec,
  ): Promise<LongTaskResult> {
    assertNotAborted(ctx.signal);
    const mod = await this.loadSdk();
    if (isCursorTemplate(task.template)) {
      return runCodexChain(
        ctx,
        task,
        mod,
        (dir) => this.options(ctx, dir),
        extractEventUsage,
      );
    }

    return withSandbox(ctx, task.template, async (sandbox) => {
      const started = performance.now();
      const steps: AgentStepRecord[] = [];
      const turns: CaseTrajectoryArtifact["turns"] = [];
      const codex = new mod.Codex(this.options(ctx, sandbox.dir));
      const thread = codex.startThread({
        model: ctx.model,
        workingDirectory: sandbox.dir,
        skipGitRepoCheck: true,
        sandboxMode: "workspace-write",
        webSearchMode: "disabled",
        approvalPolicy: "never",
      });
      if (typeof thread.run !== "function") {
        throw new LLMCheckError(
          "DRIVER_UNAVAILABLE",
          "Codex thread does not support run()",
        );
      }
      const res = await thread.run(buildTaskPrompt(task), {
        signal: ctx.signal,
      });
      assertNotAborted(ctx.signal);
      const usage = extractEventUsage(res.usage);
      const durationMs = Math.round(performance.now() - started);
      const finalText = res.finalResponse ?? "";
      const hadThinkingTrace = Boolean(res.reasoning);
      const rec: AgentStepRecord = {
        stepIndex: 0,
        action: "codex_thread",
        toolCallsCount: Array.isArray(res.items) ? res.items.length : 0,
        durationMs,
        usage,
        ok: true,
        summary: (finalText || "Completed").slice(0, 140),
      };
      steps.push(rec);
      turns.push({
        stepIndex: 0,
        role: "assistant",
        thinkingText: res.reasoning?.slice(0, 8000),
        content: finalText.slice(0, 16_000),
        toolCalls: [],
        toolResults: [],
        durationMs,
      });
      ctx.onStep?.(rec);

      return finalizeAgentLongTask({
        driverId: this.id,
        ctx,
        task,
        sandbox,
        steps,
        turns,
        finalText,
        hadThinkingTrace,
        totalUsage: usage,
        startedAt: started,
      });
    });
  }
}

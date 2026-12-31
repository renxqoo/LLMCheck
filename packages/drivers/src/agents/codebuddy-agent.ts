import { join } from "node:path";
import {
  DRIVER_SUPPORTED_PROTOCOLS,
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
import type { IsolatedSandbox } from "../sandbox/isolated-sandbox.ts";
import {
  agentMeter,
  agentText,
  assertNotAborted,
  buildPromptText,
  buildSandboxEnv,
  buildTaskPrompt,
  defaultOptionalLoader,
  extractEventUsage,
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

interface CodeBuddySdkHandle {
  readonly pkg: string;
  readonly query: (
    input: Record<string, unknown>,
  ) => AsyncIterable<Record<string, unknown>>;
}

/**
 * Tencent CodeBuddy / WorkBuddy Agent Driver (@tencent-ai/agent-sdk or headless CLI)
 */
export class CodeBuddySdkDriver implements ExecutionDriver {
  readonly id: DriverId = "codebuddy-sdk";
  readonly kind = "agent-sdk" as const;
  readonly supportedProtocols: readonly ProtocolId[] =
    DRIVER_SUPPORTED_PROTOCOLS["codebuddy-sdk"];

  constructor(
    private readonly loader: OptionalModuleLoader = defaultOptionalLoader,
  ) {}

  private async sdk(): Promise<CodeBuddySdkHandle | null> {
    for (const pkg of ["@tencent-ai/agent-sdk", "@tencent-ai/codebuddy-code"]) {
      const mod = await this.loader(pkg);
      if (typeof mod?.query === "function") {
        return {
          pkg,
          query: mod.query as (
            input: Record<string, unknown>,
          ) => AsyncIterable<Record<string, unknown>>,
        };
      }
    }
    return null;
  }

  private buildEnv(sandboxDir: string): Record<string, string> {
    return buildSandboxEnv(sandboxDir, {
      CODEBUDDY_CONFIG_DIR: join(sandboxDir, ".codebuddy"),
      CODEBUDDY_API_KEY: "lc-proxy-managed",
      CODEBUDDY_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    });
  }

  async checkAvailability(): Promise<DriverAvailability> {
    const sdk = await this.sdk();
    return {
      id: this.id,
      kind: this.kind,
      available: !!sdk,
      version: sdk?.pkg,
      reason: sdk
        ? undefined
        : "CodeBuddy prompt queries require an SDK with query()",
      installHint: "bun add @tencent-ai/agent-sdk",
      supportedProtocols: [...this.supportedProtocols],
    };
  }

  private async configure(
    ctx: DriverExecutionContext,
    sandbox: IsolatedSandbox,
    reasoning: boolean,
  ): Promise<void> {
    await sandbox.writeHarnessFile(
      ".codebuddy/models.json",
      JSON.stringify({
        models: [
          {
            id: ctx.model,
            name: ctx.model,
            vendor: "Custom",
            url:
              ctx.proxyBaseUrl.replace(/\/+$/, "").replace(/\/v1$/, "") +
              "/v1/chat/completions",
            apiKey: "lc-proxy-managed",
            supportsToolCall: true,
            supportsImages: true,
            supportsReasoning: reasoning,
          },
        ],
      }),
    );
  }

  private async *events(
    sdk: CodeBuddySdkHandle,
    ctx: DriverExecutionContext,
    cwd: string,
    prompt: string,
    maxTurns: number,
    single: boolean,
    abortController: AbortController,
  ): AsyncGenerator<Record<string, unknown>> {
    assertNotAborted(ctx.signal);
    const env = this.buildEnv(cwd);
    const options = {
      model: ctx.model,
      cwd,
      maxTurns,
      abortController,
      env,
      persistSession: false,
      ...(single ? { tools: [] } : {}),
    };
    const modern = sdk.pkg === "@tencent-ai/agent-sdk";
    const args = modern
      ? { prompt, options }
      : {
          prompt,
          ...options,
          signal: ctx.signal,
          baseUrl: `${ctx.proxyBaseUrl.replace(/\/+$/, "")}/v1/chat/completions`,
          apiKey: "lc-proxy-managed",
        };
    let emitted = false;
    let terminal = false;
    const meter = agentMeter("CodeBuddy", ctx.protocol);
    for await (const ev of sdk.query(args)) {
      assertNotAborted(ctx.signal);
      if (ev.type === "result") terminal = true;
      if (
        ev.type === "system" ||
        ev.type === "user" ||
        ev.type === "stream_event"
      ) {
        continue;
      }
      const usage = meter(ev);
      const msg = ev.message as Record<string, unknown> | undefined;
      const text = agentText(msg ?? ev);
      if (ev.type === "result" && emitted) {
        yield { ...ev, text: "", usage };
        continue;
      }
      const value = text || (typeof ev.result === "string" ? ev.result : "");
      if (value) emitted = true;
      yield { ...ev, text: value, usage };
    }
    assertNotAborted(ctx.signal);
    if (modern && !terminal) {
      throw new LLMCheckError(
        "UPSTREAM_ERROR",
        "CodeBuddy ended without a result",
      );
    }
  }

  async executePrompt(
    ctx: DriverExecutionContext,
    req: NormalizedRequest,
  ): Promise<NormalizedResponse> {
    assertNotAborted(ctx.signal);
    const sdk = await this.sdk();
    if (!sdk) {
      throw new LLMCheckError(
        "DRIVER_UNAVAILABLE",
        "Install @tencent-ai/agent-sdk to run CodeBuddy",
      );
    }
    const started = performance.now();

    return withSandbox(ctx, "deterministic-chain", async (sandbox) => {
      await this.configure(ctx, sandbox, !!req.thinking?.enabled);
      return withLinkedAbortController(ctx.signal, async (abortController) => {
        let text = "";
        let usage: UsageMetrics = {};
        for await (const ev of this.events(
          sdk,
          ctx,
          sandbox.dir,
          buildPromptText(req),
          1,
          true,
          abortController,
        )) {
          if (typeof ev.text === "string") text += ev.text;
          usage = sumUsage(usage, extractEventUsage(ev.usage));
        }
        if (!text.trim()) {
          throw new LLMCheckError(
            "UPSTREAM_ERROR",
            "CodeBuddy returned no assistant output",
          );
        }
        return {
          protocol: "openai-chat",
          statusCode: 200,
          ok: true,
          text,
          toolCalls: [],
          finishReason: "stop",
          usage,
          rawBodyText: text,
          headers: {},
          totalMs: performance.now() - started,
          aborted: false,
        };
      });
    });
  }

  async executeLongTask(
    ctx: DriverExecutionContext,
    task: LongTaskSpec,
  ): Promise<LongTaskResult> {
    assertNotAborted(ctx.signal);
    const sdk = await this.sdk();
    const bin = Bun.which("codebuddy", { PATH: process.env.PATH });
    if (!sdk && !bin) {
      throw new LLMCheckError(
        "DRIVER_UNAVAILABLE",
        "CodeBuddy/WorkBuddy Agent SDK (@tencent-ai/agent-sdk) or `codebuddy` CLI is not installed.",
      );
    }

    return withSandbox(ctx, task.template, async (sandbox) => {
      const started = performance.now();
      const steps: AgentStepRecord[] = [];
      const turns: CaseTrajectoryArtifact["turns"] = [];
      const textChunks: string[] = [];
      let hadThinkingTrace = false;
      let totalUsage: UsageMetrics = {};

      await this.configure(ctx, sandbox, task.thinkingEnabled);
      if (sdk) {
        await withLinkedAbortController(ctx.signal, async (abortController) => {
          let idx = 0;
          let lastStepAt = performance.now();
          for await (const ev of this.events(
            sdk,
            ctx,
            sandbox.dir,
            buildTaskPrompt(task),
            task.steps,
            false,
            abortController,
          )) {
            if (ctx.signal.aborted) break;
            const now = performance.now();
            const stepDurationMs = Math.max(0, Math.round(now - lastStepAt));
            lastStepAt = now;
            if (typeof ev.text === "string" && ev.text) {
              textChunks.push(ev.text);
            }
            if (typeof ev.thinking === "string" && ev.thinking) {
              hadThinkingTrace = true;
            }
            const evUsage = extractEventUsage(ev.usage);
            totalUsage = sumUsage(totalUsage, evUsage);
            const stepIndex = idx++;
            const summary = String(ev.text ?? ev.type ?? "step");
            const rec: AgentStepRecord = {
              stepIndex,
              action: String(ev.type ?? "codebuddy_step"),
              toolCallsCount: ev.type === "tool_call" ? 1 : 0,
              durationMs: stepDurationMs,
              usage: evUsage,
              ok: ev.type !== "error",
              summary: summary.slice(0, 140),
              error: ev.type === "error" ? summary.slice(0, 140) : undefined,
            };
            steps.push(rec);
            turns.push({
              stepIndex,
              role: "assistant",
              thinkingText:
                typeof ev.thinking === "string"
                  ? ev.thinking.slice(0, 8000)
                  : undefined,
              content: summary.slice(0, 16_000),
              toolCalls: [],
              toolResults: [],
              durationMs: stepDurationMs,
            });
            ctx.onStep?.(rec);
          }
        });
      } else if (bin) {
        const proc = Bun.spawn([bin, "-p", buildTaskPrompt(task)], {
          cwd: sandbox.dir,
          env: this.buildEnv(sandbox.dir),
          stdout: "pipe",
          stderr: "pipe",
        });
        const killProc = () => {
          try {
            proc.kill("SIGKILL");
          } catch {
            // already exited
          }
        };
        const timer = setTimeout(
          killProc,
          task.stepTimeoutMs * Math.max(1, task.steps),
        );
        ctx.signal.addEventListener("abort", killProc, { once: true });
        try {
          // Drain stdout and stderr concurrently to avoid pipe-buffer deadlock (>64KB stderr).
          const [out, errOut, code] = await Promise.all([
            new Response(proc.stdout).text(),
            new Response(proc.stderr).text(),
            proc.exited,
          ]);
          if (out) textChunks.push(out);
          const durationMs = Math.round(performance.now() - started);
          const rec: AgentStepRecord = {
            stepIndex: 0,
            action: "codebuddy_cli_headless",
            toolCallsCount: 0,
            durationMs,
            usage: {},
            ok: code === 0,
            summary: (out || errOut).slice(0, 140),
            error:
              code === 0
                ? undefined
                : `codebuddy exited with ${code}: ${errOut.slice(0, 120)}`,
          };
          steps.push(rec);
          turns.push({
            stepIndex: 0,
            role: "assistant",
            content: out.slice(0, 16_000),
            toolCalls: [],
            toolResults: [],
            durationMs,
          });
          ctx.onStep?.(rec);
        } finally {
          clearTimeout(timer);
          ctx.signal.removeEventListener("abort", killProc);
        }
      }

      return finalizeAgentLongTask({
        driverId: this.id,
        ctx,
        task,
        sandbox,
        steps,
        turns,
        finalText: textChunks.join("\n"),
        hadThinkingTrace,
        totalUsage,
        startedAt: started,
      });
    });
  }
}

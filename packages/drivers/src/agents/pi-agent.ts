import {
  DRIVER_SUPPORTED_PROTOCOLS,
  isCursorTemplate,
  LLMCheckError,
  type CaseTrajectoryArtifact,
  type DriverId,
  type ProtocolId,
  type UsageMetrics,
} from "@llmcheck/spec";
import {
  parseToolArguments,
  type NormalizedRequest,
  type NormalizedResponse,
} from "@llmcheck/protocols";
import { runPiCursorChain } from "../pi-cursor-chain.ts";
import {
  agentText,
  assertNotAborted,
  buildTaskPrompt,
  defaultOptionalLoader,
  extractEventUsage,
  finalizeAgentLongTask,
  isModuleNotFoundError,
  sumUsage,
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

const PI_NESTED_SUBPACKAGES = new Set([
  "@earendil-works/pi-agent-core",
  "@earendil-works/pi-ai/api/openai-responses",
]);

function createPiModuleLoader(
  baseLoader: OptionalModuleLoader,
): OptionalModuleLoader {
  if (baseLoader !== defaultOptionalLoader) {
    return baseLoader;
  }
  return async (pkgName) => {
    if (PI_NESTED_SUBPACKAGES.has(pkgName)) {
      try {
        const parent = import.meta.resolve("@earendil-works/pi-coding-agent");
        return (await import(import.meta.resolve(pkgName, parent))) as Record<
          string,
          unknown
        >;
      } catch (err) {
        if (isModuleNotFoundError(err)) {
          return null;
        }
        throw err;
      }
    }
    return baseLoader(pkgName);
  };
}

export function piModel(
  ctx: DriverExecutionContext,
  maxTokens = 1024,
  reasoning = false,
) {
  const root = ctx.proxyBaseUrl
    .replace(/\/+$/, "")
    .replace(/\/v1(?:beta)?$/, "");
  const api =
    ctx.protocol === "anthropic-messages"
      ? "anthropic-messages"
      : ctx.protocol === "gemini-generate"
        ? "google-generative-ai"
        : ctx.protocol === "openai-responses"
          ? "openai-responses"
          : "openai-completions";
  const version =
    api === "anthropic-messages"
      ? ""
      : api === "google-generative-ai"
        ? "/v1beta"
        : "/v1";
  return {
    id: ctx.model,
    name: ctx.model,
    api,
    provider: "llmcheck-proxy",
    baseUrl: root + version,
    reasoning,
    input: ["text", "image"],
    contextWindow: 128000,
    maxTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
}

function piUsage(raw: unknown, protocol: ProtocolId): UsageMetrics {
  const usage = extractEventUsage(raw);
  if (protocol !== "gemini-generate") return usage;

  // Pi excludes cache reads from input and includes thoughts in output.
  // Only the coding agent exposes the reasoning subset separately.
  const { inputTokens, outputTokens, reasoningTokens, totalTokens } = usage;
  if (inputTokens !== undefined)
    usage.inputTokens = inputTokens + (usage.cacheReadInputTokens ?? 0);
  if (outputTokens !== undefined && reasoningTokens !== undefined)
    usage.outputTokens = Math.max(0, outputTokens - reasoningTokens);

  // Both Pi providers omit Gemini's toolUsePromptTokenCount but retain it
  // in totalTokenCount. Use the combined output here, before splitting it.
  if (usage.inputTokens !== undefined && outputTokens !== undefined) {
    const accounted = usage.inputTokens + outputTokens;
    if (totalTokens !== undefined && totalTokens > accounted)
      usage.toolInputTokens = totalTokens - accounted;
    if (!totalTokens) usage.totalTokens = accounted;
  }
  return usage;
}

/**
 * Pi Coding Agent Driver (@earendil-works/pi-coding-agent & @mariozechner/pi-ai)
 */
export class PiAgentDriver implements ExecutionDriver {
  readonly id: DriverId = "pi-agent";
  readonly kind = "agent-sdk" as const;
  readonly supportedProtocols: readonly ProtocolId[] =
    DRIVER_SUPPORTED_PROTOCOLS["pi-agent"];
  private readonly loader: OptionalModuleLoader;

  constructor(loader: OptionalModuleLoader = defaultOptionalLoader) {
    this.loader = createPiModuleLoader(loader);
  }

  async checkAvailability(): Promise<DriverAvailability> {
    const codingMod = await this.loader("@earendil-works/pi-coding-agent");
    const piAiMod = await this.loader("@mariozechner/pi-ai");
    if (typeof piAiMod?.complete === "function") {
      return {
        id: this.id,
        kind: this.kind,
        available: true,
        version:
          typeof codingMod?.createAgentSession === "function"
            ? "@earendil-works/pi-coding-agent"
            : "@mariozechner/pi-ai",
        supportedProtocols: [...this.supportedProtocols],
      };
    }
    return {
      id: this.id,
      kind: this.kind,
      available: false,
      reason: "Optional Pi Agent SDK is not installed",
      installHint:
        "bun add @earendil-works/pi-coding-agent @mariozechner/pi-ai",
      supportedProtocols: [...this.supportedProtocols],
    };
  }

  async executePrompt(
    ctx: DriverExecutionContext,
    req: NormalizedRequest,
  ): Promise<NormalizedResponse> {
    assertNotAborted(ctx.signal);
    const started = performance.now();
    const piAi = await this.loader("@mariozechner/pi-ai");
    if (!piAi || typeof piAi.complete !== "function") {
      throw new LLMCheckError(
        "DRIVER_UNAVAILABLE",
        "Pi Agent SDK (@mariozechner/pi-ai) is not installed. Install with: bun add @earendil-works/pi-coding-agent @mariozechner/pi-ai",
      );
    }

    const model = piModel(ctx, req.maxTokens, req.thinking?.enabled);
    const complete = piAi.complete as (
      model: Record<string, unknown>,
      context: Record<string, unknown>,
      options: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>;

    const result = await complete(
      model,
      {
        systemPrompt: req.system,
        tools: req.tools,
        messages: req.messages.map((m) => {
          const text =
            typeof m.content === "string"
              ? m.content
              : m.content
                  .filter((b) => b.type === "text")
                  .map((b) => b.text)
                  .join("");
          const content =
            typeof m.content === "string"
              ? [{ type: "text", text }]
              : m.content.map((part) => {
                  if (part.type === "image_base64") {
                    return {
                      type: "image",
                      mimeType: part.mimeType,
                      data: part.data,
                    };
                  }
                  if (part.type === "text") return part;
                  throw new LLMCheckError(
                    "PROTOCOL_UNSUPPORTED",
                    "Unsupported Pi message part: " + part.type,
                  );
                });
          const timestamp = Date.now();
          if (m.role === "tool") {
            return {
              role: "toolResult",
              toolCallId: m.toolCallId,
              toolName: m.toolName,
              content,
              isError: false,
              timestamp,
            };
          }
          if (m.role === "assistant") {
            return {
              role: m.role,
              model: model.id,
              api: model.api,
              provider: model.provider,
              timestamp,
              stopReason: m.toolCalls?.length ? "toolUse" : "stop",
              content: [
                ...content,
                ...(m.toolCalls ?? []).map((t) => ({
                  type: "toolCall",
                  id: t.id,
                  name: t.name,
                  arguments:
                    t.argumentsParsed ??
                    parseToolArguments(t.argumentsRaw).parsed ??
                    {},
                })),
              ],
            };
          }
          return { role: m.role, content, timestamp };
        }),
      },
      {
        apiKey: "lc-proxy-managed",
        signal: ctx.signal,
        temperature: req.temperature,
        maxTokens: model.maxTokens,
        maxRetries: 0,
      },
    );

    const text = agentText(result);
    const toolCalls = (Array.isArray(result.content) ? result.content : [])
      .filter((b) => b?.type === "toolCall")
      .map((b) => ({
        id: b.id,
        name: b.name,
        argumentsRaw: JSON.stringify(b.arguments),
        argumentsParsed: b.arguments,
        jsonValid:
          !!b.arguments &&
          typeof b.arguments === "object" &&
          !Array.isArray(b.arguments),
      }));
    const aborted = ctx.signal.aborted || result.stopReason === "aborted";
    const ok =
      !aborted &&
      result.stopReason !== "error" &&
      !result.errorMessage &&
      !!(text.trim() || toolCalls.length);
    return {
      protocol: ctx.protocol,
      statusCode: ok ? 200 : aborted ? 499 : 502,
      ok,
      text,
      toolCalls,
      finishReason: !ok
        ? "unknown"
        : toolCalls.length
          ? "tool_calls"
          : result.stopReason === "length"
            ? "length"
            : "stop",
      usage: piUsage(result.usage, ctx.protocol),
      errorBody: ok
        ? undefined
        : {
            message: aborted
              ? "Pi aborted"
              : "Pi returned an error or empty output",
          },
      rawBodyText: JSON.stringify(result),
      headers: {},
      totalMs: performance.now() - started,
      aborted,
    };
  }

  async executeLongTask(
    ctx: DriverExecutionContext,
    task: LongTaskSpec,
  ): Promise<LongTaskResult> {
    assertNotAborted(ctx.signal);
    if (isCursorTemplate(task.template)) {
      return runPiCursorChain(
        ctx,
        task,
        piModel(ctx, task.maxTokens, task.thinkingEnabled),
        this.loader,
      );
    }
    const codingMod = await this.loader("@earendil-works/pi-coding-agent");
    if (!codingMod || typeof codingMod.createAgentSession !== "function") {
      throw new LLMCheckError(
        "DRIVER_UNAVAILABLE",
        "Pi Coding Agent SDK (@earendil-works/pi-coding-agent) is not installed.",
      );
    }

    return withSandbox(ctx, task.template, async (sandbox) => {
      const started = performance.now();
      const steps: AgentStepRecord[] = [];
      const turns: CaseTrajectoryArtifact["turns"] = [];
      const textChunks: string[] = [];
      let hadThinkingTrace = false;
      let totalUsage: UsageMetrics = {};

      const createAgentSession = codingMod.createAgentSession as (
        opts: Record<string, unknown>,
      ) => Promise<{
        session: {
          prompt: (
            text: string,
            opts?: Record<string, unknown>,
          ) => Promise<void>;
          subscribe?: (fn: (ev: Record<string, unknown>) => void) => () => void;
          abort?: () => Promise<void> | void;
          dispose?: () => Promise<void> | void;
        };
      }>;

      const model = piModel(ctx, task.maxTokens, task.thinkingEnabled);
      const options: Record<string, unknown> = {
        cwd: sandbox.dir,
        model,
        apiKey: "lc-proxy-managed",
        maxTurns: task.steps,
        signal: ctx.signal,
      };
      const Runtime = codingMod.ModelRuntime as
        | {
            create: (config: Record<string, string>) => Promise<{
              setRuntimeApiKey: (
                provider: string,
                key: string,
              ) => Promise<void>;
              getModel: (provider: string, id: string) => unknown;
            }>;
          }
        | undefined;
      if (Runtime?.create) {
        await sandbox.writeHarnessFile(
          "models.json",
          JSON.stringify({
            providers: {
              [model.provider]: {
                baseUrl: model.baseUrl,
                api: model.api,
                apiKey: "lc-proxy-managed",
                models: [model],
              },
            },
          }),
        );
        const runtime = await Runtime.create({
          modelsPath: `${sandbox.dir}/models.json`,
          authPath: `${sandbox.dir}/auth.json`,
        });
        await runtime.setRuntimeApiKey(model.provider, "lc-proxy-managed");
        options.model = runtime.getModel(model.provider, model.id);
        if (!options.model) {
          throw new LLMCheckError(
            "DRIVER_UNAVAILABLE",
            "Pi model configuration could not be loaded",
          );
        }
        options.modelRuntime = runtime;
        options.sessionManager = (
          codingMod.SessionManager as { inMemory: () => unknown }
        )?.inMemory();
      }

      const { session } = await createAgentSession(options);
      let stepCounter = 0;
      let lastStepAt = performance.now();
      let failed = false;
      const unsub = session.subscribe?.((ev) => {
        const m = ev.message as Record<string, unknown> | undefined;
        if (ev.type === "message_end" && m?.role === "assistant") {
          const t = agentText(m);
          if (t) textChunks.push(t);
          hadThinkingTrace ||=
            Array.isArray(m.content) &&
            m.content.some((b) => b.type === "thinking");
          failed ||=
            m.stopReason === "error" ||
            m.stopReason === "aborted" ||
            !!m.errorMessage;
        }
        if (typeof ev.text === "string" && ev.text) textChunks.push(ev.text);
        if (typeof ev.thinking === "string" && ev.thinking) {
          hadThinkingTrace = true;
        }
        if (ev.type === "turn_end" || ev.type === "tool_execution_end") {
          const now = performance.now();
          const stepDurationMs = Math.max(0, Math.round(now - lastStepAt));
          lastStepAt = now;
          const evUsage = piUsage(m?.usage ?? ev.usage, ctx.protocol);
          totalUsage = sumUsage(totalUsage, evUsage, ctx.protocol);
          const idx = stepCounter++;
          const summary =
            typeof ev.text === "string" && ev.text
              ? ev.text.slice(0, 140)
              : `Pi agent event: ${String(ev.type)}`;
          const rec: AgentStepRecord = {
            stepIndex: idx,
            action: String(ev.type),
            toolCallsCount: ev.type === "tool_execution_end" ? 1 : 0,
            durationMs: stepDurationMs,
            usage: evUsage,
            ok: !failed && ev.error === undefined && !ev.isError,
            summary,
            error: ev.error ? String(ev.error) : undefined,
          };
          steps.push(rec);
          turns.push({
            stepIndex: idx,
            role: "assistant",
            thinkingText:
              typeof ev.thinking === "string"
                ? ev.thinking.slice(0, 8000)
                : undefined,
            content: summary,
            toolCalls: [],
            toolResults: [],
            durationMs: stepDurationMs,
          });
          ctx.onStep?.(rec);
        }
      });

      const abort = () => {
        void session.abort?.();
      };
      ctx.signal.addEventListener("abort", abort, { once: true });
      try {
        assertNotAborted(ctx.signal);
        await session.prompt(buildTaskPrompt(task), { signal: ctx.signal });
      } finally {
        ctx.signal.removeEventListener("abort", abort);
        unsub?.();
        await session.dispose?.();
      }
      if (failed) {
        throw new LLMCheckError(
          "UPSTREAM_ERROR",
          "Pi session returned an error",
        );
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

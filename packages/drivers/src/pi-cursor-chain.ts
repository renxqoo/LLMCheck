import { mergeUsage } from "@llmcheck/protocols";
import { LLMCheckError, type UsageMetrics } from "@llmcheck/spec";
import { createCursorChain, pageTool } from "./cursor-chain.ts";
import type { OptionalModuleLoader } from "./shared/agent-helpers.ts";
import type {
  DriverExecutionContext,
  LongTaskResult,
  LongTaskSpec,
} from "./types.ts";

interface PiMessage {
  role: string;
  stopReason: string;
  errorMessage?: string;
  content: {
    type: string;
    text?: string;
    id?: string;
    name?: string;
    arguments?: Record<string, unknown>;
  }[];
  usage?: {
    input?: number;
    output?: number;
    reasoning?: number;
    cacheRead?: number;
    cacheWrite?: number;
    totalTokens?: number;
  };
}
interface PiSession {
  prompt(text: string): Promise<void>;
  abort(): void;
  subscribe(
    listener: (event: { type: string; message?: PiMessage }) => void,
  ): () => void;
}
type Stream = (
  model: unknown,
  context: unknown,
  options: Record<string, unknown>,
) => unknown;

export async function runPiCursorChain(
  ctx: DriverExecutionContext,
  task: LongTaskSpec,
  model: unknown,
  load: OptionalModuleLoader,
): Promise<LongTaskResult> {
  if (ctx.protocol !== "openai-responses")
    throw new Error("Pi cursor-chain requires Responses");
  const [core, api] = await Promise.all([
    load("@earendil-works/pi-agent-core"),
    load("@earendil-works/pi-ai/api/openai-responses"),
  ]);
  if (
    typeof core?.Agent !== "function" ||
    typeof api?.streamSimple !== "function"
  )
    throw new LLMCheckError(
      "DRIVER_UNAVAILABLE",
      "Install @earendil-works/pi-coding-agent with pi-agent-core and pi-ai to run cursor-chain",
    );
  const Agent = core.Agent as new (
    options: Record<string, unknown>,
  ) => PiSession;
  const stream = api.streamSimple as Stream;
  const chain = createCursorChain("pi-agent", ctx, task);
  let totalUsage: UsageMetrics = {};
  let trace: {
    usage: UsageMetrics;
    statusCode?: number;
    requestId?: string;
    content?: string;
  } = { usage: {} };
  const tool = {
    name: pageTool.name,
    label: "Read inventory page",
    description: pageTool.description,
    parameters: pageTool.inputSchema,
    async execute(id: string, args: unknown) {
      return { ...chain.invoke(args, trace, id), details: { valid: true } };
    },
  };
  let count = 0;
  const signal = chain.controller.signal;
  try {
    const agent = new Agent({
      initialState: {
        systemPrompt:
          "Follow the lookup chain exactly. Never guess a cursor. Make one tool call per turn until you receive a receipt. Do not summarize intermediate steps.",
        model,
        thinkingLevel: task.thinkingEnabled ? task.thinkingEffort : "off",
        tools: [tool],
      },
      getApiKey: () => "lc-proxy-managed",
      toolExecution: "sequential",
      streamFn: (m: unknown, c: unknown, o: Record<string, unknown>) => {
        signal.throwIfAborted();
        if (count >= task.steps + 1 || chain.count !== count)
          throw new Error("Unexpected Pi turn");
        count++;
        trace = { usage: {} };
        return stream(m, c, {
          ...o,
          apiKey: "lc-proxy-managed",
          maxRetries: 0,
          maxTokens: task.maxTokens ?? 768,
          timeoutMs: task.stepTimeoutMs,
          cacheRetention: "none",
          onResponse: (r: {
            status: number;
            headers: Record<string, string>;
          }) => {
            trace.statusCode = r.status;
            trace.requestId = r.headers["x-request-id"];
          },
        });
      },
    });
    const abort = () => agent.abort?.();
    const unsub = agent.subscribe(({ type, message: m }) => {
      if (type !== "message_end" || m?.role !== "assistant") return;
      const content = m.content
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("");
      trace.content = content;
      trace.usage = {
        inputTokens: m.usage?.input,
        outputTokens: m.usage?.output,
        cacheReadInputTokens: m.usage?.cacheRead,
        cacheCreationInputTokens: m.usage?.cacheWrite,
        reasoningTokens: m.usage?.reasoning,
        totalTokens: m.usage?.totalTokens,
      };
      totalUsage = mergeUsage(totalUsage, trace.usage, ctx.protocol);
      const calls = m.content.filter((b) => b.type === "toolCall");
      const call = calls[0];
      if (m.errorMessage || trace.statusCode !== 200)
        return chain.fail(
          "Pi stream failed (HTTP " + (trace.statusCode ?? "unknown") + ")",
        );
      if (!calls.length && m.stopReason === "stop")
        return chain.answer(content, trace);
      if (
        calls.length !== 1 ||
        m.stopReason !== "toolUse" ||
        call?.name !== pageTool.name ||
        !call.id
      )
        return chain.fail("Expected one read_page call");
      try {
        chain.observe(call.id, call.arguments);
      } catch (e) {
        chain.fail(String(e));
      }
    });
    signal.addEventListener("abort", abort, { once: true });
    try {
      signal.throwIfAborted();
      await agent.prompt(chain.prompt);
    } finally {
      signal.removeEventListener("abort", abort);
      unsub();
    }
  } catch (e) {
    chain.fail(e instanceof Error ? e.message : "Pi execution failed");
  } finally {
    chain.dispose();
  }
  return chain.result(totalUsage);
}

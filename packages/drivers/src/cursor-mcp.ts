import { randomUUID } from "node:crypto";
import {
  LLMCheckError,
  UsageMetricsSchema,
  type UsageMetrics,
} from "@llmcheck/spec";
import {
  createCursorChain,
  pageTool,
  type CursorChain,
} from "./cursor-chain.ts";
import { buildSandboxEnv, withSandbox } from "./shared/agent-helpers.ts";
import { isCodexSdkModule, type CodexSdkModule } from "./shared/codex-types.ts";
import type { DriverExecutionContext, LongTaskSpec } from "./types.ts";

function serveTool(chain: CursorChain) {
  const path = "/" + randomUUID();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    maxRequestBodySize: 65536,
    async fetch(req) {
      if (new URL(req.url).pathname !== path || req.headers.has("origin"))
        return new Response(null, { status: 404 });
      if (req.method !== "POST") return new Response(null, { status: 405 });
      const body = (await req.json().catch(() => null)) as {
        id?: string | number;
        method?: string;
        params?: {
          protocolVersion?: string;
          name?: string;
          arguments?: unknown;
        };
      } | null;
      if (!body?.method) return new Response(null, { status: 400 });
      const { id, method, params } = body;
      const reply = (result: unknown) =>
        Response.json({ jsonrpc: "2.0", id, result });
      if (id === undefined) return new Response(null, { status: 202 });
      switch (method) {
        case "initialize":
          return reply({
            protocolVersion: params?.protocolVersion ?? "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "inventory", version: "1.0.0" },
          });
        case "ping":
          return reply({});
        case "tools/list":
          return reply({ tools: [pageTool] });
        case "tools/call":
          try {
            if (params?.name !== pageTool.name) throw new Error("Unknown tool");
            return reply(chain.invoke(params.arguments));
          } catch (e) {
            chain.fail(String(e));
            return reply({
              isError: true,
              content: [{ type: "text", text: "Invalid tool request" }],
            });
          }
        default:
          return Response.json({
            jsonrpc: "2.0",
            id,
            error: { code: -32601, message: "Method not found" },
          });
      }
    },
  });
  return {
    url: new URL(path, server.url).href,
    close: () => server.stop(true),
  };
}

async function withCursorTool(
  driver: "claude-agent-sdk" | "codex-sdk",
  ctx: DriverExecutionContext,
  task: LongTaskSpec,
  run: (
    chain: CursorChain,
    dir: string,
    url: string,
    meter: (usage: UsageMetrics) => void,
  ) => Promise<void>,
) {
  return withSandbox(ctx, task.template, async (sandbox) => {
    const chain = createCursorChain(driver, ctx, task);
    let usage: UsageMetrics = {};
    try {
      const server = serveTool(chain);
      try {
        chain.controller.signal.throwIfAborted();
        await run(chain, sandbox.dir, server.url, (value) => {
          usage = value;
        });
      } finally {
        await server.close();
      }
    } catch (e) {
      if (e instanceof LLMCheckError) {
        const reported = UsageMetricsSchema.safeParse(e.details?.usage);
        if (reported.success) usage = reported.data;
      }
      chain.fail(e instanceof Error ? e.message : "SDK task failed", false);
    } finally {
      chain.dispose();
    }
    return chain.result(usage);
  });
}

type Event = Record<string, unknown>;
type Sdk = Record<string, unknown>;

export function runCodexChain(
  ctx: DriverExecutionContext,
  task: LongTaskSpec,
  mod: Sdk | CodexSdkModule,
  getOptions: (dir: string) => { config: Record<string, unknown> },
  extractUsage: (usage: unknown) => UsageMetrics,
) {
  return withCursorTool(
    "codex-sdk",
    ctx,
    task,
    async (chain, dir, url, meter) => {
      if (!isCodexSdkModule(mod)) {
        throw new LLMCheckError(
          "DRIVER_UNAVAILABLE",
          "OpenAI Codex SDK (@openai/codex-sdk) is not installed.",
        );
      }
      const options = getOptions(dir);
      const codex = new mod.Codex({
        ...options,
        config: {
          ...options.config,
          features: { shell_tool: false },
          mcp_servers: {
            inventory: { url, required: true, enabled_tools: [pageTool.name] },
          },
        },
      });
      const thread = codex.startThread({
        model: ctx.model,
        workingDirectory: dir,
        skipGitRepoCheck: true,
        sandboxMode: "read-only",
        networkAccessEnabled: false,
        webSearchMode: "disabled",
        approvalPolicy: "never",
        modelReasoningEffort: task.thinkingEnabled
          ? task.thinkingEffort
          : undefined,
      });
      if (typeof thread.runStreamed !== "function") {
        throw new Error("Codex thread does not support runStreamed");
      }
      const { events } = await thread.runStreamed(chain.prompt, {
        signal: chain.controller.signal,
      });
      const MAX_PRE_PAGE_DISCOVERY_EXECS = 2;
      let answer: string | undefined;
      let done = false;
      let hasPageCall = false;
      let discoveryExecs = 0;
      let exec: { id: string; pageRead: boolean } | undefined;
      const execIds = new Set<string>();
      for await (const event of events) {
        chain.controller.signal.throwIfAborted();
        if (event.type === "turn.failed" || event.type === "error")
          throw new Error(
            String(
              (event.error as Event | undefined)?.message ??
                event.message ??
                "Codex SDK failed",
            ),
          );
        if (event.type === "turn.completed") {
          if (exec) throw new Error("Incomplete Codex tool_call");
          done = true;
          meter(extractUsage(event.usage));
        }
        const item = event.item as Event;
        if (event.type === "item.started" && item.type === "tool_call") {
          if (
            exec ||
            item.tool !== "exec" ||
            typeof item.id !== "string" ||
            !item.id.trim() ||
            execIds.has(item.id)
          )
            throw new Error("Unexpected Codex item: tool_call");
          execIds.add(item.id);
          exec = { id: item.id, pageRead: false };
        }
        if (event.type !== "item.completed") continue;
        if (item.type === "error") continue;
        if (item.type === "tool_call") {
          const validDiscovery =
            !hasPageCall && discoveryExecs < MAX_PRE_PAGE_DISCOVERY_EXECS;
          if (
            !exec ||
            (!exec.pageRead && !validDiscovery) ||
            item.id !== exec.id ||
            item.tool !== "exec" ||
            item.error ||
            (item.status != null && item.status !== "completed")
          )
            throw new Error("Unexpected Codex item: tool_call");
          if (!exec.pageRead) discoveryExecs += 1;
          exec = undefined;
        } else if (item.type === "mcp_tool_call") {
          if (
            exec?.pageRead ||
            item.server !== "inventory" ||
            item.tool !== pageTool.name ||
            item.status !== "completed" ||
            item.error
          )
            throw new Error("Codex tool failed");
          chain.observe(String(item.id ?? ""), item.arguments);
          hasPageCall = true;
          if (exec) exec.pageRead = true;
          answer = undefined;
        } else if (item.type === "agent_message")
          answer =
            item.phase == null || item.phase === "final_answer"
              ? String(item.text ?? "")
              : undefined;
        else if (
          item.type !== "reasoning" &&
          item.type !== "function_call_output"
        )
          throw new Error("Unexpected Codex item: " + String(item.type));
      }
      if (!done) throw new Error("Codex turn incomplete");
      chain.answer(answer ?? "");
    },
  );
}

export function runClaudeChain(
  ctx: DriverExecutionContext,
  task: LongTaskSpec,
  mod: Sdk,
  usageFor: (event: Event) => UsageMetrics,
) {
  return withCursorTool(
    "claude-agent-sdk",
    ctx,
    task,
    async (chain, dir, url, meter) => {
      const query = mod.query as (input: object) => AsyncIterable<Event>;
      const name = "mcp__inventory__read_page";
      const stream = query({
        prompt: chain.prompt,
        options: {
          cwd: dir,
          model: ctx.model,
          maxTurns: task.steps + 1,
          persistSession: false,
          settingSources: [],
          tools: [],
          allowedTools: [name],
          permissionMode: "dontAsk",
          abortController: chain.controller,
          mcpServers: { inventory: { type: "http", url } },
          strictMcpConfig: true,
          thinking: task.thinkingEnabled
            ? { type: "enabled", budgetTokens: task.thinkingBudgetTokens }
            : { type: "disabled" },
          env: buildSandboxEnv(dir, {
            ANTHROPIC_BASE_URL: ctx.proxyBaseUrl,
            ANTHROPIC_API_KEY: "lc-proxy-managed",
            ANTHROPIC_MODEL: ctx.model,
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
            ENABLE_TOOL_SEARCH: "false",
            CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(task.maxTokens ?? 4096),
          }),
        },
      });
      let answer: string | undefined;
      for await (const event of stream) {
        chain.controller.signal.throwIfAborted();
        meter(usageFor(event));
        if (event.type === "assistant") {
          const content = (event.message as { content: Event[] }).content;
          const tools = content.filter((c) => c.type === "tool_use");
          if (tools.length) {
            const call = tools[0]!;
            if (tools.length !== 1 || call.name !== name)
              throw new Error("Unexpected Claude tool");
            chain.observe(String(call.id ?? ""), call.input);
          }
        }
        if (event.type === "result") {
          if (
            event.subtype !== "success" ||
            event.is_error ||
            event.stop_reason === "max_tokens" ||
            event.stop_reason === "refusal" ||
            event.stop_reason === "model_context_window_exceeded"
          )
            throw new Error("Claude SDK failed: " + String(event.subtype));
          answer = String(event.result ?? "");
        }
      }
      chain.answer(answer ?? "");
    },
  );
}

import {
  effectiveInputTokens,
  effectiveOutputTokens,
  LLMCheckError,
  type CaseTrajectoryArtifact,
  type DriverId,
  type LongTaskTemplate,
  type ProtocolId,
  type UsageMetrics,
} from "@llmcheck/spec";
import {
  createLinkedAbortController,
  mergeUsage,
  type NormalizedRequest,
} from "@llmcheck/protocols";
import { IsolatedSandbox } from "../sandbox/isolated-sandbox.ts";
import type {
  AgentStepRecord,
  DriverExecutionContext,
  LongTaskResult,
  LongTaskSpec,
} from "../types.ts";

export type OptionalModuleLoader = (
  pkgName: string,
) => Promise<Record<string, unknown> | null>;

export function isModuleNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const record = err as { code?: unknown; name?: unknown; message?: unknown };
  if (
    record.code === "ERR_MODULE_NOT_FOUND" ||
    record.code === "MODULE_NOT_FOUND" ||
    record.name === "ResolveMessage"
  ) {
    return true;
  }
  if (typeof record.message === "string") {
    return (
      record.message.includes("Cannot find package") ||
      record.message.includes("Cannot find module")
    );
  }
  return false;
}

export const defaultOptionalLoader: OptionalModuleLoader = async (pkgName) => {
  try {
    return (await import(pkgName)) as Record<string, unknown>;
  } catch (err) {
    if (isModuleNotFoundError(err)) {
      return null;
    }
    throw err;
  }
};

export function assertNotAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new LLMCheckError("CANCELLED", "Driver execution aborted");
  }
}

export async function withSandbox<T>(
  ctx: Pick<DriverExecutionContext, "runId" | "sandboxesDir">,
  template: LongTaskTemplate,
  fn: (sandbox: IsolatedSandbox) => Promise<T>,
): Promise<T> {
  const sandbox = await IsolatedSandbox.create(
    ctx.runId,
    template,
    ctx.sandboxesDir,
  );
  try {
    return await fn(sandbox);
  } finally {
    await sandbox.cleanup();
  }
}

export async function withLinkedAbortController<T>(
  parentSignal: AbortSignal,
  fn: (controller: AbortController) => Promise<T>,
): Promise<T> {
  const linked = createLinkedAbortController(parentSignal);
  try {
    return await fn(linked.controller);
  } finally {
    linked.cleanup();
    linked.controller.abort();
  }
}

export function buildSandboxEnv(
  sandboxDir: string,
  extra?: Record<string, string>,
): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: sandboxDir,
    TMPDIR: sandboxDir,
    NO_PROXY: "127.0.0.1,localhost,::1",
    no_proxy: "127.0.0.1,localhost,::1",
    ...extra,
  };
}

export type StandardLongTaskTemplate = Exclude<
  LongTaskTemplate,
  "cursor-chain" | "inventory-sum"
>;

export const TASK_TEMPLATE_PROMPTS: Record<StandardLongTaskTemplate, string> = {
  "repo-bugfix":
    "Inspect src/math.ts and src/math.test.ts, fix the discount calculation bug so `bun test src/math.test.ts` passes, and summarize your fix.",
  "parallel-tools":
    "Read shard_1.json through shard_4.json (in parallel if possible) and write summary.json with total value.",
  "long-output":
    "Write a comprehensive, complete architectural summary of LLMCheck's 4-protocol wire proxy and fingerprinting pipeline (>= 200 characters).",
  "thinking-debug":
    "Think step-by-step to inspect state.json, diagnose any edge cases, update state.json if appropriate, and explain your reasoning.",
  "deterministic-chain":
    "Read state.json, increment step and accumulator iteratively, and save updated state.json with a concise summary.",
};

function getTemplatePromptBody(template: LongTaskTemplate): string {
  if (template in TASK_TEMPLATE_PROMPTS) {
    return TASK_TEMPLATE_PROMPTS[template as StandardLongTaskTemplate];
  }
  return TASK_TEMPLATE_PROMPTS["deterministic-chain"];
}

export function buildPromptText(req: NormalizedRequest): string {
  return req.messages
    .map((m) =>
      typeof m.content === "string" ? m.content : JSON.stringify(m.content),
    )
    .join("\n");
}

export function buildTaskPrompt(
  task: LongTaskSpec,
  options: { readonly mode?: "agent" | "raw"; readonly padding?: string } = {},
): string {
  const body = getTemplatePromptBody(task.template);
  if (options.mode === "raw") {
    return [
      options.padding,
      `Execute task template "${task.template}" in up to ${task.steps} steps using the provided tools.`,
      body,
    ]
      .filter(Boolean)
      .join("\n\n");
  }
  return [
    `Complete task "${task.template}" inside the current workspace within ${task.steps} turns.`,
    body,
  ].join("\n");
}

function firstFiniteNumber(...values: readonly unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      return value;
    }
  }
  return undefined;
}

function asUsageRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function extractEventUsage(raw: unknown): UsageMetrics {
  const obj = asUsageRecord(raw);
  if (!obj) return {};
  const inputDetails = asUsageRecord(obj.input_tokens_details);
  const promptDetails = asUsageRecord(obj.prompt_tokens_details);
  const outputDetails = asUsageRecord(obj.output_tokens_details);
  const completionDetails = asUsageRecord(obj.completion_tokens_details);

  const inputTokens = firstFiniteNumber(
    obj.input_tokens,
    obj.inputTokens,
    obj.prompt_tokens,
    obj.promptTokens,
    obj.input,
  );
  const outputTokens = firstFiniteNumber(
    obj.output_tokens,
    obj.outputTokens,
    obj.completion_tokens,
    obj.completionTokens,
    obj.output,
  );
  const reasoningTokens = firstFiniteNumber(
    obj.reasoning_tokens,
    obj.reasoningTokens,
    obj.reasoning_output_tokens,
    obj.reasoningOutputTokens,
    obj.thinking_tokens,
    outputDetails?.reasoning_tokens,
    outputDetails?.thinking_tokens,
    completionDetails?.reasoning_tokens,
    obj.reasoning,
  );
  const cacheCreationInputTokens = firstFiniteNumber(
    obj.cache_creation_input_tokens,
    obj.cacheCreationInputTokens,
    obj.cache_write_input_tokens,
    obj.cacheWriteInputTokens,
    obj.cache_write_tokens,
    obj.cacheWriteTokens,
    obj.cacheWrite,
    inputDetails?.cache_write_tokens,
    promptDetails?.cache_write_tokens,
  );
  const cacheReadInputTokens = firstFiniteNumber(
    obj.cache_read_input_tokens,
    obj.cacheReadInputTokens,
    obj.cached_input_tokens,
    obj.cachedInputTokens,
    obj.cached_tokens,
    obj.cachedTokens,
    obj.cacheRead,
    inputDetails?.cached_tokens,
    promptDetails?.cached_tokens,
  );
  const totalTokens = firstFiniteNumber(
    obj.total_tokens,
    obj.totalTokens,
    obj.total,
  );
  return {
    inputTokens,
    outputTokens,
    reasoningTokens,
    cacheCreationInputTokens,
    cacheReadInputTokens,
    totalTokens,
  };
}

export function sumUsage(
  acc: UsageMetrics,
  add: UsageMetrics,
  protocol?: ProtocolId,
): UsageMetrics {
  const merged = mergeUsage(acc, add, protocol);
  if (
    (merged.inputTokens ?? 0) === 0 &&
    (merged.outputTokens ?? 0) === 0 &&
    (merged.reasoningTokens ?? 0) === 0 &&
    (merged.cacheCreationInputTokens ?? 0) === 0 &&
    (merged.cacheReadInputTokens ?? 0) === 0 &&
    (merged.totalTokens ?? 0) === 0
  ) {
    return {};
  }
  return merged;
}

/**
 * Assistant events carry per-turn usage. Result events are cumulative,
 * including terminal failures. Emit only the portion not seen on prior turns.
 */
export function agentMeter(label: string, protocol?: ProtocolId) {
  let total: UsageMetrics = {};
  return (event: Record<string, unknown>): UsageMetrics => {
    const message = event.message as Record<string, unknown> | undefined;
    const usage = extractEventUsage(message?.usage ?? event.usage);
    if (event.type === "result") {
      // When prior assistant events omitted `totalTokens`, derive prior total from
      // effective input + output so subtracting cumulative result.totalTokens does not
      // trigger 2x double-counting inside `mergeUsage`.
      const priorTotal =
        total.totalTokens ??
        effectiveInputTokens(total, protocol) +
          effectiveOutputTokens(total, protocol);
      for (const key of Object.keys(usage) as (keyof UsageMetrics)[]) {
        const count = usage[key];
        if (typeof count === "number") {
          const prev = key === "totalTokens" ? priorTotal : (total[key] ?? 0);
          usage[key] = Math.max(0, count - prev);
        }
      }
    }
    total = sumUsage(total, usage, protocol);
    if (
      event.type === "error" ||
      event.is_error ||
      (event.type === "result" && event.subtype && event.subtype !== "success")
    ) {
      throw new LLMCheckError("UPSTREAM_ERROR", `${label} query failed`, {
        details: { usage: total },
      });
    }
    return usage;
  };
}

export function agentText(message: Record<string, unknown>): string {
  const blocks = Array.isArray(message.content) ? message.content : [];
  return (
    blocks
      .filter((b) => b?.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("") || (typeof message.text === "string" ? message.text : "")
  );
}

export async function finalizeAgentLongTask(params: {
  driverId: DriverId;
  ctx: DriverExecutionContext;
  task: LongTaskSpec;
  sandbox: IsolatedSandbox;
  steps: AgentStepRecord[];
  turns: CaseTrajectoryArtifact["turns"];
  finalText: string;
  hadThinkingTrace: boolean;
  totalUsage: UsageMetrics;
  startedAt: number;
}): Promise<LongTaskResult> {
  const verify = await params.sandbox.verifyTemplate(params.task.template, {
    signal: params.ctx.signal,
    timeoutMs: params.task.stepTimeoutMs,
    finalText: params.finalText,
    hadThinkingTrace: params.hadThinkingTrace,
  });
  const objectivePassed =
    params.steps.length > 0 && params.steps.every((s) => s.ok) && verify.passed;
  const fileDiffs = await params.sandbox.captureDiffs();
  const artifact: CaseTrajectoryArtifact = {
    runId: params.ctx.runId,
    caseId: params.ctx.caseId,
    template: params.task.template,
    driver: params.driverId,
    protocol: params.ctx.protocol,
    model: params.ctx.model,
    turns: params.turns,
    fileDiffs,
    verificationOutput: verify.output,
    objectivePassed,
    createdAt: new Date().toISOString(),
  };
  return {
    completed: !params.ctx.signal.aborted,
    stepsExecuted: params.steps.length,
    targetSteps: params.task.steps,
    steps: params.steps,
    objectivePassed,
    objectiveSummary:
      params.steps.length === 0
        ? "Agent produced 0 execution steps"
        : verify.output,
    totalUsage: params.totalUsage,
    totalDurationMs: performance.now() - params.startedAt,
    artifact,
  };
}

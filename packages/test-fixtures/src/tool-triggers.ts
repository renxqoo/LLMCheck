import {
  countTokensForModel,
  estimateCalibratedAnchorTokens,
} from "@llmcheck/protocols";
import type {
  FaultMode,
  MockUsageCounts,
  MockUsageExactInput,
} from "./modes.ts";

export interface SandboxWriteSpec {
  readonly path: string;
  readonly content: string;
}

export interface ToolTriggerDecision {
  readonly wantParallelTools: boolean;
  readonly wantFetchTicket: boolean;
  readonly wantInspectArtifact: boolean;
  readonly wantPingTool: boolean;
  readonly wantLookupTool: boolean;
  readonly sandboxWrite: SandboxWriteSpec | null;
  readonly anyTool: boolean;
}

export function resolveSandboxWriteTool(
  tools: unknown[],
  lastText: string,
  hasToolResult: boolean,
): SandboxWriteSpec | null {
  if (tools.length === 0 || hasToolResult) return null;
  if (lastText.includes("repo-bugfix")) {
    return {
      path: "src/math.ts",
      content:
        "export function discountedTotal(prices: number[], discountRate: number): number {\n  return prices.reduce((a, b) => a + b, 0) * (1 - discountRate);\n}\n",
    };
  }
  if (lastText.includes("parallel-tools")) {
    return {
      path: "summary.json",
      content: JSON.stringify({ total: 100, shards: 4 }),
    };
  }
  if (lastText.includes("deterministic-chain")) {
    return {
      path: "state.json",
      content: JSON.stringify({ step: 1, accumulator: 2, history: [1] }),
    };
  }
  return null;
}

export function resolveToolTriggers(params: {
  readonly tools: unknown[];
  readonly lastText: string;
  readonly hasToolResult: boolean;
  readonly toolChoiceNone: boolean;
  readonly forcePingTool: boolean;
}): ToolTriggerDecision {
  const { tools, lastText, hasToolResult, toolChoiceNone, forcePingTool } =
    params;
  const wantParallelTools =
    !toolChoiceNone && tools.length >= 1 && lastText.includes("get_weather");
  const wantFetchTicket =
    !toolChoiceNone &&
    !hasToolResult &&
    tools.length >= 1 &&
    lastText.includes("fetch_ticket");
  const wantInspectArtifact =
    !toolChoiceNone &&
    !hasToolResult &&
    tools.length >= 1 &&
    lastText.includes("inspect_artifact");
  const wantPingTool =
    !toolChoiceNone &&
    !wantFetchTicket &&
    !wantInspectArtifact &&
    tools.length >= 1 &&
    (lastText.includes("ping_service") || forcePingTool);
  const wantLookupTool =
    !toolChoiceNone &&
    tools.length >= 1 &&
    lastText.includes("lookup_rate") &&
    !hasToolResult;
  const sandboxWrite = toolChoiceNone
    ? null
    : resolveSandboxWriteTool(tools, lastText, hasToolResult);
  const anyTool = Boolean(
    wantParallelTools ||
    wantFetchTicket ||
    wantInspectArtifact ||
    wantPingTool ||
    wantLookupTool ||
    sandboxWrite,
  );
  return {
    wantParallelTools,
    wantFetchTicket,
    wantInspectArtifact,
    wantPingTool,
    wantLookupTool,
    sandboxWrite,
    anyTool,
  };
}

export function applyStopSequences(
  text: string,
  stopSeqs: readonly string[],
): string {
  let out = text;
  for (const seq of stopSeqs) {
    const idx = out.indexOf(seq);
    if (idx !== -1) out = out.slice(0, idx);
  }
  return out;
}

export function splitTextIntoStreamChunks(text: string, parts = 6): string[] {
  const chars = Array.from(text);
  if (chars.length === 0) return [];
  const chunkSize = Math.max(1, Math.ceil(chars.length / parts));
  const chunks: string[] = [];
  for (let i = 0; i < chars.length; i += chunkSize) {
    chunks.push(chars.slice(i, i + chunkSize).join(""));
  }
  return chunks;
}

export async function applyFakeStreamingDelay(mode: FaultMode): Promise<void> {
  if (mode === "fake_streaming") {
    await Bun.sleep(65);
  }
}

export async function applyCacheTiming(
  mode: FaultMode,
  seenPrompts: Set<string>,
  cacheKey: string,
): Promise<{ cacheHit: boolean }> {
  const seen = seenPrompts.has(cacheKey);
  if (!seen) {
    seenPrompts.add(cacheKey);
    await Bun.sleep(35); // cache write / cold prefill latency
    return { cacheHit: false };
  }
  if (mode === "fake_prompt_cache") {
    await Bun.sleep(55); // no latency speedup despite claiming cache read!
    return { cacheHit: true };
  }
  await Bun.sleep(5); // genuine fast cache hit
  return { cacheHit: true };
}

export function mockCountTokens(text: string, model?: string): number {
  const local = countTokensForModel(text, model);
  if (local.confidence === "exact") return local.tokens;
  const anchored = estimateCalibratedAnchorTokens(text, model);
  return anchored.calibrated ? anchored.tokens : local.tokens;
}

export function computeMockUsage(
  mode: FaultMode,
  inLen: number,
  outLen: number,
  thinkingLen: number,
  exact?: MockUsageExactInput,
): MockUsageCounts {
  const mult =
    mode === "inflate_usage"
      ? 2.1
      : mode === "linear_billing_inflate"
        ? 1.15
        : 1.0;
  const hiddenBonus = mode === "hidden_system_prompt" ? 240 : 0;
  const baseIn =
    exact?.promptText !== undefined
      ? mockCountTokens(exact.promptText, exact.model) + 8
      : inLen / 4 + 8;
  const baseOut =
    exact?.outputText !== undefined
      ? Math.max(1, mockCountTokens(exact.outputText, exact.model))
      : outLen / 4 + 4;
  let inTok = Math.max(8, Math.round(baseIn * mult)) + hiddenBonus;
  if (mode === "context_linearity_cliff") {
    inTok = Math.min(inTok, 600);
  }
  return {
    inTok,
    outTok: Math.max(1, Math.round(baseOut * mult)),
    thinkTok:
      thinkingLen > 0 ? Math.max(16, Math.round((thinkingLen / 3) * mult)) : 0,
  };
}

export function checkNegativeAuthOrModel(
  req: Request,
  url: URL,
  model?: string,
  temperature?: unknown,
): Response | null {
  const auth = req.headers.get("authorization") ?? "";
  const xApiKey = req.headers.get("x-api-key") ?? "";
  const googKey =
    req.headers.get("x-goog-api-key") ?? url.searchParams.get("key") ?? "";
  if (
    auth.includes("sk-llmcheck-invalid-key-000") ||
    xApiKey === "sk-llmcheck-invalid-key-000" ||
    googKey === "sk-llmcheck-invalid-key-000"
  ) {
    return Response.json(
      {
        error: {
          message: "Invalid API key provided",
          type: "authentication_error",
        },
      },
      { status: 401 },
    );
  }
  if (model === "llmcheck-nonexistent-model-404") {
    return Response.json(
      {
        error: {
          message: `Model '${model}' does not exist`,
          type: "invalid_request_error",
        },
      },
      { status: 404 },
    );
  }
  if (typeof temperature === "number" && (temperature < 0 || temperature > 2)) {
    return Response.json(
      {
        error: {
          message: `Invalid temperature ${temperature}: must be between 0 and 2`,
          type: "invalid_request_error",
        },
      },
      { status: 400 },
    );
  }
  return null;
}

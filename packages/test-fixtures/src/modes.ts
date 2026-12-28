export type FaultMode =
  | "healthy"
  | "http_200_empty"
  | "missing_done"
  | "utf8_split_corrupt"
  | "broken_tool_json"
  | "wrong_finish_reason"
  | "drop_thinking_signature"
  | "accept_tampered_signature"
  | "ignore_thinking_effort"
  | "inflate_usage"
  | "linear_billing_inflate"
  | "fake_prompt_cache"
  | "substitute_model"
  | "logprob_shift"
  | "mid_conversation_swap"
  | "truncate_context"
  | "probabilistic_mixing"
  | "quantization_jitter"
  | "degraded_capability"
  | "prompt_injection_vulnerable"
  | "overzealous_waf"
  | "ramp_up_knee_c4"
  | "corrupt_media"
  | "fake_streaming"
  | "hidden_system_prompt"
  | "corrupt_embedding_dim"
  | "flaky_once"
  | "context_linearity_cliff"
  | "spoof_rng_sequence"
  | "head_truncate_context"
  | "middle_compress_context";

export const VALID_SIG =
  "sig_authentic_llmcheck_verified_0123456789abcdef0123456789abcdef";

export interface MockWsData {
  model: string;
  isGeminiLive?: boolean;
}

export interface MockUsageCounts {
  readonly inTok: number;
  readonly outTok: number;
  readonly thinkTok: number;
}

export interface MockUsageExactInput {
  readonly promptText?: string;
  readonly outputText?: string;
  readonly model?: string;
}

export interface MockRouteContext {
  readonly mode: FaultMode;
  readonly seenPrompts: Set<string>;
  readonly videoJobs: Map<string, { polls: number }>;
  readonly geminiVideoOps: Map<string, { polls: number }>;
  readonly storedResponses: Map<string, string>;
  readonly uploadedFiles: Map<string, { id: string; filename: string }>;
  applyCacheTiming(cacheKey: string): Promise<{ cacheHit: boolean }>;
  mockCountTokens(text: string, model?: string): number;
  computeUsage(
    inLen: number,
    outLen: number,
    thinkingLen: number,
    exact?: MockUsageExactInput,
  ): MockUsageCounts;
  checkNegativeAuthOrModel(
    req: Request,
    url: URL,
    model?: string,
    temperature?: unknown,
  ): Response | null;
}

export function extractLastText(items: Array<Record<string, unknown>>): string {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (!item) continue;
    if (typeof item.content === "string") return item.content;
    if (Array.isArray(item.content)) {
      const texts = (item.content as Array<Record<string, unknown>>)
        .map((c) => (typeof c.text === "string" ? c.text : ""))
        .filter(Boolean);
      if (texts.length > 0) return texts.join("\n");
    }
    if (Array.isArray(item.parts)) {
      const texts = (item.parts as Array<Record<string, unknown>>)
        .map((p) => (typeof p.text === "string" ? p.text : ""))
        .filter(Boolean);
      if (texts.length > 0) return texts.join("\n");
    }
  }
  return "";
}

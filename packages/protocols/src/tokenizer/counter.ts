import { encode as encodeCl100k } from "gpt-tokenizer/encoding/cl100k_base";
import { encode as encodeO200k } from "gpt-tokenizer/encoding/o200k_base";
import type { ProtocolId } from "@llmcheck/spec";
import { getProtocolAdapter } from "../adapters/registry.ts";
import type { HfBpeTokenizer } from "./hf-engine.ts";
import { findHfTokenizerForModel } from "./hf-store.ts";

export type LocalTokenizerMethod =
  | "o200k_base"
  | "cl100k_base"
  | "hf_bpe"
  | "hf_unigram"
  | "calibrated_anchor"
  | "calibrated_heuristic";

export type LocalTokenizerConfidence =
  "exact" | "calibrated-anchor" | "heuristic";

export interface TokenCountResult {
  readonly tokens: number;
  readonly tokenIds?: readonly number[];
  readonly method: LocalTokenizerMethod;
  readonly confidence: LocalTokenizerConfidence;
  readonly encodingName: string;
}

const O200K_MODEL_RE =
  /(?:^|\/)(?:gpt-6|gpt-5|gpt-4o|gpt-4\.1|gpt-4\.5|o1|o3|o4|codex-mini|chatgpt-4o)/i;
const CL100K_MODEL_RE =
  /(?:^|\/)(?:gpt-4(?!o|\.[15])|gpt-3\.5|text-embedding-3)/i;

/**
 * Exact pure-TypeScript BPE encoder for OpenAI `o200k_base` and `cl100k_base`.
 */
export function encodeTokensExact(
  text: string,
  encoding: "o200k_base" | "cl100k_base",
): number[] {
  if (!text) return [];
  return encoding === "o200k_base" ? encodeO200k(text) : encodeCl100k(text);
}

function resolveTokenizerTarget(model?: string): {
  readonly method: LocalTokenizerMethod;
  readonly hf?: HfBpeTokenizer;
} {
  if (!model) return { method: "calibrated_heuristic" };
  const lower = model.toLowerCase().trim();
  const hf = findHfTokenizerForModel(lower);
  if (hf) {
    return {
      method: hf.modelType === "unigram" ? "hf_unigram" : "hf_bpe",
      hf,
    };
  }
  if (O200K_MODEL_RE.test(lower)) return { method: "o200k_base" };
  if (CL100K_MODEL_RE.test(lower)) return { method: "cl100k_base" };
  return { method: "calibrated_heuristic" };
}

/**
 * Resolves the exact local tokenizer encoding for a model ID when known.
 */
export function resolveTokenizerMethod(model?: string): LocalTokenizerMethod {
  return resolveTokenizerTarget(model).method;
}

/**
 * Calibrated multi-script BPE approximation for models without local vocab tables
 * (e.g., Anthropic Claude, Google Gemini, or uncached open-weight models).
 */
export function estimateTokensHeuristic(text: string): number {
  if (!text) return 0;
  let tokens = 0;
  let asciiRun = 0;
  let digitRun = 0;

  const flushRuns = () => {
    if (asciiRun > 0) {
      tokens += Math.ceil(asciiRun / 4);
      asciiRun = 0;
    }
    if (digitRun > 0) {
      tokens += Math.ceil(digitRun / 3);
      digitRun = 0;
    }
  };

  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0xac00 && code <= 0xd7af)
    ) {
      flushRuns();
      tokens += 1.35;
    } else if (code >= 0x1f300) {
      flushRuns();
      tokens += 2.2;
    } else if (code >= 0x30 && code <= 0x39) {
      if (asciiRun > 0) {
        tokens += Math.ceil(asciiRun / 4);
        asciiRun = 0;
      }
      digitRun += 1;
    } else if (
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a) ||
      code === 0x20
    ) {
      if (digitRun > 0) {
        tokens += Math.ceil(digitRun / 3);
        digitRun = 0;
      }
      asciiRun += 1;
    } else {
      flushRuns();
      tokens += 1;
    }
  }
  flushRuns();
  return Math.max(1, Math.round(tokens));
}

/**
 * Multi-tier local token counter:
 * - Tier 1: Exact `o200k_base` / `cl100k_base` BPE via `gpt-tokenizer` (zero error)
 * - Tier 2: Exact HuggingFace `tokenizer.json` BPE/Unigram when registered or cached on disk
 * - Tier 3: Calibrated multi-script heuristic fallback
 */
export function countTokensForModel(
  text: string,
  model?: string,
  opts?: { includeIds?: boolean },
): TokenCountResult {
  const { method, hf } = resolveTokenizerTarget(model);
  if (!text) {
    return {
      tokens: 0,
      ...(opts?.includeIds ? { tokenIds: [] } : {}),
      method,
      confidence: method === "calibrated_heuristic" ? "heuristic" : "exact",
      encodingName: method,
    };
  }

  if (method === "o200k_base" || method === "cl100k_base") {
    const ids = encodeTokensExact(text, method);
    return {
      tokens: ids.length,
      ...(opts?.includeIds ? { tokenIds: ids } : {}),
      method,
      confidence: "exact",
      encodingName: method,
    };
  }

  if (hf && (method === "hf_bpe" || method === "hf_unigram")) {
    const ids = hf.encode(text);
    return {
      tokens: ids.length,
      ...(opts?.includeIds ? { tokenIds: ids } : {}),
      method,
      confidence: "exact",
      encodingName: `${method}:${hf.name}`,
    };
  }

  return {
    tokens: estimateTokensHeuristic(text),
    method: "calibrated_heuristic",
    confidence: "heuristic",
    encodingName: "calibrated_heuristic",
  };
}

/**
 * Counts local tokens for a text string. When `model` is provided and maps to an
 * exact local BPE tokenizer (`o200k_base`, `cl100k_base`, or registered HF BPE),
 * returns the exact token count; otherwise uses the calibrated multi-script heuristic.
 */
export function estimateTokensLocal(text: string, model?: string): number {
  return countTokensForModel(text, model).tokens;
}

/**
 * Calibrated family token-ratio multiplier relative to o200k_base on standard
 * English technical prose — used for closed-source models (Claude / Gemini / Grok)
 * when called through OpenAI-compatible relays where native `count_tokens` is unavailable.
 */
export function estimateCalibratedAnchorTokens(
  text: string,
  model?: string,
): { tokens: number; calibrated: boolean; familyRatio: number } {
  const lower = (model ?? "").toLowerCase();
  const o200kCount = encodeTokensExact(text, "o200k_base").length;
  if (lower.includes("claude")) {
    return {
      tokens: Math.max(1, Math.round(o200kCount * 1.12)),
      calibrated: true,
      familyRatio: 1.12,
    };
  }
  if (lower.includes("gemini")) {
    return {
      tokens: Math.max(1, Math.round(o200kCount * 1.04)),
      calibrated: true,
      familyRatio: 1.04,
    };
  }
  if (lower.includes("grok")) {
    return {
      tokens: Math.max(1, Math.round(o200kCount * 1.05)),
      calibrated: true,
      familyRatio: 1.05,
    };
  }
  return {
    tokens: estimateTokensHeuristic(text),
    calibrated: false,
    familyRatio: 1.0,
  };
}

/**
 * Computes exact/calibrated chat-template framing + tool schema serialization overhead
 * by delegating protocol framing constants to the registered `ProtocolAdapter`.
 */
export function estimateRequestFramingTokens(params: {
  readonly protocol: ProtocolId;
  readonly model?: string;
  readonly system?: string;
  readonly messageCount: number;
  readonly tools?: ReadonlyArray<{
    readonly name: string;
    readonly description: string;
    readonly parameters: Record<string, unknown>;
  }>;
}): number {
  const adapter = getProtocolAdapter(params.protocol);
  return adapter.estimateFramingTokens({
    model: params.model,
    system: params.system,
    messageCount: params.messageCount,
    tools: params.tools,
    countTextTokens: (text, model) => countTokensForModel(text, model).tokens,
  });
}

/**
 * Computes multimodal input token estimates by delegating vision/PDF/audio
 * billing formulas to the registered `ProtocolAdapter`.
 */
export function estimateMultimodalInputTokens(params: {
  readonly protocol: ProtocolId;
  readonly model?: string;
  readonly images?: ReadonlyArray<{
    readonly width: number;
    readonly height: number;
    readonly detail?: "low" | "high";
  }>;
  readonly pdfPages?: number;
  readonly audioDurationSec?: number;
}): {
  totalTokens: number;
  breakdown: { images: number; pdf: number; audio: number };
} {
  const adapter = getProtocolAdapter(params.protocol);
  return adapter.estimateMultimodalTokens({
    model: params.model,
    images: params.images,
    pdfPages: params.pdfPages,
    audioDurationSec: params.audioDurationSec,
  });
}

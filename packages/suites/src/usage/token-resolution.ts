import {
  isReasoningExclusiveUsage,
  type ProtocolId,
  type UsageAuditResult,
  type UsageMetrics,
} from "@llmcheck/spec";
import {
  callCountTokens,
  countTokensForModel,
  estimateCalibratedAnchorTokens,
  estimateRequestFramingTokens,
  type LocalTokenizerConfidence,
} from "@llmcheck/protocols";
import { probeSignal } from "../helpers/raw-client.ts";
import type { SuiteExecutionContext } from "../types.ts";

export interface ReferenceTokenResolution {
  readonly tokens: number;
  readonly localTokens: number;
  readonly localMethod: UsageAuditResult["tokenizerMethod"];
  readonly localConfidence: LocalTokenizerConfidence;
  readonly method: UsageAuditResult["tokenizerMethod"];
  readonly confidence: UsageAuditResult["tokenizerConfidence"];
}

/**
 * Single canonical reference token count resolver shared across usage reconciliation
 * and 3-point OLS linear billing audit:
 *   1. Exact local BPE tokenizer (`o200k_base` / `cl100k_base` / `hf_bpe`)
 *   2. Native `count_tokens` API cross-check on Anthropic / Gemini when local count is heuristic
 *   3. Calibrated cross-tokenizer anchor (`calibrated_anchor`)
 *   4. Calibrated heuristic fallback
 */
export async function resolveReferenceTokenCount(
  ctx: Pick<
    SuiteExecutionContext,
    | "proxyBaseUrl"
    | "apiKey"
    | "protocol"
    | "model"
    | "authScheme"
    | "signal"
    | "timeoutMs"
  >,
  text: string,
  opts?: {
    readonly includeFraming?: boolean;
    readonly messageCount?: number;
  },
): Promise<ReferenceTokenResolution> {
  const local = countTokensForModel(text, ctx.model);

  let nativeCountTokens: number | undefined;
  if (
    local.confidence !== "exact" &&
    (ctx.protocol === "anthropic-messages" ||
      ctx.protocol === "gemini-generate") &&
    !ctx.signal.aborted
  ) {
    const nativeRes = await callCountTokens({
      baseUrl: ctx.proxyBaseUrl,
      apiKey: ctx.apiKey,
      protocol: ctx.protocol,
      model: ctx.model,
      authScheme: ctx.authScheme,
      text,
      signal: probeSignal(ctx),
    }).catch(() => undefined);
    if (nativeRes?.ok && nativeRes.inputTokens && nativeRes.inputTokens > 0) {
      nativeCountTokens = nativeRes.inputTokens;
    }
  }

  const anchored =
    nativeCountTokens === undefined && local.confidence !== "exact"
      ? estimateCalibratedAnchorTokens(text, ctx.model)
      : undefined;

  const method: UsageAuditResult["tokenizerMethod"] =
    nativeCountTokens !== undefined
      ? "native_api"
      : anchored?.calibrated
        ? "calibrated_anchor"
        : local.method;

  const confidence: UsageAuditResult["tokenizerConfidence"] =
    nativeCountTokens !== undefined
      ? "native-api"
      : anchored?.calibrated
        ? "calibrated-anchor"
        : local.confidence;

  const baseTokens =
    nativeCountTokens !== undefined
      ? nativeCountTokens
      : anchored?.calibrated
        ? anchored.tokens
        : local.tokens;

  let tokens = baseTokens;
  if (opts?.includeFraming && nativeCountTokens === undefined) {
    const framingEst = estimateRequestFramingTokens({
      protocol: ctx.protocol,
      model: ctx.model,
      messageCount: opts.messageCount ?? 1,
    });
    tokens =
      baseTokens +
      (local.confidence === "exact" || anchored?.calibrated
        ? framingEst
        : framingEst + 4);
  }

  return {
    tokens,
    localTokens: local.tokens,
    localMethod: local.method,
    localConfidence: local.confidence,
    method,
    confidence,
  };
}

/**
 * Estimates local output tokens for reconciliation without falsely flagging reasoning models.
 * Protocol-aware:
 * - Reasoning-exclusive protocols (e.g. Gemini `candidatesTokenCount` excludes `thoughtsTokenCount`):
 *   compares visible local estimate directly against `outputTokens`.
 * - Reasoning-inclusive protocols (OpenAI / Anthropic): when `reasoningTokens > 0` and either
 *   thinking text is hidden OR only a brief summary (much smaller than reported `reasoningTokens`),
 *   subtracts `reasoningTokens` from `outputTokens` and compares visible output.
 */
export function reconcileOutputTokensLocal(
  resp: {
    text: string;
    thinkingText?: string;
    usage: UsageMetrics;
  },
  model: string,
  protocol?: ProtocolId,
): { estOut: number; auditedReportedOut: number | undefined } {
  const repOut = resp.usage.outputTokens;
  const visibleEst = countTokensForModel(resp.text, model).tokens;
  if (repOut === undefined) {
    return { estOut: visibleEst, auditedReportedOut: undefined };
  }

  // Gemini `candidatesTokenCount` always excludes `thoughtsTokenCount` — even if a relay
  // strips `thoughtsTokenCount` from usage while streaming visible thought parts. Never
  // subtract reasoningTokens and never add local thinkingText tokens when auditing `outputTokens`.
  if (
    protocol === "gemini-generate" ||
    isReasoningExclusiveUsage(resp.usage, protocol)
  ) {
    return {
      estOut: visibleEst,
      auditedReportedOut: repOut,
    };
  }

  const reasoningTokens =
    typeof resp.usage.reasoningTokens === "number" &&
    Number.isFinite(resp.usage.reasoningTokens) &&
    resp.usage.reasoningTokens > 0
      ? resp.usage.reasoningTokens
      : 0;

  if (resp.thinkingText && resp.thinkingText.trim().length > 0) {
    const thinkingEst = countTokensForModel(resp.thinkingText, model).tokens;
    // OpenAI Responses `thinkingText` is ALWAYS a post-hoc `reasoning_summary_text` (not raw
    // billed `reasoning_tokens`), and any other protocol emitting a brief summary (<50% of
    // reported reasoningTokens) also bills opaque internal reasoning inside `outputTokens`.
    if (
      reasoningTokens > 0 &&
      repOut > reasoningTokens &&
      (protocol === "openai-responses" || thinkingEst < reasoningTokens * 0.5)
    ) {
      return {
        estOut: visibleEst,
        auditedReportedOut: repOut - reasoningTokens,
      };
    }
    return {
      estOut: visibleEst + thinkingEst,
      auditedReportedOut: repOut,
    };
  }

  const opaqueReasoning =
    reasoningTokens > 0 && repOut > reasoningTokens ? reasoningTokens : 0;
  return {
    estOut: visibleEst,
    auditedReportedOut: repOut - opaqueReasoning,
  };
}

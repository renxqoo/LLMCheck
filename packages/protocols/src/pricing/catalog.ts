import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  ModelPricing,
  ModelPricingInput,
  PricingConfig,
  PricingSource,
  ProtocolId,
  UsageMetrics,
} from "@llmcheck/spec";
import pricingCatalogJson from "../pricing-catalog.json" with { type: "json" };
import {
  effectiveInputTokens,
  effectiveOutputTokens,
} from "../usage/accounting.ts";

export interface PricingContext {
  readonly target?: PricingConfig;
  readonly run?: PricingConfig;
}

export interface ResolvedModelPricing {
  readonly pricing: ModelPricing;
  readonly source: PricingSource;
  readonly multiplier: number;
}

export interface CostBreakdown {
  readonly costUsd: number;
  readonly source: PricingSource;
  readonly multiplier: number;
  readonly pricing: ModelPricing;
}

export interface CacheSavingsEntry {
  readonly model: string;
  readonly protocol?: ProtocolId;
  readonly effectiveInputTokens: number;
  readonly verifiedCacheReadTokens: number;
  readonly reportedCacheReadTokens: number;
  readonly cacheCreationTokens?: number;
}

interface CompiledPricingRule {
  readonly match: RegExp;
  readonly pricing: ModelPricing;
}

const ANTHROPIC_HINT_RE = /claude|opus|sonnet|haiku/i;
const DEFAULT_PRICING: ModelPricing = pricingCatalogJson.defaultPricing;

const BUILTIN_PRICING_RULES: readonly CompiledPricingRule[] =
  pricingCatalogJson.rules.map((r) => ({
    match: new RegExp(r.pattern, "i"),
    pricing: r.pricing,
  }));

let customPricingRules: readonly CompiledPricingRule[] | null = null;

function nonNeg(v: number | undefined): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
}

function roundUsd(v: number): number {
  return Number.isFinite(v)
    ? Math.max(0, Math.round(v * 1_000_000) / 1_000_000)
    : 0;
}

function validRate(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

function validMultiplier(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;
}

function normalizeModelPricing(
  input: ModelPricingInput,
  modelHint?: string,
): ModelPricing | null {
  if (
    !validRate(input.inputPerMillionUsd) ||
    !validRate(input.outputPerMillionUsd)
  ) {
    return null;
  }
  const inputRate = input.inputPerMillionUsd;
  const outputRate = input.outputPerMillionUsd;
  const isAnthropic = ANTHROPIC_HINT_RE.test(modelHint ?? "");
  const cacheWriteRate = validRate(input.cacheWritePerMillionUsd)
    ? input.cacheWritePerMillionUsd
    : roundUsd(inputRate * (isAnthropic ? 1.25 : 1.0));
  const cacheReadRate = validRate(input.cacheReadPerMillionUsd)
    ? input.cacheReadPerMillionUsd
    : roundUsd(inputRate * (isAnthropic ? 0.1 : 0.25));
  const fixedCallUsd = validRate(input.fixedCallUsd)
    ? input.fixedCallUsd
    : undefined;
  return {
    inputPerMillionUsd: inputRate,
    outputPerMillionUsd: outputRate,
    cacheWritePerMillionUsd: cacheWriteRate,
    cacheReadPerMillionUsd: cacheReadRate,
    ...(fixedCallUsd !== undefined ? { fixedCallUsd } : {}),
  };
}

function scalePricing(pricing: ModelPricing, multiplier: number): ModelPricing {
  if (multiplier === 1) return pricing;
  return {
    inputPerMillionUsd: roundUsd(pricing.inputPerMillionUsd * multiplier),
    outputPerMillionUsd: roundUsd(pricing.outputPerMillionUsd * multiplier),
    cacheReadPerMillionUsd: roundUsd(
      pricing.cacheReadPerMillionUsd * multiplier,
    ),
    cacheWritePerMillionUsd: roundUsd(
      pricing.cacheWritePerMillionUsd * multiplier,
    ),
    ...(pricing.fixedCallUsd !== undefined
      ? { fixedCallUsd: roundUsd(pricing.fixedCallUsd * multiplier) }
      : {}),
  };
}

function escapeRegexChars(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchSimpleGlob(pattern: string, model: string): boolean {
  const collapsed = pattern.replace(/\*+/g, "*");
  const parts = collapsed.split("*").map(escapeRegexChars);
  return new RegExp(`^${parts.join(".*")}$`, "i").test(model);
}

function matchModelPricingMap(
  model: string,
  models: Record<string, ModelPricingInput> | undefined,
): ModelPricing | undefined {
  if (!models) return undefined;
  const lowerModel = model.toLowerCase();
  const entries = Object.entries(models);
  // Pass 1: exact case-insensitive model ID match (never accidentally hits sibling models like gpt-4o-mini)
  for (const [key, raw] of entries) {
    if (key.toLowerCase() === lowerModel) {
      return normalizeModelPricing(raw, model) ?? undefined;
    }
  }
  // Pass 2: explicit anchored wildcard glob match (e.g. "gpt-4o-*", ReDoS-safe)
  for (const [pattern, raw] of entries) {
    if (!pattern.includes("*")) continue;
    if (matchSimpleGlob(pattern, model)) {
      return normalizeModelPricing(raw, `${pattern} ${model}`) ?? undefined;
    }
  }
  return undefined;
}

/**
 * Loads optional user pricing overrides from `~/.llmcheck/pricing-catalog.json`
 * (or `LLMCHECK_PRICING_FILE`) so pricing never goes stale without code releases.
 */
export function reloadCustomPricingCatalog(customPath?: string): number {
  const filePath =
    customPath ??
    process.env.LLMCHECK_PRICING_FILE ??
    join(homedir(), ".llmcheck", "pricing-catalog.json");
  if (!existsSync(filePath)) {
    customPricingRules = [];
    return 0;
  }
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as {
      rules?: Array<{ pattern: string; pricing: ModelPricingInput }>;
    };
    const parsed: CompiledPricingRule[] = [];
    for (const r of raw.rules ?? []) {
      if (typeof r.pattern !== "string" || !r.pricing) continue;
      const normalized = normalizeModelPricing(r.pricing, r.pattern);
      if (!normalized) continue;
      try {
        parsed.push({
          match: new RegExp(r.pattern, "i"),
          pricing: normalized,
        });
      } catch {
        // Skip invalid regex rule
      }
    }
    customPricingRules = parsed;
    return parsed.length;
  } catch {
    customPricingRules = [];
    return 0;
  }
}

export function getPricingCatalogVersion(): string {
  return pricingCatalogJson.catalogVersion;
}

export function resolveEffectiveMultiplier(ctx?: PricingContext): number {
  return (
    validMultiplier(ctx?.run?.multiplier) ??
    validMultiplier(ctx?.target?.multiplier) ??
    1
  );
}

export function resolveModelPricing(
  model: string,
  ctx?: PricingContext,
): ResolvedModelPricing {
  const runHit = matchModelPricingMap(model, ctx?.run?.models);
  if (runHit) {
    return { pricing: runHit, source: "run", multiplier: 1 };
  }

  const runMult = validMultiplier(ctx?.run?.multiplier);
  const targetHit = matchModelPricingMap(model, ctx?.target?.models);
  if (targetHit) {
    const mult = runMult ?? 1;
    return {
      pricing: scalePricing(targetHit, mult),
      source: "target",
      multiplier: mult,
    };
  }

  const mult = resolveEffectiveMultiplier(ctx);
  if (customPricingRules === null) {
    reloadCustomPricingCatalog();
  }
  for (const rule of customPricingRules ?? []) {
    if (rule.match.test(model)) {
      return {
        pricing: scalePricing(rule.pricing, mult),
        source: "custom",
        multiplier: mult,
      };
    }
  }
  for (const rule of BUILTIN_PRICING_RULES) {
    if (rule.match.test(model)) {
      return {
        pricing: scalePricing(rule.pricing, mult),
        source: "builtin",
        multiplier: mult,
      };
    }
  }
  return {
    pricing: scalePricing(DEFAULT_PRICING, mult),
    source: "fallback",
    multiplier: mult,
  };
}

export function getModelPricing(
  model: string,
  ctx?: PricingContext,
): ModelPricing {
  return resolveModelPricing(model, ctx).pricing;
}

export function estimateCostBreakdown(
  model: string,
  usage: UsageMetrics,
  protocol?: ProtocolId,
  ctx?: PricingContext,
): CostBreakdown {
  const resolved = resolveModelPricing(model, ctx);
  if (
    typeof usage.estimatedCostUsd === "number" &&
    Number.isFinite(usage.estimatedCostUsd)
  ) {
    return {
      costUsd: roundUsd(nonNeg(usage.estimatedCostUsd)),
      source: resolved.source,
      multiplier: resolved.multiplier,
      pricing: resolved.pricing,
    };
  }

  const { pricing } = resolved;
  const input = effectiveInputTokens(usage, protocol);
  const cacheCreate = nonNeg(usage.cacheCreationInputTokens);
  const cacheRead = nonNeg(usage.cacheReadInputTokens);
  const output = effectiveOutputTokens(usage, protocol);

  const nonCachedInput = Math.max(0, input - cacheRead - cacheCreate);

  // Keep sub-microdollar reads until they are added to the run total.
  const cost =
    (nonCachedInput / 1_000_000) * nonNeg(pricing.inputPerMillionUsd) +
    (cacheCreate / 1_000_000) * nonNeg(pricing.cacheWritePerMillionUsd) +
    (cacheRead / 1_000_000) * nonNeg(pricing.cacheReadPerMillionUsd) +
    (output / 1_000_000) * nonNeg(pricing.outputPerMillionUsd);

  return {
    costUsd: Number.isFinite(cost) ? Math.round(cost * 1e10) / 1e10 : 0,
    source: resolved.source,
    multiplier: resolved.multiplier,
    pricing,
  };
}

export function estimateCostUsd(
  model: string,
  usage: UsageMetrics,
  protocol?: ProtocolId,
  ctx?: PricingContext,
): number {
  return estimateCostBreakdown(model, usage, protocol, ctx).costUsd;
}

export function estimateFixedCallCostUsd(
  model: string,
  fallbackUsd: number,
  ctx?: PricingContext,
): CostBreakdown {
  const resolved = resolveModelPricing(model, ctx);
  const costUsd =
    resolved.pricing.fixedCallUsd !== undefined
      ? roundUsd(resolved.pricing.fixedCallUsd)
      : roundUsd(nonNeg(fallbackUsd) * resolved.multiplier);
  return {
    costUsd,
    source: resolved.source,
    multiplier: resolved.multiplier,
    pricing: resolved.pricing,
  };
}

/**
 * Computes true dollar-weighted net input cache savings percentage across one or
 * more audited model calls using actual resolved model input, cacheRead, and
 * cacheWrite rates (deducting Anthropic-style cache write surcharges when present).
 * Returns `undefined` when no cache reads were reported, and `0` when all reported
 * cache reads were unverified/fabricated or undiscounted.
 */
export function computeVerifiedCacheSavingsPct(
  entries: readonly CacheSavingsEntry[],
  ctx?: PricingContext,
): number | undefined {
  let reportedReadTotal = 0;
  let verifiedReadTotal = 0;
  let baselineInputUsd = 0;
  let savedInputUsd = 0;

  for (const entry of entries) {
    const effIn = nonNeg(entry.effectiveInputTokens);
    const reportedRead = nonNeg(entry.reportedCacheReadTokens);
    const verifiedRead = Math.min(effIn, nonNeg(entry.verifiedCacheReadTokens));
    const cacheCreate = Math.min(effIn, nonNeg(entry.cacheCreationTokens));
    reportedReadTotal += reportedRead;
    verifiedReadTotal += verifiedRead;
    if (effIn <= 0) continue;

    const { pricing } = resolveModelPricing(entry.model, ctx);
    const inputRate = nonNeg(pricing.inputPerMillionUsd);
    const cacheReadRate = nonNeg(pricing.cacheReadPerMillionUsd);
    const cacheWriteRate = nonNeg(pricing.cacheWritePerMillionUsd);
    const savingRate = Math.max(0, inputRate - cacheReadRate);
    const writeSurchargeRate = Math.max(0, cacheWriteRate - inputRate);
    baselineInputUsd += (effIn / 1_000_000) * inputRate;
    savedInputUsd +=
      (verifiedRead / 1_000_000) * savingRate -
      (cacheCreate / 1_000_000) * writeSurchargeRate;
  }

  if (reportedReadTotal <= 0) return undefined;
  if (verifiedReadTotal <= 0 || baselineInputUsd <= 0) return 0;
  return Math.min(
    100,
    Math.round((savedInputUsd / baselineInputUsd) * 1000) / 10,
  );
}

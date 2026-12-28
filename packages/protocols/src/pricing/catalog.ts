import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ProtocolId, UsageMetrics } from "@llmcheck/spec";
import pricingCatalogJson from "../pricing-catalog.json" with { type: "json" };
import {
  effectiveOutputTokens,
  isCacheExclusiveUsage,
} from "../usage/accounting.ts";

export interface ModelPricing {
  readonly inputPerMillionUsd: number;
  readonly outputPerMillionUsd: number;
  readonly cacheReadPerMillionUsd: number;
  readonly cacheWritePerMillionUsd: number;
}

interface CompiledPricingRule {
  readonly match: RegExp;
  readonly pricing: ModelPricing;
}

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
      rules?: Array<{ pattern: string; pricing: ModelPricing }>;
    };
    const parsed: CompiledPricingRule[] = [];
    for (const r of raw.rules ?? []) {
      if (
        typeof r.pattern === "string" &&
        r.pricing &&
        typeof r.pricing.inputPerMillionUsd === "number" &&
        Number.isFinite(r.pricing.inputPerMillionUsd) &&
        r.pricing.inputPerMillionUsd >= 0 &&
        typeof r.pricing.outputPerMillionUsd === "number" &&
        Number.isFinite(r.pricing.outputPerMillionUsd) &&
        r.pricing.outputPerMillionUsd >= 0
      ) {
        const inputRate = r.pricing.inputPerMillionUsd;
        const outputRate = r.pricing.outputPerMillionUsd;
        const cacheWriteRate =
          typeof r.pricing.cacheWritePerMillionUsd === "number" &&
          Number.isFinite(r.pricing.cacheWritePerMillionUsd) &&
          r.pricing.cacheWritePerMillionUsd >= 0
            ? r.pricing.cacheWritePerMillionUsd
            : Math.round(inputRate * 1.25 * 1000) / 1000;
        const cacheReadRate =
          typeof r.pricing.cacheReadPerMillionUsd === "number" &&
          Number.isFinite(r.pricing.cacheReadPerMillionUsd) &&
          r.pricing.cacheReadPerMillionUsd >= 0
            ? r.pricing.cacheReadPerMillionUsd
            : Math.round(inputRate * 0.1 * 1000) / 1000;
        parsed.push({
          match: new RegExp(r.pattern, "i"),
          pricing: {
            inputPerMillionUsd: inputRate,
            outputPerMillionUsd: outputRate,
            cacheWritePerMillionUsd: cacheWriteRate,
            cacheReadPerMillionUsd: cacheReadRate,
          },
        });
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

export function getModelPricing(model: string): ModelPricing {
  if (customPricingRules === null) {
    reloadCustomPricingCatalog();
  }
  for (const rule of customPricingRules ?? []) {
    if (rule.match.test(model)) {
      return rule.pricing;
    }
  }
  for (const rule of BUILTIN_PRICING_RULES) {
    if (rule.match.test(model)) {
      return rule.pricing;
    }
  }
  return DEFAULT_PRICING;
}

export function estimateCostUsd(
  model: string,
  usage: UsageMetrics,
  protocol?: ProtocolId,
): number {
  const pricing = getModelPricing(model);
  const rawInput = nonNeg(usage.inputTokens);
  const cacheCreate = nonNeg(usage.cacheCreationInputTokens);
  const cacheRead = nonNeg(usage.cacheReadInputTokens);
  const output = effectiveOutputTokens(usage);

  const exclusive = isCacheExclusiveUsage(usage, protocol);
  const nonCachedInput = exclusive
    ? rawInput
    : Math.max(0, rawInput - cacheRead - cacheCreate);

  const cost =
    (nonCachedInput / 1_000_000) * nonNeg(pricing.inputPerMillionUsd) +
    (cacheCreate / 1_000_000) * nonNeg(pricing.cacheWritePerMillionUsd) +
    (cacheRead / 1_000_000) * nonNeg(pricing.cacheReadPerMillionUsd) +
    (output / 1_000_000) * nonNeg(pricing.outputPerMillionUsd);
  return Number.isFinite(cost)
    ? Math.max(0, Math.round(cost * 1_000_000) / 1_000_000)
    : 0;
}

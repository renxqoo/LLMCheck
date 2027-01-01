import type { ProtocolId, RunBudget, UsageMetrics } from "@llmcheck/spec";
import {
  effectiveInputTokens,
  effectiveOutputTokens,
  estimateCostBreakdown,
  estimateFixedCallCostUsd,
  type PricingContext,
} from "@llmcheck/protocols";

export interface BudgetSnapshot {
  readonly estimatedCostUsd: number;
  readonly budgetLimitUsd: number;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly totalTokens: number;
  readonly localEstimatedCostUsd: number;
  readonly fallbackPricingModels: readonly string[];
  readonly pricingMultiplier?: number;
  readonly exceeded: boolean;
  readonly exceededReason?: string;
}

interface ChargeDelta {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly estimatedCostUsd: number;
  readonly fallbackModel?: string;
  readonly appliedMultiplier?: number;
  readonly localFallback?: boolean;
}

function nonNeg(v: number | undefined): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
}

function roundUsd(v: number): number {
  return Math.round(v * 1e10) / 1e10;
}

export class BudgetGuard {
  private inputTokens = 0;
  private outputTokens = 0;
  private estimatedCostUsd = 0;
  private localEstimatedCostUsd = 0;
  private appliedMultiplier: number | undefined;
  private readonly fallbackPricingModels = new Set<string>();
  private exceeded = false;
  private exceededReason: string | undefined;

  constructor(
    private readonly budget: RunBudget,
    private readonly abortController: AbortController,
    private readonly onUpdate?: (snapshot: BudgetSnapshot) => void,
    private readonly pricingContext?: PricingContext,
  ) {}

  private measure(
    model: string,
    usage: UsageMetrics,
    protocol?: ProtocolId,
    pricingOverride?: PricingContext,
  ): ChargeDelta {
    const breakdown = estimateCostBreakdown(
      model,
      usage,
      protocol,
      pricingOverride ?? this.pricingContext,
    );
    const hasExplicitUsd =
      typeof usage.estimatedCostUsd === "number" &&
      Number.isFinite(usage.estimatedCostUsd);
    return {
      inputTokens: nonNeg(effectiveInputTokens(usage, protocol)),
      outputTokens: nonNeg(effectiveOutputTokens(usage, protocol)),
      estimatedCostUsd: nonNeg(breakdown.costUsd),
      ...(!hasExplicitUsd &&
      breakdown.source === "fallback" &&
      breakdown.costUsd > 0
        ? { fallbackModel: model }
        : {}),
      ...(!hasExplicitUsd &&
      pricingOverride === undefined &&
      breakdown.multiplier !== 1 &&
      breakdown.costUsd > 0
        ? { appliedMultiplier: breakdown.multiplier }
        : {}),
    };
  }

  // One accumulator per attempt, independent of concurrent cases. Steps
  // are incremental, while SDK terminal results and wire totals overlap.
  beginAttempt(model: string, protocol: ProtocolId) {
    const paid = { inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 };
    let recordedFixedCall = false;
    let recordedOtherModel = false;
    const add = (m: ChargeDelta) => {
      paid.inputTokens += m.inputTokens;
      paid.outputTokens += m.outputTokens;
      paid.estimatedCostUsd += m.estimatedCostUsd;
      this.apply(m);
    };
    const steps = { ...paid };
    const reconcile = (m: ChargeDelta) => {
      const deltaInput = nonNeg(m.inputTokens - paid.inputTokens);
      const deltaOutput = nonNeg(m.outputTokens - paid.outputTokens);
      // When a secondary model (e.g. VLM roundtrip in image_gen) already paid for all
      // observed wire tokens at its own rate, do not re-bill a phantom USD delta using `def.model`.
      const deltaCost =
        recordedOtherModel && deltaInput === 0 && deltaOutput === 0
          ? 0
          : roundUsd(nonNeg(m.estimatedCostUsd - paid.estimatedCostUsd));
      const delta: ChargeDelta = {
        inputTokens: deltaInput,
        outputTokens: deltaOutput,
        estimatedCostUsd: deltaCost,
        fallbackModel: deltaCost > 0 ? m.fallbackModel : undefined,
        appliedMultiplier: deltaCost > 0 ? m.appliedMultiplier : undefined,
      };
      if (delta.inputTokens || delta.outputTokens || delta.estimatedCostUsd > 0)
        add(delta);
    };
    return {
      record: (name: string, usage: UsageMetrics) => {
        if (name !== model) recordedOtherModel = true;
        const m = this.measure(name, usage, protocol);
        steps.inputTokens += m.inputTokens;
        steps.outputTokens += m.outputTokens;
        steps.estimatedCostUsd += m.estimatedCostUsd;
        reconcile({ ...m, ...steps });
      },
      recordFixedCall: (name: string, fallbackUsd: number) => {
        recordedFixedCall = true;
        const breakdown = estimateFixedCallCostUsd(
          name,
          fallbackUsd,
          this.pricingContext,
        );
        steps.estimatedCostUsd += breakdown.costUsd;
        add({
          inputTokens: 0,
          outputTokens: 0,
          estimatedCostUsd: breakdown.costUsd,
          ...(breakdown.source === "fallback" && breakdown.costUsd > 0
            ? { fallbackModel: name }
            : {}),
          ...(breakdown.multiplier !== 1 && breakdown.costUsd > 0
            ? { appliedMultiplier: breakdown.multiplier }
            : {}),
        });
      },
      reconcile: (usage?: UsageMetrics) => {
        if (usage) reconcile(this.measure(model, usage, protocol));
      },
      hasRecordedCharge: () =>
        recordedFixedCall ||
        paid.inputTokens > 0 ||
        paid.outputTokens > 0 ||
        paid.estimatedCostUsd > 0,
      recordLocalFallback: (name: string, usage: UsageMetrics | undefined) => {
        if (
          !usage ||
          recordedFixedCall ||
          paid.inputTokens > 0 ||
          paid.outputTokens > 0 ||
          paid.estimatedCostUsd > 0
        ) {
          return;
        }
        const m = this.measure(name, usage, protocol);
        if (m.inputTokens || m.outputTokens || m.estimatedCostUsd > 0) {
          add({ ...m, localFallback: true });
        }
      },
    };
  }

  record(
    model: string,
    usage: UsageMetrics | undefined,
    protocol?: ProtocolId,
    pricingOverride?: PricingContext,
  ): BudgetSnapshot {
    return this.recordWithCost(model, usage, protocol, pricingOverride)
      .snapshot;
  }

  recordWithCost(
    model: string,
    usage: UsageMetrics | undefined,
    protocol?: ProtocolId,
    pricingOverride?: PricingContext,
  ): { snapshot: BudgetSnapshot; costUsd: number } {
    const measured = usage
      ? this.measure(model, usage, protocol, pricingOverride)
      : undefined;
    const snapshot = this.apply(measured);
    return { snapshot, costUsd: measured?.estimatedCostUsd ?? 0 };
  }

  private apply(m?: ChargeDelta): BudgetSnapshot {
    if (m) {
      this.inputTokens += m.inputTokens;
      this.outputTokens += m.outputTokens;
      this.estimatedCostUsd = roundUsd(
        this.estimatedCostUsd + m.estimatedCostUsd,
      );
      if (m.localFallback) {
        this.localEstimatedCostUsd = roundUsd(
          this.localEstimatedCostUsd + m.estimatedCostUsd,
        );
      }
      if (m.fallbackModel) {
        this.fallbackPricingModels.add(m.fallbackModel);
      }
      if (m.appliedMultiplier !== undefined) {
        this.appliedMultiplier = m.appliedMultiplier;
      }
    }

    const totalTokens = this.inputTokens + this.outputTokens;
    if (!this.exceeded) {
      if (this.estimatedCostUsd > this.budget.maxUsd) {
        this.exceeded = true;
        this.exceededReason = `Estimated cost $${this.estimatedCostUsd.toFixed(4)} exceeded budget limit $${this.budget.maxUsd.toFixed(4)}`;
        this.abortController.abort(new Error(this.exceededReason));
      } else if (
        this.budget.maxTokens !== undefined &&
        totalTokens > this.budget.maxTokens
      ) {
        this.exceeded = true;
        this.exceededReason = `Total tokens ${totalTokens} exceeded budget token limit ${this.budget.maxTokens}`;
        this.abortController.abort(new Error(this.exceededReason));
      }
    }

    const snap = this.snapshot();
    this.onUpdate?.(snap);
    return snap;
  }

  isExceeded(): boolean {
    return this.exceeded;
  }

  getReason(): string | undefined {
    return this.exceededReason;
  }

  snapshot(): BudgetSnapshot {
    return {
      estimatedCostUsd: this.estimatedCostUsd,
      budgetLimitUsd: this.budget.maxUsd,
      totalInputTokens: this.inputTokens,
      totalOutputTokens: this.outputTokens,
      totalTokens: this.inputTokens + this.outputTokens,
      localEstimatedCostUsd: this.localEstimatedCostUsd,
      fallbackPricingModels: [...this.fallbackPricingModels].sort(),
      ...(this.appliedMultiplier !== undefined
        ? { pricingMultiplier: this.appliedMultiplier }
        : {}),
      exceeded: this.exceeded,
      exceededReason: this.exceededReason,
    };
  }
}

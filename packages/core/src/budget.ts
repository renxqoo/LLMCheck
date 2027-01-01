import type { ProtocolId, RunBudget, UsageMetrics } from "@llmcheck/spec";
import {
  effectiveInputTokens,
  effectiveOutputTokens,
  estimateCostUsd,
} from "@llmcheck/protocols";

export interface BudgetSnapshot {
  readonly estimatedCostUsd: number;
  readonly budgetLimitUsd: number;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly totalTokens: number;
  readonly exceeded: boolean;
  readonly exceededReason?: string;
}

function nonNeg(v: number | undefined): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
}

function measure(model: string, usage: UsageMetrics, protocol?: ProtocolId) {
  return {
    inputTokens: nonNeg(effectiveInputTokens(usage, protocol)),
    outputTokens: nonNeg(effectiveOutputTokens(usage, protocol)),
    estimatedCostUsd: nonNeg(
      usage.estimatedCostUsd ?? estimateCostUsd(model, usage, protocol),
    ),
  };
}

export class BudgetGuard {
  private inputTokens = 0;
  private outputTokens = 0;
  private estimatedCostUsd = 0;
  private exceeded = false;
  private exceededReason: string | undefined;

  constructor(
    private readonly budget: RunBudget,
    private readonly abortController: AbortController,
    private readonly onUpdate?: (snapshot: BudgetSnapshot) => void,
  ) {}

  // One accumulator per attempt, independent of concurrent cases. Steps
  // are incremental, while SDK terminal results and wire totals overlap.
  beginAttempt(model: string, protocol: ProtocolId) {
    const paid = { inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 };
    const steps = { ...paid };
    const reconcile = (observed: typeof paid) => {
      const delta = {
        inputTokens: nonNeg(observed.inputTokens - paid.inputTokens),
        outputTokens: nonNeg(observed.outputTokens - paid.outputTokens),
        estimatedCostUsd: nonNeg(
          observed.estimatedCostUsd - paid.estimatedCostUsd,
        ),
      };
      if (!delta.inputTokens && !delta.outputTokens && !delta.estimatedCostUsd)
        return;
      paid.inputTokens += delta.inputTokens;
      paid.outputTokens += delta.outputTokens;
      paid.estimatedCostUsd += delta.estimatedCostUsd;
      this.apply(delta);
    };
    return {
      record: (name: string, usage: UsageMetrics) => {
        // The proxy may already have billed this step before the SDK reports it.
        const m = measure(name, usage, protocol);
        steps.inputTokens += m.inputTokens;
        steps.outputTokens += m.outputTokens;
        steps.estimatedCostUsd += m.estimatedCostUsd;
        reconcile(steps);
      },
      reconcile: (usage?: UsageMetrics) => {
        if (usage) reconcile(measure(model, usage, protocol));
      },
    };
  }

  record(
    model: string,
    usage: UsageMetrics | undefined,
    protocol?: ProtocolId,
  ): BudgetSnapshot {
    return this.apply(usage && measure(model, usage, protocol));
  }

  private apply(m?: ReturnType<typeof measure>): BudgetSnapshot {
    if (m) {
      this.inputTokens += m.inputTokens;
      this.outputTokens += m.outputTokens;
      // Catalog rates have up to four decimals per million tokens.
      this.estimatedCostUsd =
        Math.round((this.estimatedCostUsd + m.estimatedCostUsd) * 1e10) / 1e10;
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
      exceeded: this.exceeded,
      exceededReason: this.exceededReason,
    };
  }
}

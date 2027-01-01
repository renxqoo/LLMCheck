import {
  ALL_PROTOCOLS,
  LLMCheckError,
  RunPlanInputSchema,
  testSetSuites,
  type PlannedCase,
  type PlannedRun,
  type PricingConfig,
  type ProbeBlock,
  type ProtocolId,
  type RunPlanInput,
  type SuiteId,
  type TestSetSnapshot,
} from "@llmcheck/spec";
import {
  estimateCostBreakdown,
  estimateFixedCallCostUsd,
  type PricingContext,
} from "@llmcheck/protocols";
import { findCatalogRuleForCase } from "./catalog.ts";
import {
  getSuiteModule,
  listSuiteModules,
  type SuitePerProtocolContext,
  type SuitePlanBaseContext,
} from "./registry.ts";
import { buildScenarioCases } from "./scenario-suite.ts";
import { PRESET_SUITES, type SuiteCaseDefinition } from "./types.ts";

export function resolveSuitesForPlan(plan: RunPlanInput): SuiteId[] {
  if (plan.testSetSnapshot)
    return testSetSuites(plan.testSetSnapshot.definition);
  if (plan.suites && plan.suites.length > 0) {
    return Array.from(new Set(plan.suites));
  }
  if (plan.scenarios) return ["scenario"];
  return [...PRESET_SUITES[plan.preset]];
}

function sanitizeModelSlug(model: string): string {
  return (
    model
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 48) || "model"
  );
}

function matchesProbeFilter(
  c: SuiteCaseDefinition,
  probe: ProbeBlock,
): boolean {
  if (probe.includeRules && probe.includeRules.length > 0) {
    const rule = findCatalogRuleForCase(c.caseId);
    const wanted = new Set(probe.includeRules.map((r) => r.toUpperCase()));
    if (!rule || !wanted.has(rule.ruleId.toUpperCase())) {
      return false;
    }
  }
  if (probe.includeCases && probe.includeCases.length > 0) {
    const matched = probe.includeCases.some((pattern) => {
      if (pattern.includes("*")) {
        const escaped = pattern
          .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
          .replace(/\*/g, ".*");
        return new RegExp(`^${escaped}$`).test(c.caseId);
      }
      return c.caseId === pattern || c.caseId.includes(pattern);
    });
    if (!matched) return false;
  }
  return true;
}

function buildEffectivePlanForProbe(
  basePlan: RunPlanInput,
  probe: ProbeBlock,
): RunPlanInput {
  const result: RunPlanInput = {
    ...basePlan,
    protocols: probe.protocols ?? basePlan.protocols,
    crossProtocolMatrix: probe.protocols ? false : basePlan.crossProtocolMatrix,
    drivers: probe.drivers ?? basePlan.drivers,
    suites: [probe.suite],
  };
  const { embeddingModel, ...options } = probe.options ?? {};
  if (embeddingModel) result.embeddingModel = embeddingModel;
  for (const key of Object.keys(options) as (keyof typeof options)[]) {
    const patch = options[key];
    if (patch)
      Object.assign(result, {
        [key]: RunPlanInputSchema.shape[key].parse({
          ...basePlan[key],
          ...patch,
        }),
      });
  }
  // Images and cursor chains constrain the transport as well as individual
  // fields. Validate the effective probe in isolation from sibling suites.
  if (probe.suite === "multimodal" || probe.suite === "long-task") {
    const checked = RunPlanInputSchema.safeParse({
      models: result.models,
      protocols: result.protocols,
      crossProtocolMatrix: result.crossProtocolMatrix,
      drivers: result.drivers,
      suites: result.suites,
      ...(probe.suite === "multimodal"
        ? { multimodal: result.multimodal }
        : { longTask: result.longTask, thinking: result.thinking }),
    });
    if (!checked.success)
      throw new LLMCheckError(
        "VALIDATION_ERROR",
        `Probe "${probe.id}": ${checked.error.issues[0]!.message}`,
      );
  }
  return result;
}

// Both presets and TestSets must assign the same suffixes to colliding models.
function* modelEntries(models: string[]) {
  const used = new Set<string>();
  const nextSuffix = new Map<string, number>();
  for (const model of models) {
    const base = sanitizeModelSlug(model);
    let slug = base;
    let suffix = nextSuffix.get(base) ?? 2;
    while (used.has(slug)) slug = `${base}_${suffix++}`;
    used.add(slug);
    nextSuffix.set(base, suffix);
    yield {
      model,
      identify: (c: SuiteCaseDefinition) =>
        models.length === 1
          ? c
          : {
              ...c,
              caseId: `${c.caseId}@${slug}`,
              title: `[${model}] ${c.title}`,
            },
    };
  }
}

function buildCasesFromTestSetSnapshot(
  plan: RunPlanInput,
  snapshot: TestSetSnapshot,
): SuiteCaseDefinition[] {
  const def = snapshot.definition;
  const enabledProbes = def.probes.filter((p) => p.enabled !== false);
  const suiteProbeCounts = new Map<SuiteId, number>();
  for (const p of enabledProbes) {
    suiteProbeCounts.set(p.suite, (suiteProbeCounts.get(p.suite) ?? 0) + 1);
  }

  const baseProtocols = plan.crossProtocolMatrix
    ? [...ALL_PROTOCOLS]
    : Array.from(new Set(plan.protocols));
  const baseDrivers = Array.from(new Set(plan.drivers));
  const allCases: SuiteCaseDefinition[] = [];
  const maxCases = 1000;
  function appendCase(c: SuiteCaseDefinition): void {
    if (allCases.length >= maxCases) {
      throw new LLMCheckError(
        "VALIDATION_ERROR",
        `TestSet expands to more than ${maxCases} cases. Reduce models, probes or matrix variants.`,
      );
    }
    allCases.push(c);
  }

  const probes = enabledProbes.map((probe) => {
    const ctx: SuitePlanBaseContext = {
      plan: buildEffectivePlanForProbe(plan, probe),
      protocols: probe.protocols ?? baseProtocols,
      drivers: probe.drivers ?? baseDrivers,
      smokeOnly: false,
    };
    return { probe, mod: getSuiteModule(probe.suite), ctx };
  });

  const decorateCase = (
    c: SuiteCaseDefinition,
    probe: ProbeBlock,
    probePlan: RunPlanInput,
  ): SuiteCaseDefinition => ({
    ...c,
    caseId:
      (suiteProbeCounts.get(probe.suite) ?? 0) > 1
        ? `${probe.id}::${c.caseId}`
        : c.caseId,
    title: probe.label ? `[${probe.label}] ${c.title}` : c.title,
    timeoutMs: c.timeoutMs ?? def.defaults.caseTimeoutMs,
    probeId: probe.id,
    required: probe.required,
    weight: probe.weight,
    tags: probe.tags,
    run: async (ctx) => {
      const outcome = await c.run({ ...ctx, plan: probePlan });
      return {
        ...outcome,
        metrics: {
          ...outcome.metrics,
          probeId: probe.id,
          ...(probe.label ? { probeLabel: probe.label } : {}),
          required: probe.required,
          weight: probe.weight,
          tags: probe.tags,
        },
      };
    },
  });

  for (const { model, identify } of modelEntries(plan.models)) {
    const modelCases: SuiteCaseDefinition[] = [];

    // 1. Custom cases
    if (def.cases.length > 0) {
      for (const protocol of baseProtocols) {
        modelCases.push(
          ...buildScenarioCases(
            {
              timeoutMs: def.defaults.caseTimeoutMs ?? 60_000,
              tools: def.tools,
              cases: def.cases,
            },
            plan,
            protocol,
            model,
            {
              defaultMatrix: def.defaults.matrix,
              defaultJudge: def.defaults.judge,
              defaultTimeoutMs: def.defaults.caseTimeoutMs,
            },
          ),
        );
      }
    }

    // 2. Built-in probe blocks for each model/protocol pair
    for (const { probe, mod, ctx: baseCtx } of probes) {
      if (!mod) continue;
      if (mod.buildPerProtocol) {
        for (const protocol of baseCtx.protocols) {
          const protoCtx: SuitePerProtocolContext = {
            ...baseCtx,
            protocol,
            model,
          };
          const built = mod
            .buildPerProtocol(protoCtx)
            .filter((c) => matchesProbeFilter(c, probe))
            .map((c) => decorateCase(c, probe, baseCtx.plan));
          if (built.length > 0) {
            if (mod.prependPerProtocol?.(protoCtx)) {
              modelCases.unshift(...built);
            } else {
              modelCases.push(...built);
            }
          }
        }
      }
    }

    for (const c of modelCases) appendCase(identify(c));
  }

  // 3. Shared (model-independent) probes count toward the same limit.
  for (const { probe, mod, ctx: baseCtx } of probes) {
    if (!mod?.buildShared) continue;
    const built = mod
      .buildShared(baseCtx)
      .filter((c) => matchesProbeFilter(c, probe))
      .map((c) => decorateCase(c, probe, baseCtx.plan));
    for (const c of built) appendCase(c);
  }

  const coveredProbes = new Set(allCases.map((c) => c.probeId));
  const coveredScenarios = new Set(allCases.map((c) => c.scenarioId));
  for (const probe of enabledProbes) {
    if (probe.required && !coveredProbes.has(probe.id))
      throw new LLMCheckError(
        "VALIDATION_ERROR",
        `Required probe "${probe.id}" matched no cases. Check its filters.`,
      );
  }
  for (const item of def.cases) {
    if (item.required && !coveredScenarios.has(item.id))
      throw new LLMCheckError(
        "VALIDATION_ERROR",
        `Required case "${item.id}" has no matching protocol and driver.`,
      );
  }
  return allCases;
}

export function buildSuiteCases(plan: RunPlanInput): SuiteCaseDefinition[] {
  const cases = plan.testSetSnapshot
    ? buildCasesFromTestSetSnapshot(plan, plan.testSetSnapshot)
    : buildPresetCases(plan);
  if (!cases.length)
    throw new LLMCheckError(
      "VALIDATION_ERROR",
      "No cases selected. Check the selected protocols, drivers and filters.",
    );
  const ids = new Set<string>();
  for (const c of cases) {
    if (ids.has(c.caseId))
      throw new LLMCheckError(
        "VALIDATION_ERROR",
        `Duplicate planned case "${c.caseId}"`,
      );
    ids.add(c.caseId);
  }
  return cases;
}

function buildPresetCases(plan: RunPlanInput): SuiteCaseDefinition[] {
  const suites = resolveSuitesForPlan(plan);
  const selectedSuites = new Set<SuiteId>(suites);
  const activeModules = listSuiteModules().filter((mod) =>
    selectedSuites.has(mod.id),
  );
  const protocols = plan.crossProtocolMatrix
    ? [...ALL_PROTOCOLS]
    : Array.from(new Set(plan.protocols));
  const drivers = Array.from(new Set(plan.drivers));
  const smokeOnly = plan.preset === "smoke";
  const cases: SuiteCaseDefinition[] = [];

  const baseCtx: SuitePlanBaseContext = {
    plan,
    protocols,
    drivers,
    smokeOnly,
  };

  for (const { model, identify } of modelEntries(plan.models)) {
    const modelCases: SuiteCaseDefinition[] = [];

    for (const protocol of protocols) {
      const protoCtx: SuitePerProtocolContext = {
        ...baseCtx,
        protocol,
        model,
      };
      for (const mod of activeModules) {
        if (!mod.buildPerProtocol) continue;
        const built = mod.buildPerProtocol(protoCtx);
        if (built.length === 0) continue;
        if (mod.prependPerProtocol?.(protoCtx)) {
          modelCases.unshift(...built);
        } else {
          modelCases.push(...built);
        }
      }
    }

    for (const c of modelCases) cases.push(identify(c));
  }

  // Hoist model-independent suites outside the model loop so multi-model runs
  // do not execute duplicate copies or collide on caseId.
  for (const mod of activeModules) {
    if (!mod.buildShared) continue;
    cases.push(...mod.buildShared(baseCtx));
  }

  return cases;
}

export interface PlanPricingOptions {
  readonly pricingContext?: PricingContext;
  readonly resolveTargetPricing?: (targetName: string) => {
    readonly defaultModel?: string;
    readonly protocols?: readonly ProtocolId[];
    readonly pricing?: PricingConfig;
  } | null;
}

export function buildPlannedRun(
  targetLabel: string,
  plan: RunPlanInput,
  options?: PlanPricingOptions,
): PlannedRun {
  const pricingContext = options?.pricingContext;
  const resolveTargetPricing = options?.resolveTargetPricing;
  const effectivePricing: PricingContext | undefined =
    pricingContext || plan.pricing
      ? {
          target: pricingContext?.target,
          run: pricingContext?.run ?? plan.pricing,
        }
      : undefined;
  const suites = resolveSuitesForPlan(plan);
  const defs = buildSuiteCases(plan);
  const fallbackModels = new Set<string>();
  let estimatedJudgeUsd = 0;
  let estimatedJudgeTokens = 0;
  let appliedMultiplier: number | undefined;

  const cases: PlannedCase[] = defs.map((d) => {
    let estimatedUsd: number;
    let pricingBasis: "tokens" | "fixed";
    let pricingSource: PlannedCase["pricingSource"];
    let usedMult: number;

    if (d.estimatedFixedUsd !== undefined) {
      const breakdown = estimateFixedCallCostUsd(
        d.model,
        d.estimatedFixedUsd,
        effectivePricing,
      );
      estimatedUsd = breakdown.costUsd;
      pricingBasis = "fixed";
      pricingSource = breakdown.source;
      usedMult = breakdown.multiplier;
    } else {
      const outputTokens =
        d.estimatedOutputTokens ?? Math.round(d.estimatedTokens * 0.3);
      const inputTokens =
        d.estimatedOutputTokens === undefined
          ? Math.round(d.estimatedTokens * 0.7)
          : Math.max(0, d.estimatedTokens - outputTokens);
      const breakdown = estimateCostBreakdown(
        d.model,
        { inputTokens, outputTokens },
        d.protocol,
        effectivePricing,
      );
      estimatedUsd = breakdown.costUsd;
      pricingBasis = "tokens";
      pricingSource = breakdown.source;
      usedMult = breakdown.multiplier;
    }

    if (usedMult !== 1) appliedMultiplier = usedMult;
    if (pricingSource === "fallback" && estimatedUsd > 0) {
      fallbackModels.add(d.model);
    }

    if (d.estimatedJudge) {
      const isSeparateTarget =
        d.estimatedJudge.mode === "target" &&
        Boolean(d.estimatedJudge.targetName);
      const judgeTarget = isSeparateTarget
        ? resolveTargetPricing?.(d.estimatedJudge.targetName!)
        : null;
      const judgeModel =
        d.estimatedJudge.model ?? judgeTarget?.defaultModel ?? d.model;
      const judgeProtocol =
        d.estimatedJudge.protocol ??
        judgeTarget?.protocols?.[0] ??
        (isSeparateTarget ? "openai-chat" : d.protocol);
      const judgePricing: PricingContext | undefined = isSeparateTarget
        ? { target: judgeTarget?.pricing }
        : effectivePricing;
      const judgeBreakdown = estimateCostBreakdown(
        judgeModel,
        {
          inputTokens: d.estimatedJudge.inputTokens,
          outputTokens: d.estimatedJudge.outputTokens,
        },
        judgeProtocol,
        judgePricing,
      );
      estimatedJudgeUsd += judgeBreakdown.costUsd;
      estimatedJudgeTokens +=
        d.estimatedJudge.inputTokens + d.estimatedJudge.outputTokens;
      if (judgeBreakdown.source === "fallback" && judgeBreakdown.costUsd > 0) {
        fallbackModels.add(judgeModel);
      }
    }

    return {
      suiteId: d.suiteId,
      caseId: d.caseId,
      title: d.title,
      protocol: d.protocol,
      driver: d.driver,
      model: d.model,
      estimatedTokens: d.estimatedTokens,
      estimatedUsd,
      pricingBasis,
      pricingSource,
    };
  });

  const estimatedTotalTokens =
    cases.reduce((acc, c) => acc + c.estimatedTokens, 0) + estimatedJudgeTokens;
  const roundedJudgeUsd = Math.round(estimatedJudgeUsd * 1_000_000) / 1_000_000;
  const estimatedTotalUsd =
    Math.round(
      (cases.reduce((acc, c) => acc + c.estimatedUsd, 0) + roundedJudgeUsd) *
        1_000_000,
    ) / 1_000_000;

  return {
    targetLabel,
    preset: plan.preset,
    suites,
    caseCount: cases.length,
    estimatedTotalTokens,
    estimatedTotalUsd,
    ...(roundedJudgeUsd > 0 ? { estimatedJudgeUsd: roundedJudgeUsd } : {}),
    ...(appliedMultiplier !== undefined
      ? { pricingMultiplier: appliedMultiplier }
      : {}),
    ...(fallbackModels.size > 0
      ? { fallbackPricingModels: [...fallbackModels].sort() }
      : {}),
    budgetLimitUsd: plan.budget?.maxUsd ?? 1.0,
    cases,
  };
}

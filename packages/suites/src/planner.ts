import {
  ALL_PROTOCOLS,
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
  type SuitePerModelContext,
  type SuitePerProtocolContext,
  type SuitePlanBaseContext,
} from "./registry.ts";
import { buildScenarioCases } from "./scenario-suite.ts";
import { PRESET_SUITES, type SuiteCaseDefinition } from "./types.ts";

export function resolveSuitesForPlan(plan: RunPlanInput): SuiteId[] {
  if (plan.testSetSnapshot) {
    const out = new Set<SuiteId>();
    for (const probe of plan.testSetSnapshot.definition.probes) {
      if (probe.enabled !== false) out.add(probe.suite);
    }
    if (plan.testSetSnapshot.definition.cases.length > 0) {
      out.add("scenario");
    }
    if (out.size > 0) return Array.from(out);
  }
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
  const opts = probe.options;
  return {
    ...basePlan,
    protocols: probe.protocols ?? basePlan.protocols,
    drivers: probe.drivers ?? basePlan.drivers,
    suites: [probe.suite],
    ...(opts?.longTask
      ? {
          longTask: {
            steps: opts.longTask.steps ?? basePlan.longTask?.steps ?? 5,
            templates: opts.longTask.templates ??
              basePlan.longTask?.templates ?? [
                "deterministic-chain",
                "parallel-tools",
              ],
            contextPressureTokens:
              opts.longTask.contextPressureTokens ??
              basePlan.longTask?.contextPressureTokens ??
              0,
            stepTimeoutMs:
              opts.longTask.stepTimeoutMs ??
              basePlan.longTask?.stepTimeoutMs ??
              45_000,
          },
        }
      : {}),
    ...(opts?.longContext
      ? { longContext: { ...basePlan.longContext, ...opts.longContext } }
      : {}),
    ...(opts?.fingerprint
      ? {
          fingerprint: {
            depth:
              opts.fingerprint.depth ??
              basePlan.fingerprint?.depth ??
              "standard",
            samplesPerCell:
              opts.fingerprint.samplesPerCell ??
              basePlan.fingerprint?.samplesPerCell ??
              6,
            contextDepths: opts.fingerprint.contextDepths ??
              basePlan.fingerprint?.contextDepths ?? [2000, 8000, 16000],
            batchConsistencyRuns:
              opts.fingerprint.batchConsistencyRuns ??
              basePlan.fingerprint?.batchConsistencyRuns ??
              4,
            ...basePlan.fingerprint,
            ...opts.fingerprint,
          },
        }
      : {}),
    ...(opts?.capability
      ? {
          capability: {
            sandboxMode:
              opts.capability.sandboxMode ??
              basePlan.capability?.sandboxMode ??
              "subprocess",
            ...basePlan.capability,
            ...opts.capability,
          },
        }
      : {}),
    ...(opts?.safety ? { safety: { ...basePlan.safety, ...opts.safety } } : {}),
    ...(opts?.multimodal
      ? {
          multimodal: {
            modalities: opts.multimodal.modalities ??
              basePlan.multimodal?.modalities ?? [
                "image-vision",
                "image-gen",
                "audio-tts",
                "audio-stt",
                "video-gen",
              ],
            pollTimeoutMs:
              opts.multimodal.pollTimeoutMs ??
              basePlan.multimodal?.pollTimeoutMs ??
              60_000,
            pollIntervalMs:
              opts.multimodal.pollIntervalMs ??
              basePlan.multimodal?.pollIntervalMs ??
              500,
            ...basePlan.multimodal,
            ...opts.multimodal,
          },
        }
      : {}),
    ...(opts?.stability
      ? {
          stability: {
            concurrency:
              opts.stability.concurrency ??
              basePlan.stability?.concurrency ??
              4,
            waves: opts.stability.waves ?? basePlan.stability?.waves ?? 1,
            maxP95TtftMs:
              opts.stability.maxP95TtftMs ??
              basePlan.stability?.maxP95TtftMs ??
              5000,
            ...basePlan.stability,
            ...opts.stability,
          },
        }
      : {}),
    ...(opts?.thinking
      ? {
          thinking: {
            enabled:
              opts.thinking.enabled ?? basePlan.thinking?.enabled ?? true,
            lowEffort:
              opts.thinking.lowEffort ?? basePlan.thinking?.lowEffort ?? "low",
            highEffort:
              opts.thinking.highEffort ??
              basePlan.thinking?.highEffort ??
              "high",
            budgetTokens:
              opts.thinking.budgetTokens ??
              basePlan.thinking?.budgetTokens ??
              2048,
            verifyTamperedSignature:
              opts.thinking.verifyTamperedSignature ??
              basePlan.thinking?.verifyTamperedSignature ??
              true,
          },
        }
      : {}),
    ...(opts?.protocolOptions
      ? {
          protocolOptions: {
            testBuiltInTools:
              opts.protocolOptions.testBuiltInTools ??
              basePlan.protocolOptions?.testBuiltInTools ??
              true,
            testStatefulResponses:
              opts.protocolOptions.testStatefulResponses ??
              basePlan.protocolOptions?.testStatefulResponses ??
              true,
            testAuxiliaryEndpoints:
              opts.protocolOptions.testAuxiliaryEndpoints ??
              basePlan.protocolOptions?.testAuxiliaryEndpoints ??
              false,
            ...basePlan.protocolOptions,
            ...opts.protocolOptions,
          },
        }
      : {}),
    ...(opts?.embeddingModel ? { embeddingModel: opts.embeddingModel } : {}),
  };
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
  const multiModel = plan.models.length > 1;
  const usedModelSlugs = new Set<string>();
  const nextSuffix = new Map<string, number>();
  const allCases: SuiteCaseDefinition[] = [];

  const decorateCase = (
    c: SuiteCaseDefinition,
    probe: ProbeBlock,
    needsProbePrefix: boolean,
  ): SuiteCaseDefinition => ({
    ...c,
    caseId: needsProbePrefix ? `${probe.id}::${c.caseId}` : c.caseId,
    title: probe.label ? `[${probe.label}] ${c.title}` : c.title,
    timeoutMs: c.timeoutMs ?? def.defaults.caseTimeoutMs,
    probeId: probe.id,
    required: probe.required,
    weight: probe.weight,
    tags: probe.tags,
    run: async (ctx) => {
      const probePlan = buildEffectivePlanForProbe(ctx.plan, probe);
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

  for (const model of plan.models) {
    const baseSlug = sanitizeModelSlug(model);
    let modelSlug = baseSlug;
    let suffix = nextSuffix.get(baseSlug) ?? 2;
    while (usedModelSlugs.has(modelSlug)) modelSlug = `${baseSlug}_${suffix++}`;
    usedModelSlugs.add(modelSlug);
    nextSuffix.set(baseSlug, suffix);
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

    // 2. Built-in probe blocks (per-protocol & per-model)
    for (const probe of enabledProbes) {
      const mod = getSuiteModule(probe.suite);
      if (!mod) continue;
      const probePlan = buildEffectivePlanForProbe(plan, probe);
      const probeProtocols = probe.protocols
        ? Array.from(new Set(probe.protocols))
        : baseProtocols;
      const probeDrivers = probe.drivers
        ? Array.from(new Set(probe.drivers))
        : baseDrivers;
      const needsPrefix = (suiteProbeCounts.get(probe.suite) ?? 0) > 1;
      const baseCtx: SuitePlanBaseContext = {
        plan: probePlan,
        protocols: probeProtocols,
        drivers: probeDrivers,
        smokeOnly: false,
      };

      if (mod.buildPerProtocol) {
        for (const protocol of probeProtocols) {
          const protoCtx: SuitePerProtocolContext = {
            ...baseCtx,
            protocol,
            model,
          };
          const built = mod
            .buildPerProtocol(protoCtx)
            .filter((c) => matchesProbeFilter(c, probe))
            .map((c) => decorateCase(c, probe, needsPrefix));
          if (built.length > 0) {
            if (mod.prependPerProtocol?.(protoCtx)) {
              modelCases.unshift(...built);
            } else {
              modelCases.push(...built);
            }
          }
        }
      }

      if (mod.buildPerModel) {
        const built = mod
          .buildPerModel({ ...baseCtx, model })
          .filter((c) => matchesProbeFilter(c, probe))
          .map((c) => decorateCase(c, probe, needsPrefix));
        modelCases.push(...built);
      }
    }

    for (const c of modelCases) {
      allCases.push(
        multiModel
          ? {
              ...c,
              caseId: `${c.caseId}@${modelSlug}`,
              title: `[${model}] ${c.title}`,
            }
          : c,
      );
    }
  }

  // 3. Shared (model-independent) probes (kept ahead of any safety cap)
  const sharedCases: SuiteCaseDefinition[] = [];
  for (const probe of enabledProbes) {
    const mod = getSuiteModule(probe.suite);
    if (!mod?.buildShared) continue;
    const probePlan = buildEffectivePlanForProbe(plan, probe);
    const probeProtocols = probe.protocols
      ? Array.from(new Set(probe.protocols))
      : baseProtocols;
    const probeDrivers = probe.drivers
      ? Array.from(new Set(probe.drivers))
      : baseDrivers;
    const needsPrefix = (suiteProbeCounts.get(probe.suite) ?? 0) > 1;
    const built = mod
      .buildShared({
        plan: probePlan,
        protocols: probeProtocols,
        drivers: probeDrivers,
        smokeOnly: false,
      })
      .filter((c) => matchesProbeFilter(c, probe))
      .map((c) => decorateCase(c, probe, needsPrefix));
    sharedCases.push(...built);
  }

  const MAX_TESTSET_CASES = 1000;
  const remainingSlots = Math.max(0, MAX_TESTSET_CASES - sharedCases.length);
  return [...allCases.slice(0, remainingSlots), ...sharedCases];
}

export function buildSuiteCases(plan: RunPlanInput): SuiteCaseDefinition[] {
  if (plan.testSetSnapshot) {
    return buildCasesFromTestSetSnapshot(plan, plan.testSetSnapshot);
  }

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
  const multiModel = plan.models.length > 1;
  const usedModelSlugs = new Set<string>();
  const nextSuffix = new Map<string, number>();
  const cases: SuiteCaseDefinition[] = [];

  const baseCtx: SuitePlanBaseContext = {
    plan,
    protocols,
    drivers,
    smokeOnly,
  };

  for (const model of plan.models) {
    const baseSlug = sanitizeModelSlug(model);
    let modelSlug = baseSlug;
    let suffix = nextSuffix.get(baseSlug) ?? 2;
    while (usedModelSlugs.has(modelSlug)) modelSlug = `${baseSlug}_${suffix++}`;
    usedModelSlugs.add(modelSlug);
    nextSuffix.set(baseSlug, suffix);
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

    const modelCtx: SuitePerModelContext = { ...baseCtx, model };
    for (const mod of activeModules) {
      if (!mod.buildPerModel) continue;
      modelCases.push(...mod.buildPerModel(modelCtx));
    }

    for (const c of modelCases) {
      cases.push(
        multiModel
          ? {
              ...c,
              caseId: `${c.caseId}@${modelSlug}`,
              title: `[${model}] ${c.title}`,
            }
          : c,
      );
    }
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

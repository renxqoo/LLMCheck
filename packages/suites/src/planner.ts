import {
  ALL_PROTOCOLS,
  type PlannedCase,
  type PlannedRun,
  type RunPlanInput,
  type SuiteId,
} from "@llmcheck/spec";
import { estimateCostUsd } from "@llmcheck/protocols";
import {
  listSuiteModules,
  type SuitePerModelContext,
  type SuitePerProtocolContext,
  type SuitePlanBaseContext,
} from "./registry.ts";
import { PRESET_SUITES, type SuiteCaseDefinition } from "./types.ts";

export function resolveSuitesForPlan(plan: RunPlanInput): SuiteId[] {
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

export function buildSuiteCases(plan: RunPlanInput): SuiteCaseDefinition[] {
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

export function buildPlannedRun(
  targetLabel: string,
  plan: RunPlanInput,
): PlannedRun {
  const suites = resolveSuitesForPlan(plan);
  const defs = buildSuiteCases(plan);
  const cases: PlannedCase[] = defs.map((d) => {
    const estUsd = estimateCostUsd(d.model, {
      inputTokens:
        d.estimatedOutputTokens === undefined
          ? Math.round(d.estimatedTokens * 0.7)
          : d.estimatedTokens - d.estimatedOutputTokens,
      outputTokens:
        d.estimatedOutputTokens ?? Math.round(d.estimatedTokens * 0.3),
    });
    return {
      suiteId: d.suiteId,
      caseId: d.caseId,
      title: d.title,
      protocol: d.protocol,
      driver: d.driver,
      model: d.model,
      estimatedTokens: d.estimatedTokens,
      estimatedUsd: estUsd,
    };
  });

  const estimatedTotalTokens = cases.reduce(
    (acc, c) => acc + c.estimatedTokens,
    0,
  );
  const estimatedTotalUsd =
    Math.round(cases.reduce((acc, c) => acc + c.estimatedUsd, 0) * 1_000_000) /
    1_000_000;

  return {
    targetLabel,
    preset: plan.preset,
    suites,
    caseCount: cases.length,
    estimatedTotalTokens,
    estimatedTotalUsd,
    budgetLimitUsd: plan.budget?.maxUsd ?? 1.0,
    cases,
  };
}

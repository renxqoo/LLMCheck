import {
  LLMCheckError,
  RunPlanInputSchema,
  type RunPlanInput,
  type SuiteId,
  type TestSetRecord,
  type TestSetSnapshot,
} from "@llmcheck/spec";
import type { TestSetService } from "./test-set-service.ts";

export interface ResolvedTestSetPlan {
  readonly plan: RunPlanInput;
  readonly snapshot?: TestSetSnapshot;
}

/**
 * Resolves `testSetId`, `testSetName`, or inline `testSet` on an incoming `RunPlanInput`
 * by merging the TestSet's execution defaults with any explicit runtime overrides, and
 * attaching an immutable `TestSetSnapshot` for deterministic execution & historical audit.
 */
export function resolveTestSetForRunPlan(
  rawInput: RunPlanInput,
  testSetService: Pick<TestSetService, "get">,
  rawKeysProvided?: ReadonlySet<string>,
): ResolvedTestSetPlan {
  // Already resolved (e.g. re-run from stored snapshot)
  if (rawInput.testSetSnapshot) {
    return { plan: rawInput, snapshot: rawInput.testSetSnapshot };
  }

  const ref = rawInput.testSetId ?? rawInput.testSetName;
  let snapshot: TestSetSnapshot | undefined;

  if (ref) {
    const record: TestSetRecord | null = testSetService.get(ref);
    if (!record) {
      throw new LLMCheckError("NOT_FOUND", `TestSet "${ref}" not found`);
    }
    snapshot = {
      id: record.id,
      name: record.name,
      title: record.title,
      version: record.version,
      definition: structuredClone(record.definition),
    };
  } else if (rawInput.testSet) {
    snapshot = {
      name: "inline-testset",
      title: "Inline Custom TestSet",
      version: 1,
      definition: structuredClone(rawInput.testSet),
    };
  }

  if (!snapshot) {
    return { plan: rawInput };
  }

  const def = snapshot.definition;
  const d = def.defaults;
  const hasKey = (k: string) => rawKeysProvided?.has(k) ?? false;

  const derivedSuites = new Set<SuiteId>();
  for (const probe of def.probes) {
    if (probe.enabled !== false) derivedSuites.add(probe.suite);
  }
  if (def.cases.length > 0) derivedSuites.add("scenario");

  const effectiveProtocols = hasKey("protocols")
    ? rawInput.protocols
    : d.protocols;
  const effectiveDrivers = hasKey("drivers") ? rawInput.drivers : d.drivers;
  const effectiveCrossProtocol = hasKey("crossProtocolMatrix")
    ? rawInput.crossProtocolMatrix
    : d.crossProtocolMatrix;
  const effectiveConcurrency = hasKey("concurrency")
    ? rawInput.concurrency
    : d.concurrency;

  const merged: RunPlanInput = RunPlanInputSchema.parse({
    ...rawInput,
    testSetId: snapshot.id,
    testSetName: snapshot.name,
    testSetSnapshot: snapshot,
    protocols: effectiveProtocols,
    crossProtocolMatrix: effectiveCrossProtocol,
    drivers: effectiveDrivers,
    suites: Array.from(derivedSuites),
    rubric: hasKey("rubric")
      ? rawInput.rubric
      : (def.standard?.baseRubric ?? "relay-production"),
    rubricOverrides: hasKey("rubricOverrides")
      ? rawInput.rubricOverrides
      : def.standard?.rubricOverrides,
    traceMode: hasKey("traceMode") ? rawInput.traceMode : d.traceMode,
    flakeRetries: hasKey("flakeRetries")
      ? rawInput.flakeRetries
      : d.flakeRetries,
    concurrency: effectiveConcurrency,
    budget: hasKey("budget") ? rawInput.budget : (d.budget ?? rawInput.budget),
    modelParams:
      d.modelParams || rawInput.modelParams
        ? { ...d.modelParams, ...rawInput.modelParams }
        : undefined,
    thinking:
      d.thinking || rawInput.thinking
        ? {
            enabled: rawInput.thinking?.enabled ?? d.thinking?.enabled ?? true,
            lowEffort:
              rawInput.thinking?.lowEffort ?? d.thinking?.lowEffort ?? "low",
            highEffort:
              rawInput.thinking?.highEffort ?? d.thinking?.highEffort ?? "high",
            budgetTokens:
              rawInput.thinking?.budgetTokens ??
              d.thinking?.budgetTokens ??
              2048,
            verifyTamperedSignature:
              rawInput.thinking?.verifyTamperedSignature ??
              d.thinking?.verifyTamperedSignature ??
              true,
          }
        : undefined,
  });

  return { plan: merged, snapshot };
}

import {
  LLMCheckError,
  RunPlanInputSchema,
  type ParsedRunRequest,
  type RunPlanInput,
  testSetSuites,
  type TestSetRecord,
  type TestSetSnapshot,
} from "@llmcheck/spec";
import type { TestSetService } from "./test-set-service.ts";

function mergeOptions<T extends object>(defaults?: T, patch?: Partial<T>) {
  if (!patch) return defaults;
  const supplied = Object.entries(patch).filter(
    ([, value]) => value !== undefined,
  );
  return { ...defaults, ...Object.fromEntries(supplied) };
}

/**
 * Resolves `testSetId`, `testSetName`, or inline `testSet` on an incoming request
 * by merging the TestSet's execution defaults with any explicit runtime overrides, and
 * attaching an immutable `TestSetSnapshot` for deterministic execution & historical audit.
 */
export function resolveTestSetForRunPlan(
  { expectedTestSet, testSet, ...rawInput }: ParsedRunRequest,
  testSetService: Pick<TestSetService, "get">,
): RunPlanInput {
  // Already resolved (e.g. re-run from stored snapshot)
  if (rawInput.testSetSnapshot) {
    return RunPlanInputSchema.parse(rawInput);
  }

  const ref = rawInput.testSetId ?? rawInput.testSetName;
  let snapshot: TestSetSnapshot | undefined;

  if (ref) {
    const record: TestSetRecord | null = testSetService.get(ref);
    if (
      expectedTestSet &&
      (record?.id !== expectedTestSet.id ||
        record.version !== expectedTestSet.version)
    ) {
      throw new LLMCheckError(
        "RUN_CONFLICT",
        "The selected playbook changed. Refresh the configuration and review the new estimate.",
      );
    }
    if (!record) {
      throw new LLMCheckError("NOT_FOUND", `TestSet "${ref}" not found`);
    }
    if (
      (rawInput.testSetId && rawInput.testSetId !== record.id) ||
      (rawInput.testSetName && rawInput.testSetName !== record.name)
    ) {
      throw new LLMCheckError(
        "VALIDATION_ERROR",
        "TestSet id and name must match the saved TestSet",
      );
    }
    snapshot = {
      id: record.id,
      name: record.name,
      title: record.title,
      version: record.version,
      definition: structuredClone(record.definition),
    };
  } else if (testSet) {
    snapshot = {
      name: "inline-testset",
      title: "Inline Custom TestSet",
      version: 1,
      definition: structuredClone(testSet),
    };
  }

  if (!snapshot) {
    return RunPlanInputSchema.parse(rawInput);
  }

  const def = snapshot.definition;
  const d = def.defaults;
  return RunPlanInputSchema.parse({
    ...rawInput,
    testSetId: snapshot.id,
    testSetName: snapshot.name,
    testSetSnapshot: snapshot,
    protocols: rawInput.protocols ?? d.protocols,
    crossProtocolMatrix: rawInput.crossProtocolMatrix ?? d.crossProtocolMatrix,
    drivers: rawInput.drivers ?? d.drivers,
    suites: testSetSuites(def),
    rubric: rawInput.rubric ?? def.standard?.baseRubric ?? "relay-production",
    rubricOverrides: mergeOptions(
      def.standard?.rubricOverrides,
      rawInput.rubricOverrides,
    ),
    traceMode: rawInput.traceMode ?? d.traceMode,
    flakeRetries: rawInput.flakeRetries ?? d.flakeRetries,
    concurrency: rawInput.concurrency ?? d.concurrency,
    budget: mergeOptions(d.budget, rawInput.budget),
    modelParams: mergeOptions(d.modelParams, rawInput.modelParams),
    thinking: mergeOptions(d.thinking, rawInput.thinking),
  });
}

import { z } from "zod";
import {
  TestSetCaseSchema,
  TestSetToolSchema,
  TestSetToolCallExpectationSchema,
  validateScenarioCases,
} from "./test-sets.ts";

// Inline scenario files reject unknown fields and non-JSON tool payloads.
// Case defaults, matrix limits, and cross-reference rules are shared.
const jsonObject = z.record(z.string(), z.json());
const tool = TestSetToolSchema.strict().extend({ parameters: jsonObject });
const call = TestSetToolCallExpectationSchema.strict().extend({
  arguments: jsonObject,
});
const scenario = TestSetCaseSchema.strict().safeExtend({
  calls: z.array(call).max(12).default([]),
});

export const ScenarioOptionsSchema = z
  .strictObject({
    timeoutMs: z.number().int().positive().max(3600000).default(60000),
    tools: z.array(tool).max(64).default([]),
    cases: z.array(scenario).min(1).max(200),
  })
  .superRefine(validateScenarioCases);

export type ScenarioOptions = z.infer<typeof ScenarioOptionsSchema>;

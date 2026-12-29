import { readFileSync } from "node:fs";
import { extname } from "node:path";
import { parse as parseYaml } from "yaml";
import {
  LLMCheckError,
  RunPlanInputSchema,
  type RunPlanInput,
} from "@llmcheck/spec";

export function loadRunPlanWithMeta(filePath: string): {
  plan: RunPlanInput;
  explicitKeys: ReadonlySet<string>;
} {
  let rawText: string;
  try {
    rawText = readFileSync(filePath, "utf8");
  } catch (err) {
    throw new LLMCheckError(
      "VALIDATION_ERROR",
      `Failed to read config file "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const ext = extname(filePath).toLowerCase();
  let parsedObj: unknown;
  try {
    parsedObj = ext === ".json" ? JSON.parse(rawText) : parseYaml(rawText);
  } catch (err) {
    throw new LLMCheckError(
      "VALIDATION_ERROR",
      `Failed to parse config file "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const explicitKeys =
    parsedObj && typeof parsedObj === "object" && !Array.isArray(parsedObj)
      ? new Set(Object.keys(parsedObj as Record<string, unknown>))
      : new Set<string>();

  const res = RunPlanInputSchema.safeParse(parsedObj);
  if (!res.success) {
    throw new LLMCheckError(
      "VALIDATION_ERROR",
      `Invalid config schema in "${filePath}"`,
      {
        details: { issues: res.error.issues },
      },
    );
  }
  return { plan: res.data, explicitKeys };
}

export function loadRunPlanFromFile(filePath: string): RunPlanInput {
  return loadRunPlanWithMeta(filePath).plan;
}

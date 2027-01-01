import { readFileSync } from "node:fs";
import { extname } from "node:path";
import { parse as parseYaml } from "yaml";
import {
  LLMCheckError,
  RunRequestSchema,
  type RunRequest,
} from "@llmcheck/spec";

export function loadRunPlanFromFile(filePath: string): RunRequest {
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

  const res = RunRequestSchema.safeParse(parsedObj);
  if (!res.success) {
    throw new LLMCheckError(
      "VALIDATION_ERROR",
      `Invalid config schema in "${filePath}"`,
      {
        details: { issues: res.error.issues },
      },
    );
  }
  return res.data;
}

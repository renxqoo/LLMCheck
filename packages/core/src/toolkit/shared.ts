import type { RunEvent, RunSummary } from "@llmcheck/spec";

export interface CreateToolkitOptions {
  readonly onRunEvent?: (event: RunEvent) => void;
  readonly onRunComplete?: (summary: RunSummary) => void;
  readonly allowEnvRefs?: boolean;
  /** Enables local filesystem read/write flags (--file / --out) for CLI only; never enabled on HTTP MCP. */
  readonly allowLocalFiles?: boolean;
}

export function splitCsv<T extends string>(
  val: string | undefined,
): T[] | undefined {
  if (!val) return undefined;
  const items = val
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean) as T[];
  return items.length > 0 ? items : undefined;
}

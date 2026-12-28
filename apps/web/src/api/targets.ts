import type { TargetCreateInput, TargetSummary } from "@llmcheck/spec";
import { reqJson } from "./client.ts";

export const targetsApi = {
  listTargets: (signal?: AbortSignal) =>
    reqJson<{ targets: TargetSummary[] }>(
      "/api/targets",
      signal ? { signal } : undefined,
    ),

  addTarget: (input: TargetCreateInput, signal?: AbortSignal) =>
    reqJson<{ target: TargetSummary }>("/api/targets", {
      method: "POST",
      body: JSON.stringify(input),
      ...(signal ? { signal } : {}),
    }),

  deleteTarget: (id: string, signal?: AbortSignal) =>
    reqJson<{ removed: boolean }>(`/api/targets/${encodeURIComponent(id)}`, {
      method: "DELETE",
      ...(signal ? { signal } : {}),
    }),
};

import type {
  MetricCatalogEntry,
  TestSetCreateInput,
  TestSetImportInput,
  TestSetRecord,
  TestSetSummary,
  TestSetUpdateInput,
} from "@llmcheck/spec";
import { authHeaders, reqJson } from "./client.ts";

export interface TestSetValidationResponse {
  validation: {
    valid: boolean;
    issues: Array<{ path: string; message: string }>;
    warnings: string[];
    stats: {
      enabledProbes: number;
      caseCount: number;
      ruleCount: number;
      hasAiReview: boolean;
      hasSandboxCheck: boolean;
    };
  };
}

export const testSetsApi = {
  listTestSets: (
    opts?: { tag?: string; q?: string; includeTemplates?: boolean },
    signal?: AbortSignal,
  ) => {
    const params = new URLSearchParams();
    if (opts?.tag) params.set("tag", opts.tag);
    if (opts?.q) params.set("q", opts.q);
    if (opts?.includeTemplates === false) params.set("includeTemplates", "0");
    const qs = params.toString();
    return reqJson<{ testSets: TestSetSummary[] }>(
      `/api/test-sets${qs ? `?${qs}` : ""}`,
      signal ? { signal } : undefined,
    );
  },

  getTestSet: (idOrName: string, signal?: AbortSignal) =>
    reqJson<{ testSet: TestSetRecord }>(
      `/api/test-sets/${encodeURIComponent(idOrName)}`,
      signal ? { signal } : undefined,
    ),

  createTestSet: (input: TestSetCreateInput, signal?: AbortSignal) =>
    reqJson<{ testSet: TestSetRecord }>("/api/test-sets", {
      method: "POST",
      body: JSON.stringify(input),
      ...(signal ? { signal } : {}),
    }),

  updateTestSet: (
    idOrName: string,
    patch: TestSetUpdateInput,
    signal?: AbortSignal,
  ) =>
    reqJson<{ testSet: TestSetRecord }>(
      `/api/test-sets/${encodeURIComponent(idOrName)}`,
      {
        method: "PUT",
        body: JSON.stringify(patch),
        ...(signal ? { signal } : {}),
      },
    ),

  deleteTestSet: (idOrName: string, signal?: AbortSignal) =>
    reqJson<{ deleted: boolean }>(
      `/api/test-sets/${encodeURIComponent(idOrName)}`,
      {
        method: "DELETE",
        ...(signal ? { signal } : {}),
      },
    ),

  cloneTestSet: (
    idOrName: string,
    opts?: { name?: string; title?: string },
    signal?: AbortSignal,
  ) =>
    reqJson<{ testSet: TestSetRecord }>(
      `/api/test-sets/${encodeURIComponent(idOrName)}/clone`,
      {
        method: "POST",
        body: JSON.stringify(opts ?? {}),
        ...(signal ? { signal } : {}),
      },
    ),

  validateTestSet: (candidate: unknown, signal?: AbortSignal) =>
    reqJson<TestSetValidationResponse>("/api/test-sets/validate", {
      method: "POST",
      body: JSON.stringify(candidate),
      ...(signal ? { signal } : {}),
    }),

  importTestSet: (input: TestSetImportInput, signal?: AbortSignal) =>
    reqJson<{
      testSet: TestSetRecord;
      importedCasesCount: number;
      created: boolean;
    }>("/api/test-sets/import", {
      method: "POST",
      body: JSON.stringify(input),
      ...(signal ? { signal } : {}),
    }),

  exportTestSetText: async (
    idOrName: string,
    format: "yaml" | "json" = "yaml",
  ): Promise<string> => {
    const res = await fetch(
      `/api/test-sets/${encodeURIComponent(idOrName)}/export?format=${format}`,
      { headers: authHeaders() },
    );
    if (!res.ok) {
      throw new Error(`Export failed (HTTP ${res.status})`);
    }
    return res.text();
  },

  listMetricsCatalog: (signal?: AbortSignal) =>
    reqJson<{ metrics: MetricCatalogEntry[] }>(
      "/api/test-sets/metrics-catalog",
      signal ? { signal } : undefined,
    ),
};

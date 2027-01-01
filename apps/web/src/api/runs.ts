import type {
  BaselineCreateInput,
  BaselineRecord,
  CaseTrajectoryArtifact,
  PlannedRun,
  ReportExportFormat,
  RunDetail,
  RunDiffReport,
  RunEvent,
  RunRequest,
  RunStatus,
  RunSummary,
  WireExchange,
} from "@llmcheck/spec";
import { ApiError, authHeaders, reqJson } from "./client.ts";
import {
  parseDownloadFilename,
  triggerBlobDownload,
} from "../shared/utils/download.ts";

export const runsApi = {
  planRun: ({ apiKey: _key, ...input }: RunRequest, signal?: AbortSignal) =>
    reqJson<{ plan: PlannedRun }>("/api/runs/plan", {
      method: "POST",
      body: JSON.stringify(input),
      ...(signal ? { signal } : {}),
    }),

  startRun: (input: RunRequest, signal?: AbortSignal) =>
    reqJson<{ runId: string; status: RunStatus }>("/api/runs", {
      method: "POST",
      body: JSON.stringify(input),
      ...(signal ? { signal } : {}),
    }),

  rerun: (runId: string, failedOnly: boolean) =>
    reqJson<{ runId: string; status: RunStatus }>(
      `/api/runs/${encodeURIComponent(runId)}/rerun`,
      { method: "POST", body: JSON.stringify({ failedOnly }) },
    ),

  cancelRun: (runId: string, signal?: AbortSignal) =>
    reqJson<{ run: RunSummary }>(
      `/api/runs/${encodeURIComponent(runId)}/cancel`,
      {
        method: "POST",
        ...(signal ? { signal } : {}),
      },
    ),

  listRuns: (limit = 50, signal?: AbortSignal) =>
    reqJson<{ runs: RunSummary[] }>(
      `/api/runs?limit=${encodeURIComponent(String(limit))}`,
      signal ? { signal } : undefined,
    ),

  getRun: (runId: string, signal?: AbortSignal) =>
    reqJson<{ run: RunDetail }>(
      `/api/runs/${encodeURIComponent(runId)}`,
      signal ? { signal } : undefined,
    ),

  getWires: (runId: string, caseId?: string, signal?: AbortSignal) =>
    reqJson<{ wires: WireExchange[] }>(
      `/api/runs/${encodeURIComponent(runId)}/wires${caseId ? `?caseId=${encodeURIComponent(caseId)}` : ""}`,
      signal ? { signal } : undefined,
    ),

  getTimeline: (runId: string, signal?: AbortSignal) =>
    reqJson<{ events: RunEvent[] }>(
      `/api/runs/${encodeURIComponent(runId)}/timeline`,
      signal ? { signal } : undefined,
    ),

  listArtifacts: (runId: string, signal?: AbortSignal) =>
    reqJson<{ artifacts: CaseTrajectoryArtifact[] }>(
      `/api/runs/${encodeURIComponent(runId)}/artifacts`,
      signal ? { signal } : undefined,
    ),

  listBaselines: (signal?: AbortSignal) =>
    reqJson<{ baselines: BaselineRecord[] }>(
      "/api/baselines",
      signal ? { signal } : undefined,
    ),

  setBaseline: (input: BaselineCreateInput, signal?: AbortSignal) =>
    reqJson<{ baseline: BaselineRecord }>("/api/baselines", {
      method: "POST",
      body: JSON.stringify(input),
      ...(signal ? { signal } : {}),
    }),

  deleteBaseline: (name: string, signal?: AbortSignal) =>
    reqJson<{ removed: boolean }>(
      `/api/baselines/${encodeURIComponent(name)}`,
      {
        method: "DELETE",
        ...(signal ? { signal } : {}),
      },
    ),

  diffBaseline: (name: string, runId: string, signal?: AbortSignal) =>
    reqJson<{ diff: RunDiffReport }>(
      `/api/baselines/${encodeURIComponent(name)}/diff?runId=${encodeURIComponent(runId)}`,
      signal ? { signal } : undefined,
    ),

  diffRuns: (a: string, b: string, signal?: AbortSignal) =>
    reqJson<{ diff: RunDiffReport }>(
      `/api/diff?a=${encodeURIComponent(a)}&b=${encodeURIComponent(b)}`,
      signal ? { signal } : undefined,
    ),

  async downloadExport(
    runId: string,
    format: ReportExportFormat,
    locale?: "zh" | "en",
  ): Promise<{ filename: string; bytes: number }> {
    const localeParam = locale ? `&locale=${encodeURIComponent(locale)}` : "";
    const resp = await fetch(
      `/api/runs/${encodeURIComponent(runId)}/export?format=${encodeURIComponent(format)}${localeParam}`,
      { headers: authHeaders() },
    );
    if (!resp.ok) {
      let message = `Export failed (${resp.status})`;
      try {
        const errBody = (await resp.json()) as {
          error?: { message?: string; code?: string };
        };
        if (errBody?.error?.message) {
          message = errBody.error.message;
        }
      } catch {
        // ignore non-json error body
      }
      throw new ApiError(message, resp.status);
    }
    const blob = await resp.blob();
    const fallbackName = `llmcheck-${runId}.${format === "junit" ? "xml" : format}`;
    const filename = parseDownloadFilename(
      resp.headers.get("content-disposition"),
      fallbackName,
    );
    triggerBlobDownload(blob, filename);
    return { filename, bytes: blob.size };
  },
};

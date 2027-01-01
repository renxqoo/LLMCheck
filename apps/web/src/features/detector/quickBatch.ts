import type { DetectorCheckRequest } from "@llmcheck/spec";
import { runDetectorBatch } from "../../api/detectorBatch.ts";
import { toErrorMessage } from "../../shared/utils/errors.ts";
import { isRunConflict } from "../../shared/utils/runConnection.ts";
import type { DetectorHistoryItem } from "./detectorHistory.ts";
import { verdictAlertVariant } from "./detectorHelpers.ts";

export interface QuickResult {
  model: string;
  status: "pending" | "running" | "completed" | "failed" | "cancelled";
  report?: Omit<DetectorHistoryItem, "id">;
  error?: string;
}

export function isPending(row: QuickResult) {
  return row.status === "pending" || row.status === "running";
}

export async function runQuickBatch(
  models: readonly string[],
  options: Omit<DetectorCheckRequest, "claimedModel">,
  concurrency: number,
  signal: AbortSignal,
  update: (row: QuickResult) => void,
) {
  const summary = { failed: 0, flagged: 0, conflict: false };
  await runDetectorBatch(
    {
      kind: "check",
      models: [...new Set(models)],
      settings: options,
      concurrency,
    },
    {
      signal,
      onStart: (model) => update({ model, status: "running" }),
      onResult: (model, result) => {
        if (result.status === "rejected") {
          summary.failed++;
          summary.conflict ||= isRunConflict(result.reason);
          update({
            model,
            status: "failed",
            error: toErrorMessage(result.reason),
          });
          return;
        }

        const { analysis } = result.value;
        // An HTTP success can still contain zero usable upstream replies.
        const noReply =
          analysis.decision === "unscorable" && analysis.usedOutputs === 0;
        if (noReply) summary.failed++;
        else if (verdictAlertVariant(analysis.verdict) !== "ok")
          summary.flagged++;
        update({
          model,
          status: noReply ? "failed" : "completed",
          error: noReply ? analysis.evidence[0] : undefined,
          report: {
            mode: "api",
            createdAt: new Date().toISOString(),
            endpointLabel: options.targetName ?? options.baseUrl ?? "",
            protocol: options.protocol,
            claimedModel: model,
            analysis,
          },
        });
      },
    },
  );
  return summary;
}

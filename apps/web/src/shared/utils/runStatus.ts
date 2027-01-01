import {
  classifyRunOutcome,
  hasReplayablePlan,
  isRunActive,
} from "@llmcheck/spec";
import type { RunDetail, RunSummary, TargetSummary } from "@llmcheck/spec";
import type { StatusTone } from "../ui/StatusPill.tsx";

export function runOutcomeTone(run: RunSummary): StatusTone {
  switch (classifyRunOutcome(run)) {
    case "active":
      return "warn";
    case "cancelled":
      return "neutral";
    case "issue":
      return run.status === "budget_exceeded" ? "warn" : "err";
    case "passed":
      if (run.evaluation)
        return run.evaluation.verdict === "pass" ? "ok" : "warn";
      return run.scorecard.grade === "A" || run.scorecard.grade === "B"
        ? "ok"
        : "warn";
  }
}

export function rerunScope(
  run: RunDetail,
  targets: readonly Pick<TargetSummary, "id" | "updatedAt">[],
): "failed" | "all" | null {
  if (
    !hasReplayablePlan(run) ||
    !targets.some(
      (target) =>
        target.id === run.targetId &&
        target.updatedAt === run.config.rerunTargetUpdatedAt,
    )
  )
    return null;
  return run.cases.some((c) => c.status === "failed" || c.status === "error")
    ? "failed"
    : "all";
}

// A fast run can finish between the history fetch and the first detail fetch,
// leaving no active stream to refresh the sidebar on completion.
type RunState = Pick<RunSummary, "id" | "status">;
export function staleRunSummaryId(
  detail: RunState | null,
  runs: readonly RunState[],
): string | null {
  return detail &&
    !isRunActive(detail.status) &&
    runs.some((run) => run.id === detail.id && isRunActive(run.status))
    ? detail.id
    : null;
}

import type { TargetSummary } from "@llmcheck/spec";
import type { Locale } from "../i18n/index.tsx";
import { ApiError } from "../../api/client.ts";
import { toErrorMessage } from "./errors.ts";

export type SelectedRunTarget = Pick<
  TargetSummary,
  "name" | "id" | "updatedAt"
>;

/** Never use direct credentials as a fallback for a stale saved selection. */
export function buildRunConnection(
  form: { targetName: string; baseUrl: string; apiKey: string },
  target: SelectedRunTarget | null,
) {
  if (form.targetName !== (target?.name ?? "")) {
    throw new Error("The selected channel is no longer available.");
  }
  if (target) {
    const { name, id, updatedAt } = target;
    return { targetName: name, expectedTarget: { id, updatedAt } };
  }
  return {
    baseUrl: form.baseUrl.trim() || undefined,
    apiKey: form.apiKey.trim() || undefined,
  };
}

export function isRunConflict(err: unknown): boolean {
  return err instanceof ApiError && err.code === "RUN_CONFLICT";
}

/** Launchers without an estimate refresh the available choices, never retry the run. */
export function handleRunLaunchError(
  err: unknown,
  locale: Locale,
  onRefreshTargets: () => void,
): string {
  if (!isRunConflict(err)) return toErrorMessage(err);
  onRefreshTargets();
  return locale === "zh"
    ? "渠道已变更，检测未启动。请核对渠道地址和模型后重新启动。"
    : "The channel changed. No run started. Check the channel address and model before trying again.";
}

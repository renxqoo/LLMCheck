import { ApiError } from "../../api/client.ts";

interface ValidationIssueLike {
  path?: readonly (string | number)[];
  message?: string;
}

function formatValidationIssues(
  details: Record<string, unknown> | undefined,
): string | null {
  const rawIssues = details?.issues;
  if (!Array.isArray(rawIssues) || rawIssues.length === 0) {
    return null;
  }
  const formatted = rawIssues
    .slice(0, 3)
    .map((item) => {
      const issue = item as ValidationIssueLike;
      const msg =
        typeof issue?.message === "string" ? issue.message.trim() : "";
      if (!msg) return null;
      const path =
        Array.isArray(issue.path) && issue.path.length > 0
          ? `${issue.path.join(".")}: `
          : "";
      return `${path}${msg}`;
    })
    .filter((v): v is string => Boolean(v));
  return formatted.length > 0 ? formatted.join("; ") : null;
}

export function toErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    const issueSummary = formatValidationIssues(err.details);
    if (issueSummary) {
      return `${err.message} (${issueSummary})`;
    }
    return err.message;
  }
  if (err instanceof Error) {
    return err.message;
  }
  if (typeof err === "string") {
    return err;
  }
  return String(err);
}

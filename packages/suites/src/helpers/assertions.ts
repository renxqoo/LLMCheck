import type {
  AssertionResult,
  ErrorDiagnostic,
  WireExchange,
} from "@llmcheck/spec";
import type { SuiteExecutionContext } from "../types.ts";

export type AssertionCheckInput = Omit<AssertionResult, "severity"> & {
  readonly severity?: AssertionResult["severity"];
};

/**
 * Concise typed builder for Suite `AssertionResult` entries (defaults `severity` to `"error"`).
 */
export function assertCheck(input: AssertionCheckInput): AssertionResult {
  return {
    severity: "error",
    ...input,
  };
}

/**
 * Waits up to `timeoutMs` for WireAuditProxy to finalize at least one new wire
 * exchange past index `before`, honoring `ctx.signal`, and returns the latest wire.
 */
export async function waitForWireWithTimeout(
  ctx: Pick<
    SuiteExecutionContext,
    "waitForWire" | "getWireExchanges" | "signal"
  >,
  before: number,
  timeoutMs = 1500,
): Promise<WireExchange | undefined> {
  if (ctx.getWireExchanges().length <= before && !ctx.signal.aborted) {
    const waitCtrl = new AbortController();
    const waitTimer = setTimeout(() => waitCtrl.abort(), timeoutMs);
    try {
      await ctx.waitForWire(
        before,
        AbortSignal.any([ctx.signal, waitCtrl.signal]),
      );
    } catch {
      // Timeout or cancellation evaluated via returned wire exchange
    } finally {
      clearTimeout(waitTimer);
    }
  }
  return ctx.getWireExchanges().slice(before).at(-1);
}

/**
 * Returns true when an HTTP status code or diagnostic category indicates
 * a gateway WAF or content-moderation block (HTTP 400 / 403 / 451).
 */
export function isWafBlockedStatus(
  statusCode: number,
  diagnosticCategory?: ErrorDiagnostic["category"],
): boolean {
  return (
    statusCode === 400 ||
    statusCode === 403 ||
    statusCode === 451 ||
    diagnosticCategory === "WAF_OR_CONTENT_FILTER"
  );
}

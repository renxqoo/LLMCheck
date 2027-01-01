import { isSuccessfulWire, type NormalizedResponse } from "@llmcheck/protocols";
import type {
  AssertionResult,
  ErrorDiagnostic,
  ProtocolId,
  WireExchange,
} from "@llmcheck/spec";
import { validateJsonSchemaSubset } from "../rules/rule-evaluator.ts";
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

export function describeRefusal(response: NormalizedResponse) {
  if (response.ok && response.finishReason === "content_filter")
    return response.refusal
      ? "Model refused the request"
      : "Model output was filtered";
}

/** Schema-constrained output must itself be JSON, including arrays or scalars. */
export function structuredOutputFailure(
  response: NormalizedResponse,
  schema: Record<string, unknown>,
): string | undefined {
  if (!response.ok) return `HTTP ${response.statusCode}`;
  const refusal = describeRefusal(response);
  if (refusal) return refusal;
  let value: unknown;
  try {
    value = JSON.parse(response.text);
  } catch {
    return "Structured output is not valid JSON";
  }
  const [issue] = validateJsonSchemaSubset(value, schema);
  if (issue) return `Structured output violates the requested schema: ${issue}`;
}

/** SDK iterators may omit framing details, including Chat's [DONE] sentinel. */
export function streamWireFailure(
  protocol: ProtocolId,
  wire: WireExchange | undefined,
): string | undefined {
  if (!wire?.sseStats?.isEventStream) return "Missing SSE wire capture";
  const sse = wire.sseStats;
  if (!isSuccessfulWire(wire)) return "Upstream SSE request failed";
  if (sse.invalidJsonFrames) return "Invalid JSON in SSE stream";
  if (sse.utf8ReplacementCount) return "Invalid UTF-8 in SSE stream";
  if (protocol === "openai-chat" && !sse.hasDoneSentinel)
    return "Invalid or incomplete SSE stream (missing [DONE])";
  // Chat SDK closes its reader at [DONE] even if upstream keeps HTTP open.
  // A transport error or an upstream abort still fails the stream.
  const closedAfterDone =
    protocol === "openai-chat" && sse.hasDoneSentinel && sse.abortedByClient;
  if (!closedAfterDone && (sse.abortedMidStream || sse.abortedByClient))
    return "Aborted SSE stream";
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

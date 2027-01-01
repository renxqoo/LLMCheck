import type { ProtocolId } from "@llmcheck/spec";
import {
  asRecord,
  buildAuthHeaders,
  createLinkedAbortController,
  getProtocolAdapter,
  type NormalizedRequest,
  type NormalizedResponse,
} from "@llmcheck/protocols";
import type { DriverExecutionContext } from "../types.ts";

// Both OpenAI and Anthropic can inject their own auth header from apiKey.
// Explicit nulls suppress those defaults when the relay uses another scheme.
export function sdkAuthOptions({ apiKey, authScheme }: DriverExecutionContext) {
  return {
    defaultHeaders: {
      authorization: null,
      "x-api-key": null,
      ...buildAuthHeaders(apiKey, authScheme),
    },
    defaultQuery: authScheme === "query-key" ? { key: apiKey } : undefined,
  };
}

/** One deadline covers the request, any history replay and the entire body. */
export async function withSdkRequest(
  ctx: DriverExecutionContext,
  req: NormalizedRequest,
  execute: (
    request: DriverExecutionContext,
    startedAt: number,
  ) => Promise<NormalizedResponse>,
): Promise<NormalizedResponse> {
  const startedAt = performance.now();
  const { signal, cleanup } = createLinkedAbortController(
    ctx.signal,
    req.timeoutMs,
  );
  let response: NormalizedResponse | undefined;
  try {
    signal.throwIfAborted();
    const authScheme =
      req.authScheme ??
      ctx.authScheme ??
      getProtocolAdapter(ctx.protocol).defaultAuthScheme;
    response = await execute({ ...ctx, authScheme, signal }, startedAt);
    // Some SDK iterators finish normally on cancellation. Keep any partial usage.
    signal.throwIfAborted();
    return response;
  } catch (error) {
    return sdkErrorResponse(
      ctx.protocol,
      signal.aborted ? signal.reason : error,
      performance.now() - startedAt,
      signal.aborted,
      response,
    );
  } finally {
    cleanup();
  }
}

export function sdkErrorResponse(
  protocol: ProtocolId,
  err: unknown,
  totalMs: number,
  aborted = false,
  partial?: NormalizedResponse,
): NormalizedResponse {
  const status = asRecord(err)?.status;
  const message = err instanceof Error ? err.message : String(err);
  return {
    ...(partial ?? {
      text: "",
      toolCalls: [],
      usage: {},
      rawBodyText: message,
      headers: {},
    }),
    protocol,
    statusCode: aborted ? 499 : typeof status === "number" ? status : 500,
    ok: false,
    errorBody: { message },
    totalMs,
    aborted,
  };
}

import { randomUUID } from "node:crypto";
import type { ProtocolId, TraceMode, WireExchange } from "@llmcheck/spec";
import {
  type RequestBodyRewriter,
  resolveRequestBodyRewriter,
} from "./body-rewriter.ts";
import {
  buildWireExchange,
  isTextualContentType,
  redactAndSlice,
  requestBodyPreview,
  responsePreview,
} from "./exchange-builder.ts";
import { buildForwardHeaders, buildForwardResponseHeaders } from "./headers.ts";
import { redactHeaders, redactSecretsInText, redactUrl } from "./redaction.ts";
import { SseStreamInspector } from "./sse-inspector.ts";

export const DEFAULT_MAX_RESPONSE_BYTES = 128 * 1024 * 1024;

export interface HttpForwardRoute {
  readonly runId: string;
  readonly caseId: string;
  readonly protocol?: ProtocolId;
  readonly traceMode?: TraceMode;
  readonly knownSecrets?: readonly string[];
  readonly extraHeaders?: Record<string, string>;
  readonly overrideHeaders?: Record<string, string>;
  readonly stripHeaders?: readonly string[];
  readonly maxOutputTokens?: number;
  readonly rewriteRequestBody?: RequestBodyRewriter;
  readonly maxResponseBytes?: number;
  readonly stallThresholdMs?: number;
  readonly signal?: AbortSignal;
  readonly lifetime: AbortController;
}

interface HttpExchangeBase {
  readonly id: string;
  readonly route: HttpForwardRoute;
  readonly traceMode: TraceMode;
  readonly method: string;
  readonly urlRedacted: string;
  readonly requestHeaders: Record<string, string>;
  readonly requestBodyPreview: string;
  readonly requestBodyTruncated: boolean;
  readonly requestByteLength: number;
}

class ResponseTooLargeError extends Error {
  readonly limitBytes: number;
  readonly receivedBytes: number;

  constructor(limitBytes: number, receivedBytes: number) {
    super(
      `Upstream response body exceeded maxResponseBytes limit (${receivedBytes} > ${limitBytes} bytes)`,
    );
    this.name = "ResponseTooLargeError";
    this.limitBytes = limitBytes;
    this.receivedBytes = receivedBytes;
  }
}

function resolveMaxResponseBytes(limit?: number): number {
  return limit !== undefined && Number.isFinite(limit) && limit > 0
    ? Math.floor(limit)
    : DEFAULT_MAX_RESPONSE_BYTES;
}

async function readBoundedResponseBody(
  upstreamResp: Response,
  method: string,
  maxResponseBytes: number,
): Promise<Uint8Array> {
  if (method === "HEAD" || !upstreamResp.body) {
    return new Uint8Array(0);
  }

  const contentLengthHeader = upstreamResp.headers.get("content-length");
  if (
    contentLengthHeader !== null &&
    !upstreamResp.headers.has("content-encoding") &&
    /^\d+$/.test(contentLengthHeader.trim())
  ) {
    const declared = Number(contentLengthHeader.trim());
    if (declared > maxResponseBytes) {
      await upstreamResp.body.cancel().catch(() => undefined);
      throw new ResponseTooLargeError(maxResponseBytes, declared);
    }
  }

  const reader = upstreamResp.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxResponseBytes) {
        await reader.cancel().catch(() => undefined);
        throw new ResponseTooLargeError(maxResponseBytes, totalBytes);
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore if already released
    }
  }

  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

export interface StreamSseResponseParams {
  readonly base: HttpExchangeBase;
  readonly reqSignal: AbortSignal;
  readonly upstreamResp: Response;
  readonly respHeaders: Headers;
  readonly redactedRespHeaders: Record<string, string>;
  readonly startedAtMs: number;
  readonly firstByteAtMs: number;
  readonly knownSecrets: readonly string[];
  readonly recordExchange: (exchange: WireExchange) => void;
}

export function streamSseResponse(params: StreamSseResponseParams): Response {
  const { base } = params;
  const inspector = new SseStreamInspector({
    startedAtMs: params.startedAtMs,
    knownSecrets: params.knownSecrets,
    uncapped: base.traceMode === "full",
    redact: true,
    ...(base.route.stallThresholdMs !== undefined
      ? { stallThresholdMs: base.route.stallThresholdMs }
      : {}),
  });

  const reader = params.upstreamResp.body!.getReader();
  let chunkCount = 0;
  let totalBytes = 0;
  let firstChunkMs: number | undefined;
  let finalized = false;
  let clientAborted = params.reqSignal.aborted;

  const finalize = (
    opts: {
      abortedByClient?: boolean;
      abortedMidStream?: boolean;
      error?: string;
    } = {},
  ) => {
    if (finalized) return;
    finalized = true;
    params.reqSignal.removeEventListener("abort", onClientAbort);
    const completedAtMs = performance.now();
    const wasClientAbort = Boolean(opts.abortedByClient || clientAborted);
    const wasMidStream = Boolean(opts.abortedMidStream || wasClientAbort);
    const inspected = inspector.finish({
      abortedByClient: wasClientAbort,
      abortedMidStream: wasMidStream,
    });
    const isOkStatus =
      params.upstreamResp.status >= 200 && params.upstreamResp.status < 300;
    const ttftRef = isOkStatus
      ? (firstChunkMs ?? params.firstByteAtMs)
      : undefined;
    const respSliced = redactAndSlice(
      inspected.assembledText,
      params.knownSecrets,
      base.traceMode,
    );
    params.recordExchange(
      buildWireExchange({
        ...base,
        statusCode: params.upstreamResp.status,
        responseHeaders: params.redactedRespHeaders,
        responseBodyPreview: respSliced.preview,
        responseBodyTruncated: respSliced.truncated,
        responseByteLength: totalBytes,
        timings: {
          startedAtMs: params.startedAtMs,
          firstByteAtMs: params.firstByteAtMs,
          firstTokenAtMs: ttftRef,
          completedAtMs,
          lastFrameAtMs: inspected.lastFrameAtMs,
          maxItlMs: inspected.maxItlMs,
          avgItlMs: inspected.avgItlMs,
          p50ItlMs: inspected.p50ItlMs,
          p95ItlMs: inspected.p95ItlMs,
          chunkCount,
        },
        sseStats: inspected.stats,
        sseFrames: inspected.frames,
        error:
          opts.error && !wasClientAbort
            ? redactSecretsInText(opts.error, params.knownSecrets)
            : undefined,
      }),
    );
  };

  const onClientAbort = () => {
    clientAborted = true;
    void reader.cancel().catch(() => undefined);
  };
  params.reqSignal.addEventListener("abort", onClientAbort, { once: true });

  const passthrough = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          finalize({
            abortedByClient: clientAborted,
            abortedMidStream: clientAborted,
          });
          controller.close();
          return;
        }
        const now = performance.now();
        if (firstChunkMs === undefined) firstChunkMs = now;
        chunkCount += 1;
        totalBytes += value.byteLength;
        inspector.pushChunk(value, now);
        controller.enqueue(value);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        finalize({
          abortedByClient: clientAborted,
          abortedMidStream: true,
          error: msg,
        });
        await reader.cancel().catch(() => undefined);
        controller.error(err);
      }
    },
    async cancel() {
      clientAborted = true;
      await reader.cancel().catch(() => undefined);
      finalize({ abortedByClient: true, abortedMidStream: true });
    },
  });

  return new Response(passthrough, {
    status: params.upstreamResp.status,
    statusText: params.upstreamResp.statusText,
    headers: params.respHeaders,
  });
}

export async function forwardHttpRequest(params: {
  readonly req: Request;
  readonly route: HttpForwardRoute;
  readonly targetUrl: string;
  readonly recordExchange: (exchange: WireExchange) => void;
}): Promise<Response> {
  const { req, route, targetUrl, recordExchange } = params;
  const startedAtMs = performance.now();
  const knownSecrets = route.knownSecrets ?? [];
  const traceMode: TraceMode = route.traceMode ?? "compact";

  let reqBytes =
    req.method === "GET" || req.method === "HEAD"
      ? new Uint8Array(0)
      : new Uint8Array(await req.arrayBuffer());

  const resolvedRewriter = resolveRequestBodyRewriter(route);
  if (resolvedRewriter && !req.headers.has("content-encoding")) {
    const shouldRewrite = resolvedRewriter.jsonPostOnly
      ? req.method === "POST" &&
        Boolean(req.headers.get("content-type")?.includes("application/json"))
      : req.method !== "GET" && req.method !== "HEAD";
    if (shouldRewrite) {
      const rewritten = resolvedRewriter.rewriter(reqBytes, targetUrl);
      if (rewritten instanceof Response) return rewritten;
      reqBytes = rewritten;
    }
  }

  const { headers: forwardHeaders, redacted: redactedReqHeaders } =
    buildForwardHeaders(req.headers, route);
  const reqSliced = requestBodyPreview(
    reqBytes,
    req.headers.get("content-type") ?? "",
    knownSecrets,
    traceMode,
  );
  const base: HttpExchangeBase = {
    id: `wire_${randomUUID().slice(0, 12)}`,
    route,
    traceMode,
    method: req.method,
    urlRedacted: redactUrl(targetUrl, knownSecrets),
    requestHeaders: redactedReqHeaders,
    requestBodyPreview: reqSliced.preview,
    requestBodyTruncated: reqSliced.truncated,
    requestByteLength: reqBytes.byteLength,
  };

  // A subprocess may retain its socket after the case or budget ends.
  const signal = AbortSignal.any([
    req.signal,
    route.lifetime.signal,
    ...(route.signal ? [route.signal] : []),
  ]);

  let upstreamResp: Response;
  try {
    // Never auto-follow redirects: prevents SSRF redirect bypasses & cross-origin credential leaks
    upstreamResp = await fetch(targetUrl, {
      method: req.method,
      headers: forwardHeaders,
      body: reqBytes.byteLength > 0 ? reqBytes : undefined,
      signal,
      redirect: "manual",
    });
  } catch (err) {
    const completedAtMs = performance.now();
    const safeMsg = redactSecretsInText(
      err instanceof Error ? err.message : String(err),
      knownSecrets,
    );
    recordExchange(
      buildWireExchange({
        ...base,
        statusCode: signal.aborted ? 499 : undefined,
        timings: { startedAtMs, completedAtMs, chunkCount: 0 },
        error: safeMsg,
      }),
    );
    return Response.json(
      {
        error: {
          message: `Upstream fetch failed: ${safeMsg}`,
          type: "proxy_error",
        },
      },
      { status: signal.aborted ? 499 : 502 },
    );
  }

  const firstByteAtMs = performance.now();
  const redactedRespHeaders = redactHeaders(upstreamResp.headers, knownSecrets);
  if (redactedRespHeaders.location) {
    redactedRespHeaders.location = redactUrl(
      redactedRespHeaders.location,
      knownSecrets,
    );
  }

  // Intercept upstream 3xx redirects rather than passing Location back to callers/SDKs
  // (prevents downstream fetch/SDK auto-follow from bypassing SSRF or leaking x-api-key).
  if (upstreamResp.status >= 300 && upstreamResp.status < 400) {
    await upstreamResp.body?.cancel().catch(() => undefined);
    const completedAtMs = performance.now();
    const locRedacted = redactedRespHeaders.location ?? "(missing)";
    const errMsg = `Upstream HTTP ${upstreamResp.status} redirect to ${locRedacted} blocked by WireAuditProxy`;
    recordExchange(
      buildWireExchange({
        ...base,
        statusCode: upstreamResp.status,
        responseHeaders: redactedRespHeaders,
        timings: { startedAtMs, firstByteAtMs, completedAtMs, chunkCount: 0 },
        error: errMsg,
      }),
    );
    return Response.json(
      {
        error: {
          code: "UPSTREAM_REDIRECT_BLOCKED",
          message: errMsg,
          type: "proxy_error",
        },
      },
      { status: 502 },
    );
  }

  const respHeaders = buildForwardResponseHeaders(upstreamResp.headers);
  const respContentType = upstreamResp.headers.get("content-type") ?? "";
  if (
    respContentType.toLowerCase().includes("text/event-stream") &&
    upstreamResp.body
  ) {
    return streamSseResponse({
      base,
      reqSignal: signal,
      upstreamResp,
      respHeaders,
      redactedRespHeaders,
      startedAtMs,
      firstByteAtMs,
      knownSecrets,
      recordExchange,
    });
  }

  let respBytes: Uint8Array;
  try {
    respBytes = await readBoundedResponseBody(
      upstreamResp,
      req.method,
      resolveMaxResponseBytes(route.maxResponseBytes),
    );
  } catch (err) {
    const completedAtMs = performance.now();
    if (err instanceof ResponseTooLargeError) {
      recordExchange(
        buildWireExchange({
          ...base,
          statusCode: upstreamResp.status,
          responseHeaders: redactedRespHeaders,
          responseByteLength: err.receivedBytes,
          timings: {
            startedAtMs,
            firstByteAtMs,
            completedAtMs,
            chunkCount: 0,
          },
          error: err.message,
        }),
      );
      return Response.json(
        {
          error: {
            code: "UPSTREAM_RESPONSE_TOO_LARGE",
            message: err.message,
            type: "proxy_error",
            limitBytes: err.limitBytes,
            receivedBytes: err.receivedBytes,
          },
        },
        { status: 502 },
      );
    }

    const safeMsg = redactSecretsInText(
      err instanceof Error ? err.message : String(err),
      knownSecrets,
    );
    recordExchange(
      buildWireExchange({
        ...base,
        statusCode: signal.aborted ? 499 : upstreamResp.status,
        responseHeaders: redactedRespHeaders,
        timings: {
          startedAtMs,
          firstByteAtMs,
          completedAtMs,
          chunkCount: 0,
        },
        error: `Upstream body read failed: ${safeMsg}`,
      }),
    );
    return Response.json(
      {
        error: {
          message: `Upstream body read failed: ${safeMsg}`,
          type: "proxy_error",
        },
      },
      { status: signal.aborted ? 499 : 502 },
    );
  }

  const completedAtMs = performance.now();
  const respSliced = isTextualContentType(respContentType)
    ? responsePreview(respBytes, knownSecrets, traceMode)
    : {
        preview: `[binary ${respContentType || "application/octet-stream"} ${respBytes.byteLength} bytes]`,
        truncated: false,
      };

  recordExchange(
    buildWireExchange({
      ...base,
      statusCode: upstreamResp.status,
      responseHeaders: redactedRespHeaders,
      responseBodyPreview: respSliced.preview,
      responseBodyTruncated: respSliced.truncated,
      responseByteLength: respBytes.byteLength,
      timings: {
        startedAtMs,
        firstByteAtMs,
        completedAtMs,
        chunkCount: 1,
      },
    }),
  );

  const nullBodyStatus =
    req.method === "HEAD" ||
    upstreamResp.status === 204 ||
    upstreamResp.status === 205 ||
    upstreamResp.status === 304;
  return new Response(nullBodyStatus ? null : Buffer.from(respBytes), {
    status: upstreamResp.status,
    statusText: upstreamResp.statusText,
    headers: respHeaders,
  });
}

import { randomUUID } from "node:crypto";
import type { ProtocolId, TraceMode, WireExchange } from "@llmcheck/spec";
import { buildWireExchange } from "./exchange-builder.ts";
import { buildForwardHeaders } from "./headers.ts";
import { redactSecretsInText, redactUrl } from "./redaction.ts";

const MAX_WS_BUFFER_ITEMS = 256;

export interface WsBridgeRoute {
  readonly runId: string;
  readonly caseId: string;
  readonly protocol?: ProtocolId;
  readonly traceMode?: TraceMode;
  readonly knownSecrets?: readonly string[];
  readonly extraHeaders?: Record<string, string>;
  readonly overrideHeaders?: Record<string, string>;
  readonly stripHeaders?: readonly string[];
  readonly signal?: AbortSignal;
  readonly lifetime: AbortController;
}

export interface WsBridgeData {
  readonly route: WsBridgeRoute;
  readonly targetWsUrl: string;
  readonly forwardHeaders: Record<string, string>;
  readonly exchangeId: string;
  readonly startedAtMs: number;
  readonly requestHeaders: Record<string, string>;
  readonly recordExchange: (exchange: WireExchange) => void;
  upstream?: WebSocket;
  outboundBuffer: (string | Uint8Array)[];
  messageCount: number;
  byteLength: number;
  closed: boolean;
  cleanupAbortListeners?: () => void;
}

function safeWsCloseCode(code?: number): number {
  if (
    typeof code === "number" &&
    Number.isInteger(code) &&
    (code === 1000 || (code >= 3000 && code <= 4999))
  ) {
    return code;
  }
  return 1000;
}

function closeUpstreamSafely(
  upstream: WebSocket | undefined,
  code: number,
  reason: string,
): void {
  if (
    upstream &&
    (upstream.readyState === WebSocket.OPEN ||
      upstream.readyState === WebSocket.CONNECTING)
  ) {
    try {
      upstream.close(safeWsCloseCode(code), reason);
    } catch {
      // ignore close errors
    }
  }
}

function closeClientSafely(
  ws: Bun.ServerWebSocket<WsBridgeData>,
  code: number,
  reason: string,
): void {
  try {
    ws.close(code, reason);
  } catch {
    // ignore close errors
  }
}

export function upgradeWsRequest(params: {
  readonly req: Request;
  readonly server: Bun.Server<WsBridgeData>;
  readonly route: WsBridgeRoute;
  readonly targetUrl: string;
  readonly recordExchange: (exchange: WireExchange) => void;
}): Response | undefined {
  const { req, server, route, targetUrl, recordExchange } = params;
  if (route.lifetime.signal.aborted || route.signal?.aborted) {
    return Response.json(
      {
        error: {
          message: "Wire proxy route cancelled",
          type: "proxy_error",
        },
      },
      { status: 499 },
    );
  }

  const wsUrl = targetUrl.replace(/^http:/i, "ws:").replace(/^https:/i, "wss:");
  const { record: forwardHeaders, redacted: requestHeaders } =
    buildForwardHeaders(req.headers, route);

  const upgraded = server.upgrade(req, {
    data: {
      route,
      targetWsUrl: wsUrl,
      forwardHeaders,
      exchangeId: `wire_${randomUUID().slice(0, 12)}`,
      startedAtMs: performance.now(),
      requestHeaders,
      recordExchange,
      outboundBuffer: [],
      messageCount: 0,
      byteLength: 0,
      closed: false,
    },
  });
  if (upgraded) return undefined;
  return new Response("WebSocket upgrade failed", { status: 500 });
}

export function handleWsOpen(ws: Bun.ServerWebSocket<WsBridgeData>): void {
  const data = ws.data;
  const { lifetime, signal } = data.route;

  if (lifetime.signal.aborted || signal?.aborted) {
    const abortedBySignal = Boolean(signal?.aborted);
    finalizeWs(data, {
      statusCode: 101,
      error: abortedBySignal ? "WebSocket route aborted" : undefined,
    });
    closeClientSafely(ws, 1000, "Route cancelled");
    return;
  }

  const onRouteAbort = () => {
    const abortedBySignal = Boolean(signal?.aborted);
    const upstream = data.upstream;
    finalizeWs(data, {
      statusCode: 101,
      error: abortedBySignal ? "WebSocket route aborted" : undefined,
    });
    closeUpstreamSafely(upstream, 1000, "Route cancelled");
    closeClientSafely(ws, 1000, "Route cancelled");
  };

  lifetime.signal.addEventListener("abort", onRouteAbort, { once: true });
  signal?.addEventListener("abort", onRouteAbort, { once: true });
  data.cleanupAbortListeners = () => {
    lifetime.signal.removeEventListener("abort", onRouteAbort);
    signal?.removeEventListener("abort", onRouteAbort);
  };

  const WsCtor = WebSocket as unknown as new (
    url: string,
    opts?: { headers?: Record<string, string> },
  ) => WebSocket;
  let upstream: WebSocket;
  try {
    upstream = new WsCtor(data.targetWsUrl, {
      headers: data.forwardHeaders,
    });
  } catch (err) {
    const msg = redactSecretsInText(
      err instanceof Error ? err.message : String(err),
      data.route.knownSecrets ?? [],
    );
    finalizeWs(data, {
      statusCode: 502,
      error: `Upstream WebSocket init failed: ${msg}`,
    });
    closeClientSafely(ws, 1011, "Upstream init failed");
    return;
  }
  data.upstream = upstream;

  upstream.addEventListener("open", () => {
    if (data.closed) {
      closeUpstreamSafely(upstream, 1000, "client already closed");
      return;
    }
    for (const pending of data.outboundBuffer) {
      upstream.send(
        typeof pending === "string" ? pending : Buffer.from(pending),
      );
    }
    data.outboundBuffer = [];
  });

  upstream.addEventListener("message", async (event) => {
    if (data.closed) return;
    data.messageCount += 1;
    const payload = event.data;
    try {
      if (typeof payload === "string") {
        data.byteLength += Buffer.byteLength(payload, "utf8");
        ws.send(payload);
      } else if (payload instanceof ArrayBuffer) {
        data.byteLength += payload.byteLength;
        ws.send(new Uint8Array(payload));
      } else if (payload instanceof Blob) {
        const ab = await payload.arrayBuffer();
        if (data.closed) return;
        data.byteLength += ab.byteLength;
        ws.send(new Uint8Array(ab));
      }
    } catch {
      // client socket closed mid-send
    }
  });

  upstream.addEventListener("close", (event) => {
    if (data.closed) return;
    finalizeWs(data);
    closeClientSafely(ws, safeWsCloseCode(event.code), event.reason);
  });

  upstream.addEventListener("error", () => {
    if (data.closed) return;
    finalizeWs(data, { statusCode: 502, error: "Upstream WebSocket error" });
    closeClientSafely(ws, 1011, "Upstream error");
  });
}

export function handleWsMessage(
  ws: Bun.ServerWebSocket<WsBridgeData>,
  msg: string | Buffer,
): void {
  const data = ws.data;
  if (data.closed) return;
  const payload = typeof msg === "string" ? msg : new Uint8Array(msg);
  if (data.upstream && data.upstream.readyState === WebSocket.OPEN) {
    data.upstream.send(
      typeof payload === "string" ? payload : Buffer.from(payload),
    );
  } else if (data.outboundBuffer.length < MAX_WS_BUFFER_ITEMS) {
    data.outboundBuffer.push(payload);
  }
}

export function handleWsClose(
  ws: Bun.ServerWebSocket<WsBridgeData>,
  code: number,
  reason: string,
): void {
  const data = ws.data;
  const upstream = data.upstream;
  finalizeWs(data);
  closeUpstreamSafely(upstream, code, reason);
}

export function finalizeWs(
  data: WsBridgeData,
  options: { readonly error?: string; readonly statusCode?: number } = {},
): void {
  if (data.closed) return;
  data.closed = true;
  data.cleanupAbortListeners?.();
  data.cleanupAbortListeners = undefined;
  data.upstream = undefined;
  data.outboundBuffer = [];
  const completedAtMs = performance.now();
  const statusCode = options.statusCode ?? (options.error ? 502 : 101);

  data.recordExchange(
    buildWireExchange({
      id: data.exchangeId,
      route: data.route,
      method: "WS",
      urlRedacted: redactUrl(data.targetWsUrl, data.route.knownSecrets ?? []),
      requestHeaders: data.requestHeaders,
      requestBodyPreview: "[websocket session]",
      requestByteLength: 0,
      statusCode,
      responseBodyPreview: `[websocket ${data.messageCount} messages, ${data.byteLength} bytes]`,
      responseByteLength: data.byteLength,
      timings: {
        startedAtMs: data.startedAtMs,
        completedAtMs,
        chunkCount: data.messageCount,
      },
      error: options.error,
    }),
  );
}

import { redactHeaders } from "./redaction.ts";

export const HOP_BY_HOP_HEADERS: ReadonlySet<string> = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "upgrade",
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-extensions",
]);

const STRIPPED_RESPONSE_HEADERS: ReadonlySet<string> = new Set([
  "content-encoding",
  "content-length",
  "transfer-encoding",
]);

export interface ForwardHeadersRoute {
  readonly knownSecrets?: readonly string[];
  readonly extraHeaders?: Record<string, string>;
  readonly overrideHeaders?: Record<string, string>;
  readonly stripHeaders?: readonly string[];
}

export interface ForwardHeadersResult {
  readonly headers: Headers;
  readonly record: Record<string, string>;
  readonly redacted: Record<string, string>;
}

/**
 * Builds outbound request headers for both HTTP (`fetch`) and WebSocket forwarding
 * along with a redacted header snapshot for captured WireExchange records.
 */
export function buildForwardHeaders(
  reqHeaders: Headers,
  route: ForwardHeadersRoute,
): ForwardHeadersResult {
  const stripSet = new Set(
    (route.stripHeaders ?? []).map((h) => h.toLowerCase()),
  );
  const record: Record<string, string> = {};

  reqHeaders.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (!HOP_BY_HOP_HEADERS.has(lower) && !stripSet.has(lower)) {
      record[lower] = value;
    }
  });

  if (route.extraHeaders) {
    for (const [key, value] of Object.entries(route.extraHeaders)) {
      const lower = key.toLowerCase();
      if (
        !HOP_BY_HOP_HEADERS.has(lower) &&
        !stripSet.has(lower) &&
        !(lower in record)
      ) {
        record[lower] = value;
      }
    }
  }

  if (route.overrideHeaders) {
    for (const [key, value] of Object.entries(route.overrideHeaders)) {
      const lower = key.toLowerCase();
      if (!HOP_BY_HOP_HEADERS.has(lower)) {
        record[lower] = value;
      }
    }
  }

  const headers = new Headers();
  for (const [key, value] of Object.entries(record)) {
    headers.set(key, value);
  }

  const redacted = redactHeaders(record, route.knownSecrets ?? []);
  return { headers, record, redacted };
}

/**
 * Copies upstream response headers while stripping transport framing headers
 * that Bun/fetch transparently decodes or re-frames.
 */
export function buildForwardResponseHeaders(upstreamHeaders: Headers): Headers {
  const respHeaders = new Headers();
  upstreamHeaders.forEach((value, key) => {
    if (STRIPPED_RESPONSE_HEADERS.has(key.toLowerCase())) {
      return;
    }
    respHeaders.set(key, value);
  });
  return respHeaders;
}

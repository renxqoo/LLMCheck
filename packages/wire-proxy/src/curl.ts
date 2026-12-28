import type { WireExchange } from "@llmcheck/spec";

function shellSingleQuote(str: string): string {
  return `'${str.replace(/'/g, "'\\''")}'`;
}

const SKIP_CURL_HEADERS = new Set([
  "host",
  "content-length",
  "accept-encoding",
  "connection",
  "user-agent",
]);

const SENSITIVE_PLACEHOLDER_HEADERS: Record<string, string> = {
  authorization: "Authorization: Bearer $API_KEY",
  "proxy-authorization": "Proxy-Authorization: Bearer $API_KEY",
  "x-api-key": "x-api-key: $API_KEY",
  "x-goog-api-key": "x-goog-api-key: $API_KEY",
  "api-key": "api-key: $API_KEY",
  "x-auth-token": "x-auth-token: $API_KEY",
  "x-llmcheck-secret": "x-llmcheck-secret: $SECRET",
  cookie: "Cookie: $COOKIE",
};

/**
 * Generates a copy-pasteable, secret-redacted minimal `curl` command from any WireExchange
 * so users can reproduce failures directly or send evidence to relay vendors / gateway engineers.
 */
export function buildRedactedCurl(
  exchange: Pick<
    WireExchange,
    "method" | "urlRedacted" | "requestHeaders" | "requestBodyPreview"
  >,
): string {
  if (exchange.method === "WS") {
    return `# WebSocket endpoint (redacted)\n# wscat -c ${shellSingleQuote(exchange.urlRedacted)} -H 'Authorization: Bearer $API_KEY'`;
  }

  const safeMethod = /^[A-Z]+$/.test(exchange.method)
    ? exchange.method
    : shellSingleQuote(exchange.method);
  const parts: string[] = [`curl -i -sS -X ${safeMethod}`];
  parts.push(shellSingleQuote(exchange.urlRedacted));

  for (const [key, val] of Object.entries(exchange.requestHeaders)) {
    const lower = key.toLowerCase();
    if (SKIP_CURL_HEADERS.has(lower)) continue;
    const placeholder = SENSITIVE_PLACEHOLDER_HEADERS[lower];
    if (placeholder) {
      parts.push(`-H ${shellSingleQuote(placeholder)}`);
    } else {
      parts.push(`-H ${shellSingleQuote(`${key}: ${val}`)}`);
    }
  }

  const body = exchange.requestBodyPreview;
  if (body && !body.startsWith("[binary ") && !body.startsWith("[websocket")) {
    const cleanBody = body.replace(/…\[truncated\]$/, "");
    parts.push(`--data-raw ${shellSingleQuote(cleanBody)}`);
  }

  return parts.join(" \\\n  ");
}

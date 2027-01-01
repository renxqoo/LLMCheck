import type {
  ErrorDiagnostic,
  ProtocolId,
  RateLimitHeaders,
  WireExchange,
} from "@llmcheck/spec";
import type { NormalizedResponse } from "./types.ts";
import { extractStreamStageTimestamps } from "./waterfall.ts";

export interface DiagnosticContext {
  readonly protocol: ProtocolId;
  readonly headers: Record<string, string>;
  readonly rateLimit?: RateLimitHeaders;
  readonly vendorHint?: string;
  readonly linkedWireId?: string;
  readonly reproCurl?: string;
}

function parseNonNegHeaderNum(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  const num = Number(trimmed);
  return Number.isFinite(num) ? Math.max(0, num) : undefined;
}

function parseRetryAfterSeconds(raw: string | undefined): number | undefined {
  const numeric = parseNonNegHeaderNum(raw);
  if (numeric !== undefined) return numeric;
  if (!raw || raw.trim() === "") return undefined;
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, Math.ceil((dateMs - Date.now()) / 1000));
  }
  return undefined;
}

export function parseRateLimitHeaders(
  headers: Record<string, string>,
): RateLimitHeaders | undefined {
  const retryRaw = headers["retry-after"];
  const remReqRaw =
    headers["x-ratelimit-remaining-requests"] ??
    headers["anthropic-ratelimit-requests-remaining"];
  const remTokRaw =
    headers["x-ratelimit-remaining-tokens"] ??
    headers["anthropic-ratelimit-tokens-remaining"];
  const resetAt =
    headers["x-ratelimit-reset-requests"] ??
    headers["anthropic-ratelimit-requests-reset"];

  const retryAfterSec = parseRetryAfterSeconds(retryRaw);
  const remReqNum = parseNonNegHeaderNum(remReqRaw);
  const remainingRequests =
    remReqNum !== undefined ? Math.floor(remReqNum) : undefined;
  const remTokNum = parseNonNegHeaderNum(remTokRaw);
  const remainingTokens =
    remTokNum !== undefined ? Math.floor(remTokNum) : undefined;

  if (
    retryAfterSec === undefined &&
    remainingRequests === undefined &&
    remainingTokens === undefined &&
    !resetAt
  ) {
    return undefined;
  }
  return { retryAfterSec, remainingRequests, remainingTokens, resetAt };
}

function detectGatewayVendorHint(
  headers: Record<string, string>,
): string | undefined {
  if (
    headers["cf-ray"] ||
    headers.server?.toLowerCase().includes("cloudflare")
  ) {
    return "Cloudflare proxy/WAF";
  }
  if (headers["x-oneapi-request-id"] || headers["x-newapi-request-id"]) {
    return "One-API / New-API relay gateway";
  }
  if (headers.server?.toLowerCase().includes("nginx")) {
    return "Nginx reverse proxy";
  }
  if (headers["x-litellm-version"]) {
    return "LiteLLM proxy";
  }
  return undefined;
}

export function diagnoseNetworkError(
  networkError: string,
  ctx: DiagnosticContext,
  wire?: WireExchange,
): ErrorDiagnostic {
  const lower = networkError.toLowerCase();
  const isDns =
    lower.includes("enotfound") ||
    lower.includes("dns") ||
    lower.includes("getaddrinfo");
  const isTls =
    lower.includes("cert") || lower.includes("tls") || lower.includes("ssl");
  const isTimeout = lower.includes("timeout") || lower.includes("timed out");

  if (
    isTimeout &&
    wire &&
    wire.statusCode !== undefined &&
    wire.statusCode >= 200 &&
    wire.statusCode < 300
  ) {
    const totalMs = wire.timings.totalMs;
    const ttfbMs = wire.timings.ttfbMs;
    const frames = wire.sseFrames ?? [];
    const frameCount = wire.sseStats?.frameCount ?? frames.length;
    const isEventStream = Boolean(
      wire.sseStats?.isEventStream || frames.length > 0,
    );

    if (isEventStream && frameCount > 0) {
      const framesComplete = frames.length >= frameCount;
      let lastFrameAtMs: number | undefined = wire.timings.lastFrameAtMs;
      if (lastFrameAtMs === undefined && framesComplete) {
        for (let i = frames.length - 1; i >= 0; i--) {
          const fr = frames[i];
          if (fr && !fr.isComment) {
            lastFrameAtMs = fr.receivedAtMs;
            break;
          }
        }
        if (lastFrameAtMs === undefined && frames.length > 0) {
          lastFrameAtMs = frames[frames.length - 1]!.receivedAtMs;
        }
      }
      const tailSilenceMs =
        lastFrameAtMs !== undefined
          ? Math.max(0, totalMs - lastFrameAtMs)
          : undefined;
      const stageInfo =
        framesComplete && frames.length > 0
          ? extractStreamStageTimestamps(ctx.protocol, frames)
          : undefined;
      const reasoningOnly = Boolean(
        stageInfo &&
        stageInfo.visibleFrames === 0 &&
        stageInfo.ttfrMs !== undefined,
      );

      if (
        wire.sseStats?.abortedByClient &&
        ((tailSilenceMs !== undefined && tailSilenceMs < 15_000) ||
          (tailSilenceMs === undefined && !framesComplete))
      ) {
        return {
          stage: "stream_mid_body",
          category: "CLIENT_BUDGET_OR_ABORT",
          owner: "client_config",
          statusCode: wire.statusCode,
          why: `Client request timeout (${Math.round(totalMs)}ms) aborted an active HTTP ${wire.statusCode} SSE stream after ${frameCount} frame(s)${reasoningOnly ? " while still in reasoning phase with zero visible output" : ""}${tailSilenceMs !== undefined ? `; last frame arrived ${Math.round(tailSilenceMs)}ms before abort.` : "."}`,
          remediation:
            "Increase caseTimeoutMs for slow or extended-thinking models, lower reasoning_effort, or verify upstream generation speed (this was a client total-request timeout, not a gateway header/idle timeout).",
          evidence: {
            networkError,
            statusCode: wire.statusCode,
            totalMs: Math.round(totalMs),
            frameCount,
            lastFrameAtMs,
            tailSilenceMs:
              tailSilenceMs !== undefined
                ? Math.round(tailSilenceMs)
                : undefined,
            reasoningOnly,
            abortedByClient: true,
          },
          linkedWireId: ctx.linkedWireId,
          reproCurl: ctx.reproCurl,
        };
      }

      return {
        stage: "stream_mid_body",
        category: "GATEWAY_IDLE_TIMEOUT",
        owner: "relay_gateway",
        statusCode: wire.statusCode,
        why: `HTTP ${wire.statusCode} SSE stream stalled mid-body after ${frameCount} frame(s)${tailSilenceMs !== undefined ? ` (silent for ${Math.round(tailSilenceMs)}ms before timeout at ${Math.round(totalMs)}ms)` : ` (timeout at ${Math.round(totalMs)}ms)`}.`,
        remediation:
          "Check upstream mid-stream stalls or reverse-proxy read timeouts, and emit periodic SSE keepalive comments (: ping) during extended reasoning pauses.",
        evidence: {
          networkError,
          statusCode: wire.statusCode,
          totalMs: Math.round(totalMs),
          frameCount,
          lastFrameAtMs,
          tailSilenceMs:
            tailSilenceMs !== undefined ? Math.round(tailSilenceMs) : undefined,
          reasoningOnly,
        },
        linkedWireId: ctx.linkedWireId,
        reproCurl: ctx.reproCurl,
      };
    }

    return {
      stage: "stream_first_token",
      category: "GATEWAY_IDLE_TIMEOUT",
      owner: "relay_gateway",
      statusCode: wire.statusCode,
      why: `HTTP ${wire.statusCode} headers received${ttfbMs !== undefined ? ` in ${Math.round(ttfbMs)}ms` : ""}, but timed out after ${Math.round(totalMs)}ms waiting for the first token.`,
      remediation:
        "Check upstream prefill/queue latency or increase caseTimeoutMs and reverse-proxy read timeouts.",
      evidence: {
        networkError,
        statusCode: wire.statusCode,
        ttfbMs: ttfbMs !== undefined ? Math.round(ttfbMs) : undefined,
        totalMs: Math.round(totalMs),
      },
      linkedWireId: ctx.linkedWireId,
      reproCurl: ctx.reproCurl,
    };
  }

  return {
    stage: isDns
      ? "dns_resolve"
      : isTls
        ? "tls_handshake"
        : isTimeout
          ? "http_headers"
          : "tcp_connect",
    category: isTimeout ? "GATEWAY_IDLE_TIMEOUT" : "NETWORK_OR_TLS_ERROR",
    owner: isTimeout ? "relay_gateway" : "network",
    why: isDns
      ? `DNS lookup failed for relay hostname (${networkError})`
      : isTls
        ? `TLS handshake failed (${networkError})`
        : isTimeout
          ? `Request timed out waiting for response (${networkError})`
          : `Network connection failed (${networkError})`,
    remediation: isTls
      ? "Verify the relay's TLS certificate chain and system clock."
      : isTimeout
        ? "Check upstream queue congestion or increase reverse-proxy read timeouts (Nginx proxy_read_timeout / Cloudflare 100s cap)."
        : "Verify base URL reachability, firewall rules, and DNS resolution.",
    evidence: { networkError },
    linkedWireId: ctx.linkedWireId,
    reproCurl: ctx.reproCurl,
  };
}

export function diagnoseHttpError(params: {
  readonly status: number;
  readonly rawBodyText: string;
  readonly hasErrorBody: boolean;
  readonly totalMs?: number;
  readonly ctx: DiagnosticContext;
}): ErrorDiagnostic | undefined {
  const { status, rawBodyText, hasErrorBody, totalMs, ctx } = params;
  const { protocol, headers, rateLimit, vendorHint, linkedWireId, reproCurl } =
    ctx;
  const bodyLower = rawBodyText.toLowerCase();
  const bodyPreview = rawBodyText.slice(0, 240);

  if (status === 401) {
    const isAnthropicHeaderHint =
      protocol === "anthropic-messages" &&
      (bodyLower.includes("x-api-key") ||
        bodyLower.includes("bearer") ||
        bodyLower.includes("authorization"));
    return {
      stage: "http_headers",
      category: isAnthropicHeaderHint
        ? "AUTH_HEADER_MISMATCH"
        : "AUTH_INVALID_KEY",
      owner: isAnthropicHeaderHint ? "relay_gateway" : "client_config",
      statusCode: 401,
      why: isAnthropicHeaderHint
        ? "HTTP 401 on Anthropic Messages: many third-party relays require Authorization: Bearer instead of native x-api-key."
        : "HTTP 401 Unauthorized: API key was rejected by the relay or upstream provider.",
      remediation: isAnthropicHeaderHint
        ? "Configure authOverrides['anthropic-messages'] = 'bearer' on this target, or fix relay header handling to accept x-api-key."
        : "Verify API key validity, expiration, and group permissions on the relay.",
      evidence: { vendorHint, bodyPreview },
      linkedWireId,
      reproCurl,
    };
  }

  if (
    status === 402 ||
    (status === 403 && bodyLower.includes("quota")) ||
    ((status >= 400 || hasErrorBody) &&
      bodyLower.includes("insufficient_quota"))
  ) {
    return {
      stage: "http_headers",
      category: "AUTH_QUOTA_EXHAUSTED",
      owner: "relay_gateway",
      statusCode: status,
      why: `HTTP ${status}: Account or upstream channel quota exhausted.`,
      remediation:
        "Top up relay balance or disable exhausted upstream channels in gateway routing.",
      evidence: { bodyPreview },
      linkedWireId,
      reproCurl,
    };
  }

  if (
    status === 403 &&
    (bodyLower.includes("<html") || Boolean(headers["cf-ray"]))
  ) {
    return {
      stage: "http_headers",
      category: "WAF_OR_CONTENT_FILTER",
      owner: "cdn_waf",
      statusCode: 403,
      why: `HTTP 403 intercepted by ${vendorHint ?? "CDN/WAF"} (returned HTML challenge or firewall block instead of API JSON).`,
      remediation:
        "Allowlist API client IP/User-Agent in WAF rules or bypass bot-fight mode for /v1/* endpoints.",
      evidence: { vendorHint, contentType: headers["content-type"] },
      linkedWireId,
      reproCurl,
    };
  }

  if (
    status === 404 ||
    (status === 400 &&
      bodyLower.includes("model") &&
      bodyLower.includes("not found"))
  ) {
    return {
      stage: "http_headers",
      category: "MODEL_NOT_FOUND",
      owner: "relay_gateway",
      statusCode: status,
      why: `HTTP ${status}: Requested model or protocol endpoint path is unavailable on this relay.`,
      remediation:
        "Check model alias mapping, channel group assignment, and protocol path (/v1/responses vs /v1/chat/completions).",
      evidence: { bodyPreview },
      linkedWireId,
      reproCurl,
    };
  }

  if (status === 429) {
    return {
      stage: "http_headers",
      category: "RATE_LIMITED",
      owner: "relay_gateway",
      statusCode: 429,
      why: `HTTP 429 Too Many Requests${rateLimit?.retryAfterSec !== undefined ? ` (Retry-After: ${rateLimit.retryAfterSec}s)` : " (missing Retry-After header)"}.`,
      remediation:
        rateLimit?.retryAfterSec !== undefined
          ? "Reduce concurrency or add upstream channel capacity."
          : "Relay stripped Retry-After header; preserve Retry-After and x-ratelimit-* so official SDKs back off correctly.",
      evidence: { rateLimit, vendorHint },
      rateLimit,
      linkedWireId,
      reproCurl,
    };
  }

  if (status === 504 || status === 524) {
    return {
      stage: "http_headers",
      category: "GATEWAY_IDLE_TIMEOUT",
      owner: vendorHint?.includes("Cloudflare") ? "cdn_waf" : "relay_gateway",
      statusCode: status,
      why: `HTTP ${status} gateway timeout via ${vendorHint ?? "reverse proxy"} while waiting for first token (common during extended thinking).`,
      remediation:
        "Increase proxy_read_timeout >= 300s and emit periodic SSE keepalive comments (: ping) during reasoning pauses.",
      evidence: { vendorHint, totalMs },
      linkedWireId,
      reproCurl,
    };
  }

  if (status === 502 || status === 503 || status >= 500) {
    return {
      stage: "http_headers",
      category: "GATEWAY_BAD_UPSTREAM",
      owner: "relay_gateway",
      statusCode: status,
      why: `HTTP ${status} upstream/gateway failure${vendorHint ? ` via ${vendorHint}` : ""}.`,
      remediation:
        "Inspect upstream channel health checks, failover retry rules, and relay error logs.",
      evidence: { vendorHint, bodyPreview },
      linkedWireId,
      reproCurl,
    };
  }

  if (status === 400 || status === 422) {
    const isSigErr =
      bodyLower.includes("signature") ||
      bodyLower.includes("encrypted_content") ||
      bodyLower.includes("thought");
    return {
      stage: "http_headers",
      category: isSigErr ? "SIGNATURE_BROKEN" : "PARAM_INCOMPATIBLE",
      owner: "protocol_translator",
      statusCode: status,
      why: isSigErr
        ? `HTTP ${status}: Upstream rejected reasoning/thinking signature or encrypted_content.`
        : `HTTP ${status}: Parameter or schema mismatch rejected by relay/upstream.`,
      remediation: isSigErr
        ? "Ensure relay preserves thinking.signature / thoughtSignature / encrypted_content verbatim without mutation."
        : "Check protocol translation rules for max_tokens, reasoning_effort, tools, and response_format.",
      evidence: { bodyPreview },
      linkedWireId,
      reproCurl,
    };
  }

  if (status >= 400 && status < 500) {
    const isForbidden = status === 403;
    return {
      stage: "http_headers",
      category: isForbidden ? "WAF_OR_CONTENT_FILTER" : "PARAM_INCOMPATIBLE",
      owner: isForbidden ? "relay_gateway" : "protocol_translator",
      statusCode: status,
      why: isForbidden
        ? "HTTP 403 Forbidden: Access denied by relay/upstream policy or region filter."
        : `HTTP ${status}: Client/protocol error returned by relay/upstream.`,
      remediation: isForbidden
        ? "Verify API key permissions, model access tier, and regional/IP allowlists."
        : "Inspect request HTTP method, headers, payload size, and protocol compatibility.",
      evidence: { vendorHint, bodyPreview },
      linkedWireId,
      reproCurl,
    };
  }

  return undefined;
}

export function diagnoseStreamAnomalies(params: {
  readonly status: number;
  readonly response: NormalizedResponse;
  readonly wire?: WireExchange;
  readonly ctx: DiagnosticContext;
}): ErrorDiagnostic | undefined {
  const { status, response, wire, ctx } = params;
  const { linkedWireId, reproCurl } = ctx;

  if (status >= 200 && status < 300 && response.errorBody) {
    return {
      stage: "protocol_parse",
      category: "HTTP_200_FAKE_ALIVE",
      owner: "relay_gateway",
      statusCode: status,
      why: "Relay returned HTTP 200 OK while wrapping an error payload inside the response body/stream.",
      remediation:
        "Propagate proper 4xx/5xx HTTP status codes instead of returning 200 on upstream failures.",
      evidence: { errorBody: response.errorBody },
      linkedWireId,
      reproCurl,
    };
  }

  const sv = response.streamValidation;
  if (sv) {
    if (sv.utf8Corrupted || sv.invalidJsonFrames > 0) {
      const badFrame = sv.utf8Corrupted
        ? wire?.sseFrames.find((f) => f.data.includes("\uFFFD"))
        : wire?.sseFrames.find((f) => {
            if (f.isComment) return false;
            const t = f.data.trim();
            if (!t || t === "[DONE]") return false;
            try {
              JSON.parse(t);
              return false;
            } catch {
              return true;
            }
          });
      return {
        stage: "protocol_parse",
        category: "STREAM_CORRUPTED_ENCODING",
        owner: "protocol_translator",
        statusCode: status,
        why: sv.utf8Corrupted
          ? "Multi-byte UTF-8 characters were split/corrupted across SSE chunk boundaries (U+FFFD detected)."
          : `SSE stream emitted ${sv.invalidJsonFrames} malformed JSON frame(s).`,
        remediation:
          "Use a streaming TextDecoder / UTF-8-aware line buffer in the relay SSE forwarder rather than decoding chunks independently.",
        evidence: { violations: sv.stateViolations },
        linkedWireId,
        faultFrameSeq: badFrame?.seq,
        reproCurl,
      };
    }
    if (sv.toolCallJsonBroken) {
      return {
        stage: "protocol_parse",
        category: "TOOL_JSON_CORRUPTED",
        owner: "protocol_translator",
        statusCode: status,
        why: "Assembled streaming tool_calls arguments produced syntactically invalid JSON.",
        remediation:
          "Check tool_call index tracking and delta chunk ordering in the relay protocol converter.",
        evidence: {
          toolCalls: response.toolCalls.map((t) => ({
            name: t.name,
            raw: t.argumentsRaw.slice(0, 120),
          })),
        },
        linkedWireId,
        reproCurl,
      };
    }
    if (!sv.hasEndMarker && !sv.abortedEarly) {
      return {
        stage: "stream_mid_body",
        category: "STREAM_TRUNCATED",
        owner: "relay_gateway",
        statusCode: status,
        why: `SSE stream closed prematurely without terminal sentinel (${sv.stateViolations.join("; ")}).`,
        remediation:
          "Ensure relay flushes final [DONE] / message_stop / response.completed event and handles upstream disconnects cleanly.",
        evidence: { frameCount: sv.frameCount, violations: sv.stateViolations },
        linkedWireId,
        faultFrameSeq: wire?.sseFrames[wire.sseFrames.length - 1]?.seq,
        reproCurl,
      };
    }
  }

  if (response.waterfall?.fakeStreamingDetected) {
    return {
      stage: "stream_first_token",
      category: "FAKE_STREAMING_BUFFERED",
      owner: "relay_gateway",
      statusCode: status,
      why: `Buffered/fake streaming detected: TTFT was ${Math.round(response.waterfall.ttftMs ?? 0)}ms out of ${Math.round(response.waterfall.totalMs)}ms total with only ${response.waterfall.frameCount} frame(s).`,
      remediation:
        "Disable proxy response buffering (X-Accel-Buffering: no in Nginx) and stream tokens incrementally instead of waiting for full completion.",
      evidence: { waterfall: response.waterfall },
      linkedWireId,
      reproCurl,
    };
  }

  return undefined;
}

export function diagnoseEmptySuccess(params: {
  readonly status: number;
  readonly response: NormalizedResponse;
  readonly ctx: DiagnosticContext;
}): ErrorDiagnostic | undefined {
  const { status, response, ctx } = params;
  const { linkedWireId, reproCurl } = ctx;

  if (
    !response.ok ||
    response.finishReason === "content_filter" ||
    response.text.trim().length > 0 ||
    response.toolCalls.length > 0
  ) {
    return undefined;
  }

  const hasReasoning =
    Boolean(response.thinkingText?.trim().length) ||
    (response.usage.reasoningTokens ?? 0) > 0;
  if (hasReasoning) {
    return {
      stage: "stream_mid_body",
      category: "PARAM_INCOMPATIBLE",
      owner: "client_config",
      statusCode: status,
      why:
        response.finishReason === "length"
          ? `Model exhausted max_tokens during reasoning (${response.usage.reasoningTokens ?? response.usage.outputTokens ?? "unknown"} tokens) before emitting visible content.`
          : "Model returned reasoning output without visible assistant text.",
      remediation:
        "Increase max_tokens (e.g. >= 512) or lower reasoning effort so the model has token budget remaining for visible output.",
      evidence: {
        finishReason: response.rawFinishReason,
        reasoningTokens: response.usage.reasoningTokens,
        outputTokens: response.usage.outputTokens,
        thinkingChars: response.thinkingText?.length ?? 0,
      },
      linkedWireId,
      reproCurl,
    };
  }

  return {
    stage: "stream_first_token",
    category: "HTTP_200_FAKE_ALIVE",
    owner: "relay_gateway",
    statusCode: status,
    why: "HTTP 200 OK returned empty assistant content and zero tool calls (classic fake-alive proxy symptom).",
    remediation:
      "Inspect upstream safety filters, empty-choice forwarding logic, and channel health detection.",
    evidence: { finishReason: response.rawFinishReason },
    linkedWireId,
    reproCurl,
  };
}

/**
 * Classifies any failed or anomalous response into stage + canonical category + owner + why + remediation.
 */
export function diagnoseResponseIssue(params: {
  protocol: ProtocolId;
  response?: NormalizedResponse;
  wire?: WireExchange;
  networkError?: string;
}): ErrorDiagnostic | undefined {
  const { protocol, response, wire, networkError } = params;
  const headers = response?.headers ?? wire?.responseHeaders ?? {};
  const ctx: DiagnosticContext = {
    protocol,
    headers,
    rateLimit: parseRateLimitHeaders(headers),
    vendorHint: detectGatewayVendorHint(headers),
    linkedWireId: wire?.id,
    reproCurl: wire?.reproCurl,
  };

  if (networkError) return diagnoseNetworkError(networkError, ctx, wire);
  if (!response && !wire) return undefined;

  const status = response?.statusCode ?? wire?.statusCode ?? 0;
  const rawBodyText = response?.rawBodyText ?? wire?.responseBodyPreview ?? "";

  const httpDiag = diagnoseHttpError({
    status,
    rawBodyText,
    hasErrorBody: Boolean(response?.errorBody),
    totalMs: response?.totalMs ?? wire?.timings.totalMs,
    ctx,
  });
  if (httpDiag) return httpDiag;

  if (!response) return undefined;

  return (
    diagnoseStreamAnomalies({ status, response, wire, ctx }) ??
    diagnoseEmptySuccess({ status, response, ctx })
  );
}

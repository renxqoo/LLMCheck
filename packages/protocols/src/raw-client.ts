import { SseStreamInspector } from "@llmcheck/wire-proxy";
import { getProtocolAdapter } from "./adapters/registry.ts";
import { diagnoseResponseIssue } from "./diagnostics.ts";
import { createLinkedAbortController } from "./http/transport.ts";
import type {
  NormalizedMessage,
  NormalizedRequest,
  NormalizedResponse,
} from "./types.ts";
import { computeLatencyWaterfall } from "./waterfall.ts";

export function assistantMessage(
  response: NormalizedResponse,
): NormalizedMessage {
  return {
    role: "assistant",
    content: response.text,
    toolCalls: response.toolCalls.length ? response.toolCalls : undefined,
    thinkingText: response.thinkingText,
    thinkingSignature: response.thinkingSignature,
    redactedThinking: response.redactedThinking,
    anthropicThinkingBlocks: response.anthropicThinkingBlocks,
    geminiParts: response.geminiParts,
    encryptedReasoning: response.encryptedReasoning,
  };
}

export function streamFailure(
  response: NormalizedResponse,
): string | undefined {
  const sv = response.streamValidation;
  if (
    !sv?.isEventStream ||
    !sv.hasEndMarker ||
    !sv.stateTransitionsValid ||
    sv.toolCallJsonBroken ||
    sv.abortedEarly ||
    sv.invalidJsonFrames ||
    sv.utf8Corrupted ||
    response.aborted
  ) {
    return sv?.stateViolations.join(", ") || "Invalid or incomplete SSE stream";
  }
}

function headersToRecord(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

export interface RawClientOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly stallThresholdMs?: number;
}

export async function executeRawProtocolRequest(
  baseUrl: string,
  apiKey: string,
  req: NormalizedRequest,
  options: RawClientOptions = {},
): Promise<NormalizedResponse> {
  const adapter = getProtocolAdapter(req.protocol);
  const built = adapter.buildRequest(baseUrl, apiKey, req);
  const startedAtMs = performance.now();
  const linked = createLinkedAbortController(
    options.signal,
    options.timeoutMs,
    "Request timeout",
  );

  try {
    const response = await fetch(built.url, {
      method: "POST",
      headers: built.headers,
      body: JSON.stringify(built.body),
      signal: linked.signal,
      redirect: "manual",
    });

    const firstByteMs = performance.now();
    const respHeaders = headersToRecord(response.headers);
    const contentType = respHeaders["content-type"] ?? "";
    const isSse = contentType.toLowerCase().includes("text/event-stream");

    if (isSse && response.body) {
      // Uncapped & unredacted for protocol parsing so >500 frames or >4KB payloads never corrupt JSON
      const inspector = new SseStreamInspector({
        startedAtMs,
        uncapped: true,
        redact: false,
        ...(options.stallThresholdMs !== undefined
          ? { stallThresholdMs: options.stallThresholdMs }
          : {}),
      });
      const reader = response.body.getReader();
      let firstChunkMs: number | undefined;

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const now = performance.now();
          if (firstChunkMs === undefined) firstChunkMs = now;
          inspector.pushChunk(value, now);
        }
      } finally {
        try {
          await reader.cancel();
        } catch {
          // already closed
        }
      }

      const inspected = inspector.finish({
        abortedByClient: false,
        abortedMidStream: false,
      });
      const completedAtMs = performance.now();
      const ttfbMs = Math.max(0, firstByteMs - startedAtMs);
      const ttftMs = Math.max(0, (firstChunkMs ?? firstByteMs) - startedAtMs);
      const totalMs = Math.max(0, completedAtMs - startedAtMs);

      const parsedSse = adapter.parseSse({
        statusCode: response.status,
        frames: inspected.frames,
        utf8Corrupted: inspected.stats.utf8ReplacementCount > 0,
        invalidJsonFrames: inspected.stats.invalidJsonFrames,
        hasDoneSentinel: inspected.stats.hasDoneSentinel,
        abortedEarly: false,
        rawBodyText: inspected.assembledText,
        headers: respHeaders,
        ttftMs,
        totalMs,
      });

      parsedSse.ttfbMs = Math.round(ttfbMs * 100) / 100;
      if (parsedSse.ok) {
        parsedSse.waterfall = computeLatencyWaterfall({
          protocol: req.protocol,
          ttfbMs,
          ttftMs,
          totalMs,
          usage: parsedSse.usage,
          frames: inspected.frames,
          itlStats: {
            avgItlMs: inspected.avgItlMs,
            p50ItlMs: inspected.p50ItlMs,
            p95ItlMs: inspected.p95ItlMs,
            maxItlMs: inspected.maxItlMs,
            stallCount: inspected.stats.stallCount,
            totalStallMs: inspected.stats.totalStallMs,
          },
          outputTextLength:
            parsedSse.text.length + (parsedSse.thinkingText?.length ?? 0),
        });
        // Use true first-token timestamp from classified SSE frames rather than raw first chunk
        parsedSse.ttftMs = parsedSse.waterfall.ttftMs;
      } else {
        parsedSse.ttftMs = undefined;
      }
      parsedSse.diagnostic = diagnoseResponseIssue({
        protocol: req.protocol,
        response: parsedSse,
      });
      return parsedSse;
    }

    const rawText = await response.text();
    const completedAtMs = performance.now();
    const ttfbMs = Math.max(0, firstByteMs - startedAtMs);
    const timings = {
      // Non-streaming HTTP JSON responses buffer full completion before headers;
      // record TTFB + totalMs only and never fabricate streaming TTFT.
      ttftMs: undefined,
      totalMs: Math.max(0, completedAtMs - startedAtMs),
    };

    const parsed = adapter.parseJson(
      response.status,
      rawText,
      respHeaders,
      timings,
    );

    if (req.stream && response.ok && !isSse) {
      parsed.streamValidation = {
        isEventStream: false,
        frameCount: 0,
        hasEndMarker: false,
        stateTransitionsValid: false,
        stateViolations: [
          `Requested stream=true but server responded with content-type "${contentType || "unknown"}" instead of text/event-stream`,
        ],
        utf8Corrupted: false,
        invalidJsonFrames: 0,
        toolCallJsonBroken: false,
        abortedEarly: false,
      };
    }

    parsed.ttfbMs = Math.round(ttfbMs * 100) / 100;
    if (parsed.ok) {
      parsed.waterfall = computeLatencyWaterfall({
        protocol: req.protocol,
        ttfbMs,
        ttftMs: timings.ttftMs,
        totalMs: timings.totalMs,
        usage: parsed.usage,
        outputTextLength:
          parsed.text.length + (parsed.thinkingText?.length ?? 0),
      });
    } else {
      parsed.ttftMs = undefined;
    }
    parsed.diagnostic = diagnoseResponseIssue({
      protocol: req.protocol,
      response: parsed,
    });
    return parsed;
  } finally {
    linked.cleanup();
  }
}

/**
 * Sends a raw HTTP body (e.g. intentionally malformed JSON or protocol-level negative payload)
 * through the exact protocol endpoint URL and auth headers.
 */
export async function executeRawProtocolPayload(
  baseUrl: string,
  apiKey: string,
  req: NormalizedRequest,
  rawBody: string,
  options: RawClientOptions = {},
): Promise<{
  statusCode: number;
  ok: boolean;
  headers: Record<string, string>;
  rawBodyText: string;
  totalMs: number;
}> {
  const built = getProtocolAdapter(req.protocol).buildRequest(
    baseUrl,
    apiKey,
    req,
  );
  const startedAtMs = performance.now();
  const linked = createLinkedAbortController(
    options.signal,
    options.timeoutMs,
    "Request timeout",
  );

  try {
    const resp = await fetch(built.url, {
      method: "POST",
      headers: built.headers,
      body: rawBody,
      signal: linked.signal,
      redirect: "manual",
    });
    const rawBodyText = await resp.text();
    return {
      statusCode: resp.status,
      ok: resp.ok,
      headers: headersToRecord(resp.headers),
      rawBodyText,
      totalMs: Math.max(0, performance.now() - startedAtMs),
    };
  } finally {
    linked.cleanup();
  }
}

/**
 * Dedicated client-abort SSE test helper: reads `abortAfterChunks` chunks and explicitly
 * cancels the stream reader + aborts fetch signal to verify graceful cancellation behavior.
 */
export async function executeAbortableStreamProbe(
  baseUrl: string,
  apiKey: string,
  req: NormalizedRequest,
  abortAfterChunks = 1,
  parentSignal?: AbortSignal,
  timeoutMs = 30_000,
): Promise<{
  statusCode: number;
  chunksReceived: number;
  abortedCleanly: boolean;
  elapsedMs: number;
}> {
  const built = getProtocolAdapter(req.protocol).buildRequest(baseUrl, apiKey, {
    ...req,
    stream: true,
  });
  const linked = createLinkedAbortController(
    parentSignal,
    timeoutMs,
    "Abortable stream probe timeout",
  );
  const startedAt = performance.now();
  let chunksReceived = 0;

  try {
    const resp = await fetch(built.url, {
      method: "POST",
      headers: built.headers,
      body: JSON.stringify(built.body),
      signal: linked.signal,
      redirect: "manual",
    });
    const isSse = (resp.headers.get("content-type") ?? "")
      .toLowerCase()
      .includes("text/event-stream");
    if (!resp.ok || !isSse || !resp.body) {
      await resp.body?.cancel().catch(() => undefined);
      return {
        statusCode: resp.status,
        chunksReceived: 0,
        abortedCleanly: false,
        elapsedMs: performance.now() - startedAt,
      };
    }
    const reader = resp.body.getReader();
    try {
      while (chunksReceived < abortAfterChunks) {
        const { done } = await reader.read();
        if (done) break;
        chunksReceived += 1;
      }
      await reader.cancel();
      linked.controller.abort();
    } finally {
      try {
        await reader.cancel();
      } catch {
        // ignore
      }
    }
    return {
      statusCode: resp.status,
      chunksReceived,
      abortedCleanly: chunksReceived >= 1,
      elapsedMs: performance.now() - startedAt,
    };
  } catch {
    return {
      statusCode: 0,
      chunksReceived,
      abortedCleanly: linked.signal.aborted && chunksReceived >= 1,
      elapsedMs: performance.now() - startedAt,
    };
  } finally {
    linked.cleanup();
  }
}

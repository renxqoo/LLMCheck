import {
  computeLatencyDistribution,
  type ProtocolId,
  type WireSseFrame,
} from "@llmcheck/spec";
import {
  asRecord,
  computeLatencyWaterfall,
  getProtocolAdapter,
  type NormalizedResponse,
} from "@llmcheck/protocols";
import type { DriverExecutionContext } from "../types.ts";

function hasOpenAiChatFinishReason(event: unknown): boolean {
  const record = asRecord(event);
  if (!record || !Array.isArray(record.choices)) return false;
  return record.choices.some((choice) => {
    const c = asRecord(choice);
    return Boolean(c?.finish_reason);
  });
}

export function attachNonStreamWaterfall(
  response: NormalizedResponse,
): NormalizedResponse {
  if (!response.ok || response.waterfall) return response;
  return {
    ...response,
    ttftMs: undefined,
    waterfall: computeLatencyWaterfall({
      protocol: response.protocol,
      ttfbMs: response.ttfbMs,
      ttftMs: undefined,
      totalMs: response.totalMs,
      usage: response.usage,
      outputTextLength:
        response.text.length + (response.thinkingText?.length ?? 0),
    }),
  };
}

// SDK clients yield parsed events, not the original wire bytes. The wire proxy
// independently verifies framing, UTF-8 and [DONE].
export async function readSdkEvents(
  events: AsyncIterable<unknown>,
  ctx: DriverExecutionContext,
  startedAt: number,
  stallThresholdMs = ctx.stallThresholdMs ?? 2000,
): Promise<NormalizedResponse> {
  const adapter = getProtocolAdapter(ctx.protocol);
  const frames: WireSseFrame[] = [];
  const itlSamples: number[] = [];
  let ttftMs: number | undefined;
  let lastFrameAt: number | undefined;
  let chatFinished = false;
  let seq = 0;

  for await (const event of events) {
    const now = performance.now();
    const data = JSON.stringify(event);
    const receivedAtMs = Math.round(Math.max(0, now - startedAt) * 100) / 100;
    const deltaMs =
      lastFrameAt !== undefined
        ? Math.max(0, now - lastFrameAt)
        : Math.max(0, now - startedAt);
    if (lastFrameAt !== undefined) {
      itlSamples.push(deltaMs);
    }
    lastFrameAt = now;

    const frame: WireSseFrame = {
      seq: seq++,
      receivedAtMs,
      deltaMs: Math.round(deltaMs * 100) / 100,
      data,
      isComment: false,
      byteLength: Buffer.byteLength(data, "utf8"),
    };
    if (ctx.protocol === "openai-chat" && hasOpenAiChatFinishReason(event)) {
      chatFinished = true;
    }
    if (ttftMs === undefined) {
      const classified = adapter.classifyStreamFrame(frame);
      if (classified.hasReasoning || classified.hasVisible) {
        ttftMs = receivedAtMs;
      }
    }
    frames.push(frame);
  }

  const totalMs = Math.max(0, performance.now() - startedAt);
  const result = adapter.parseSse({
    frames,
    ttftMs,
    totalMs,
    statusCode: 200,
    headers: {},
    abortedEarly: ctx.signal.aborted,
    invalidJsonFrames: 0,
    utf8Corrupted: false,
    hasDoneSentinel: chatFinished,
    rawBodyText: frames.map((f) => f.data).join("\n"),
  });

  if (
    ctx.signal.aborted ||
    !frames.length ||
    !result.streamValidation?.hasEndMarker ||
    (!result.rawFinishReason &&
      !result.text &&
      !result.toolCalls.length &&
      !result.thinkingText)
  ) {
    return {
      ...result,
      ok: false,
      aborted: ctx.signal.aborted,
      statusCode: ctx.signal.aborted ? 499 : 502,
      ttftMs: undefined,
    };
  }

  const itlDist =
    itlSamples.length > 0 ? computeLatencyDistribution(itlSamples) : undefined;
  let stallCount = 0;
  let totalStallMs = 0;
  for (const d of itlSamples) {
    if (d >= stallThresholdMs) {
      stallCount += 1;
      totalStallMs += d;
    }
  }
  const waterfall = computeLatencyWaterfall({
    protocol: ctx.protocol,
    ttftMs,
    totalMs,
    usage: result.usage,
    frames,
    itlStats: {
      avgItlMs: itlDist?.avgMs,
      p50ItlMs: itlDist?.p50Ms,
      p95ItlMs: itlDist?.p95Ms,
      maxItlMs: itlDist?.maxMs,
      stallCount,
      totalStallMs: Math.round(totalStallMs * 100) / 100,
    },
    outputTextLength: result.text.length + (result.thinkingText?.length ?? 0),
  });

  return {
    ...result,
    ttftMs: waterfall.ttftMs,
    waterfall,
  };
}

export function sdkErrorResponse(
  protocol: ProtocolId,
  err: unknown,
  totalMs: number,
  aborted = false,
): NormalizedResponse {
  const status =
    typeof err === "object" &&
    err !== null &&
    "status" in err &&
    typeof (err as { status: unknown }).status === "number"
      ? (err as { status: number }).status
      : aborted
        ? 499
        : 500;
  const message = err instanceof Error ? err.message : String(err);
  return {
    protocol,
    statusCode: status,
    ok: false,
    text: "",
    toolCalls: [],
    usage: {},
    errorBody: { message },
    rawBodyText: message,
    headers: {},
    totalMs,
    aborted,
  };
}

import type { ProtocolId } from "@llmcheck/spec";
import {
  asRecord,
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

// SDK clients yield parsed events, not the original wire bytes. The wire proxy
// independently verifies framing, UTF-8 and [DONE].
export async function readSdkEvents(
  events: AsyncIterable<unknown>,
  ctx: DriverExecutionContext,
  startedAt: number,
): Promise<NormalizedResponse> {
  const adapter = getProtocolAdapter(ctx.protocol);
  const frames: Array<{ data: string; isComment: boolean }> = [];
  let ttftMs: number | undefined;
  let chatFinished = false;

  for await (const event of events) {
    const data = JSON.stringify(event);
    const frame = { data, isComment: false };
    if (ctx.protocol === "openai-chat" && hasOpenAiChatFinishReason(event)) {
      chatFinished = true;
    }
    if (ttftMs === undefined) {
      const classified = adapter.classifyStreamFrame(frame);
      if (classified.hasReasoning || classified.hasVisible) {
        ttftMs = performance.now() - startedAt;
      }
    }
    frames.push(frame);
  }

  const result = adapter.parseSse({
    frames,
    ttftMs,
    totalMs: performance.now() - startedAt,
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
    };
  }
  return result;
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

import {
  SseDecoder,
  type ProtocolId,
  type SequenceChallengeProtocol,
} from "@llmcheck/spec";
import {
  getProtocolAdapter,
  asRecord,
  parseJsonObject,
} from "@llmcheck/protocols/adapters";
import { parseSequenceNumbers } from "./features.ts";

export interface UnwrappedRawApiResponse {
  readonly text: string;
  readonly format: "plain" | "json" | "sse";
  readonly echoedModel?: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly reasoningTokens?: number;
  readonly frameCount?: number;
}

function identify(
  obj: Record<string, unknown>,
  event?: string,
): ProtocolId | undefined {
  if (Array.isArray(obj.choices)) return "openai-chat";
  if (Array.isArray(obj.candidates) || obj.usageMetadata || obj.promptFeedback)
    return "gemini-generate";
  const type = typeof obj.type === "string" ? obj.type : (event ?? "");
  if (
    type.startsWith("response.") ||
    Array.isArray(obj.output) ||
    typeof obj.output_text === "string"
  )
    return "openai-responses";
  if (
    type.startsWith("message_") ||
    type.startsWith("content_block_") ||
    Array.isArray(obj.content)
  )
    return "anthropic-messages";
}

// A copied transcript can lose its trailing blank line or the blank lines
// between complete JSON objects. Do not apply these allowances on a live wire.
function* pastedFrames(text: string) {
  for (const frame of new SseDecoder().push(text + "\n\n")) {
    if (frame.isComment) continue;
    const payload = parseJsonObject(frame.data);
    if (payload) yield { ...frame, payload };
    else
      for (const line of frame.data.split("\n")) {
        const data = line.trim();
        const payload = parseJsonObject(data);
        if (payload || data === "[DONE]") yield { ...frame, data, payload };
      }
  }
}

export function unwrapRawApiResponse(
  rawInput: string,
): UnwrappedRawApiResponse {
  const text = rawInput.trim();
  const json = text.startsWith("{") ? parseJsonObject(text) : null;
  let protocol = json ? identify(json) : undefined;
  const frames = [];
  let frameCount = 0;
  let hasDoneSentinel = false;
  if (typeof json?.type === "string" && json.type.startsWith("response.")) {
    // A single event copied from the inspector still has a Responses envelope.
    frames.push({ data: text, isComment: false });
  } else if (!json && /(?:^|[\r\n])data:/.test(text)) {
    for (const { event, data, payload } of pastedFrames(text)) {
      if (payload) {
        protocol ??= identify(payload, event);
        frameCount++;
      } else hasDoneSentinel = true;
      frames.push({ event, data, isComment: false });
    }
  }
  if (!protocol) return { text, format: "plain" };
  const adapter = getProtocolAdapter(protocol);
  const result = !frames.length
    ? adapter.parseJson(200, text, {}, { totalMs: 0 })
    : adapter.parseSse({
        statusCode: 200,
        frames,
        hasDoneSentinel,
        utf8Corrupted: false,
        invalidJsonFrames: 0,
        abortedEarly: false,
        rawBodyText: text,
        headers: {},
        totalMs: 0,
      });
  const { inputTokens, outputTokens, reasoningTokens } = result.usage;
  return {
    text: result.text,
    format: json ? "json" : "sse",
    echoedModel: result.echoedModel,
    inputTokens,
    outputTokens,
    reasoningTokens,
    ...(json ? {} : { frameCount }),
  };
}

export function defaultSequenceLength(protocol: SequenceChallengeProtocol) {
  return protocol === "adaptive128-v2" ? 128 : 300;
}

export function minimumSequenceLength(expected: number) {
  // Multiply as integers before division. In JS, 180 * 0.55 is slightly above 99.
  return Math.max(80, Math.ceil((expected * 55) / 100));
}

export function parsePastedSequence(text: string) {
  const unwrapped = unwrapRawApiResponse(text);
  return { unwrapped, parsed: parseSequenceNumbers(unwrapped.text) };
}

// Drop bulky reasoning-only deltas, retaining the original event, candidate
// indices, block boundaries, visible parts, model and usage metadata.
export function compactPastedSequenceOutput(rawInput: string): string {
  const text = rawInput.trim();
  if (text.length < 40_000 || !/(?:^|[\r\n])data:/.test(text)) return text;
  const kept: string[] = [];
  let model: unknown;
  for (const { event, payload: obj } of pastedFrames(text)) {
    if (!obj) {
      kept.push("data: [DONE]");
      continue;
    }
    const type = obj.type ?? event;
    if (Array.isArray(obj.choices)) {
      for (const choice of obj.choices) {
        const delta = asRecord(asRecord(choice)?.delta);
        if (delta) {
          delete delta.reasoning_content;
          delete delta.reasoning;
        }
      }
      if (
        !obj.usage &&
        obj.model === model &&
        obj.choices.every(
          (choice) => !asRecord(asRecord(choice)?.delta)?.content,
        )
      )
        continue;
      if (obj.model) model = obj.model;
    } else if (
      !obj.usage &&
      (type === "response.reasoning_summary_text.delta" ||
        (type === "content_block_delta" &&
          asRecord(obj.delta)?.type === "thinking_delta"))
    )
      continue;
    else if (Array.isArray(obj.candidates)) {
      for (const candidate of obj.candidates) {
        const content = asRecord(asRecord(candidate)?.content);
        if (Array.isArray(content?.parts))
          content.parts = content.parts.filter(
            (part) => asRecord(part)?.thought !== true,
          );
      }
    }
    kept.push(
      (event ? "event: " + event + "\n" : "") + "data: " + JSON.stringify(obj),
    );
  }
  const compact = kept.join("\n\n");
  return compact && compact.length < text.length ? compact : text;
}

import { createHash, randomBytes } from "node:crypto";
import type {
  SequenceChallengeProtocol,
  SequenceChallengeQuestion,
  SequenceChallengeSet,
} from "@llmcheck/spec";
import { ADAPTIVE_128_PROMPT, LANGUAGE_POOL } from "./challenge-templates.ts";

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Deterministic Web Crypto AES-CTR byte stream derived from a 256-bit hex seed.
 * Ensures every challenge set is reproducible from its public seed and verifiable via challengeHash.
 */
async function createAesCtrStream(seedHex: string): Promise<{
  nextUint32(): number;
}> {
  const keyBytes = Uint8Array.from(seedHex.match(/../g) ?? [], (b) =>
    Number.parseInt(b, 16),
  );
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "AES-CTR" },
    false,
    ["encrypt"],
  );
  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-CTR", counter: new Uint8Array(16), length: 64 },
      key,
      new Uint8Array(2048),
    ),
  );
  const view = new DataView(encrypted.buffer);
  let offset = 0;

  return {
    nextUint32(): number {
      if (offset + 4 > encrypted.byteLength) {
        offset = 0;
      }
      const value = view.getUint32(offset, true);
      offset += 4;
      return value;
    },
  };
}

function pickFromStream<T>(
  stream: { nextUint32(): number },
  items: readonly T[],
): T {
  const n = items.length;
  const limit = Math.floor(0x1_0000_0000 / n) * n;
  let val = stream.nextUint32();
  while (val >= limit) {
    val = stream.nextUint32();
  }
  return items[val % n]!;
}

/**
 * Generates a reproducible Detector v3 sequence challenge set:
 * - `adaptive128-v2`: 2 standard 128-integer probes + 1 follow-up 128-integer probe (~$0.05)
 * - `multilingual-random-v1`: 3 randomized multilingual probes with distinct lengths in [292, 332]
 */
export async function generateSequenceChallengeSet(options?: {
  protocol?: SequenceChallengeProtocol;
  seed?: string;
}): Promise<SequenceChallengeSet> {
  const protocol: SequenceChallengeProtocol =
    options?.protocol ?? "adaptive128-v2";
  const seed =
    options?.seed && /^[a-f0-9]{64}$/.test(options.seed)
      ? options.seed
      : randomBytes(32).toString("hex");

  const stream = await createAesCtrStream(seed);
  const questions: SequenceChallengeQuestion[] = [];

  if (protocol === "adaptive128-v2") {
    questions.push(
      {
        id: "quick128_r1",
        language: "en",
        expectedCount: 128,
        prompt: ADAPTIVE_128_PROMPT,
      },
      {
        id: "quick128_r2",
        language: "en",
        expectedCount: 128,
        prompt: ADAPTIVE_128_PROMPT,
      },
      {
        id: "followup128_r3",
        language: "en",
        expectedCount: 128,
        prompt: ADAPTIVE_128_PROMPT,
      },
    );
  } else {
    const availableLengths = Array.from({ length: 41 }, (_, i) => 292 + i);
    for (let i = 0; i < 3; i++) {
      const lang = pickFromStream(stream, LANGUAGE_POOL);
      const lenIdx = pickFromStream(
        stream,
        availableLengths.map((_, idx) => idx),
      );
      const expectedCount = availableLengths.splice(lenIdx, 1)[0]!;
      const opening = pickFromStream(stream, lang.openings);
      const action = pickFromStream(stream, lang.actions);
      const ending = pickFromStream(stream, lang.endings);
      const sep = pickFromStream(stream, lang.separators);
      const prompt = [
        opening,
        lang.request(action, expectedCount),
        lang.rules,
        ending,
        sep,
        lang.start,
      ].join(lang.space);
      questions.push({
        id: `ml_r${i + 1}_${lang.code}_${expectedCount}`,
        language: lang.code,
        expectedCount,
        prompt,
      });
    }
  }

  const rulesVersion =
    protocol === "adaptive128-v2"
      ? "adaptive128-20261227"
      : "multilingual-eight-20261227";
  const challengeHash = sha256Hex(
    JSON.stringify({ protocol, rulesVersion, seed, questions }),
  );

  return {
    schema: "llmcheck-seq-challenge-v1",
    protocol,
    seed,
    rulesVersion,
    challengeHash,
    createdAt: new Date().toISOString(),
    questions,
  };
}

export interface UnwrappedRawApiResponse {
  readonly text: string;
  readonly format: "plain" | "json" | "sse";
  readonly echoedModel?: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly reasoningTokens?: number;
  readonly frameCount?: number;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function extractTextFromJsonPayload(obj: Record<string, unknown>): {
  text: string;
  echoedModel?: string;
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
} {
  let echoedModel = typeof obj.model === "string" ? obj.model : undefined;
  let text = "";

  // OpenAI Chat Completions
  if (Array.isArray(obj.choices)) {
    for (const rawChoice of obj.choices) {
      const choice = asRecord(rawChoice);
      const msg = asRecord(choice?.message) ?? asRecord(choice?.delta);
      if (typeof msg?.content === "string") text += msg.content;
      else if (Array.isArray(msg?.content)) {
        for (const p of msg.content) {
          const part = asRecord(p);
          if (typeof part?.text === "string") text += part.text;
        }
      }
    }
  }

  // OpenAI Responses
  if (typeof obj.output_text === "string") {
    text += obj.output_text;
  } else if (Array.isArray(obj.output)) {
    for (const rawItem of obj.output) {
      const item = asRecord(rawItem);
      if (Array.isArray(item?.content)) {
        for (const rawPart of item.content) {
          const part = asRecord(rawPart);
          if (
            (part?.type === "output_text" || part?.type === "text") &&
            typeof part.text === "string"
          ) {
            text += part.text;
          }
        }
      }
    }
  }
  const respObj = asRecord(obj.response);
  if (respObj) {
    if (!echoedModel && typeof respObj.model === "string") {
      echoedModel = respObj.model;
    }
    if (!text && Array.isArray(respObj.output)) {
      for (const rawItem of respObj.output) {
        const item = asRecord(rawItem);
        if (Array.isArray(item?.content)) {
          for (const rawPart of item.content) {
            const part = asRecord(rawPart);
            if (typeof part?.text === "string") text += part.text;
          }
        }
      }
    }
  }

  // Anthropic Messages
  if (Array.isArray(obj.content)) {
    for (const rawBlock of obj.content) {
      const blk = asRecord(rawBlock);
      if (blk?.type === "text" && typeof blk.text === "string") {
        text += blk.text;
      }
    }
  }
  const msgObj = asRecord(obj.message);
  if (msgObj && !echoedModel && typeof msgObj.model === "string") {
    echoedModel = msgObj.model;
  }
  const deltaObj = asRecord(obj.delta);
  if (deltaObj?.type === "text_delta" && typeof deltaObj.text === "string") {
    text += deltaObj.text;
  }
  if (
    obj.type === "response.output_text.delta" &&
    typeof obj.delta === "string"
  ) {
    text += obj.delta;
  }

  // Gemini GenerateContent
  if (Array.isArray(obj.candidates)) {
    for (const rawCand of obj.candidates) {
      const cand = asRecord(rawCand);
      const content = asRecord(cand?.content);
      if (Array.isArray(content?.parts)) {
        for (const rawPart of content.parts) {
          const part = asRecord(rawPart);
          if (part?.thought === true) continue;
          if (typeof part?.text === "string") text += part.text;
        }
      }
    }
    if (!echoedModel && typeof obj.modelVersion === "string") {
      echoedModel = obj.modelVersion;
    }
  }

  const usage =
    asRecord(obj.usage) ??
    asRecord(obj.usageMetadata) ??
    asRecord(respObj?.usage) ??
    asRecord(msgObj?.usage);
  const inputTokens =
    typeof usage?.prompt_tokens === "number"
      ? usage.prompt_tokens
      : typeof usage?.input_tokens === "number"
        ? usage.input_tokens
        : typeof usage?.promptTokenCount === "number"
          ? usage.promptTokenCount
          : undefined;
  const outputTokens =
    typeof usage?.completion_tokens === "number"
      ? usage.completion_tokens
      : typeof usage?.output_tokens === "number"
        ? usage.output_tokens
        : typeof usage?.candidatesTokenCount === "number"
          ? usage.candidatesTokenCount
          : undefined;
  const compDetails =
    asRecord(usage?.completion_tokens_details) ??
    asRecord(usage?.output_tokens_details);
  const reasoningTokens =
    typeof compDetails?.reasoning_tokens === "number"
      ? compDetails.reasoning_tokens
      : typeof compDetails?.thinking_tokens === "number"
        ? compDetails.thinking_tokens
        : typeof usage?.thoughtsTokenCount === "number"
          ? usage.thoughtsTokenCount
          : undefined;

  return {
    text,
    echoedModel,
    inputTokens,
    outputTokens,
    reasoningTokens,
  };
}

/**
 * Unwraps raw pasted output from a chat UI, non-stream JSON response, or raw SSE dump
 * (such as output from the local curl/PowerShell command generator) and extracts model
 * text + telemetry safely.
 */
export function unwrapRawApiResponse(
  rawInput: string,
): UnwrappedRawApiResponse {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return { text: "", format: "plain" };
  }

  // 1. Check raw SSE stream (lines starting with `data:`)
  const dataLines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith("data:"));
  if (dataLines.length >= 2) {
    let assembled = "";
    let echoedModel: string | undefined;
    let inputTokens: number | undefined;
    let outputTokens: number | undefined;
    let reasoningTokens: number | undefined;
    let parsedFrames = 0;

    for (const line of dataLines) {
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      try {
        const obj = asRecord(JSON.parse(payload));
        if (!obj) continue;
        parsedFrames += 1;
        const extracted = extractTextFromJsonPayload(obj);
        if (extracted.text) assembled += extracted.text;
        if (extracted.echoedModel) echoedModel = extracted.echoedModel;
        if (extracted.inputTokens !== undefined) {
          inputTokens = Math.max(inputTokens ?? 0, extracted.inputTokens);
        }
        if (extracted.outputTokens !== undefined) {
          outputTokens = Math.max(outputTokens ?? 0, extracted.outputTokens);
        }
        if (extracted.reasoningTokens !== undefined) {
          reasoningTokens = Math.max(
            reasoningTokens ?? 0,
            extracted.reasoningTokens,
          );
        }
      } catch {
        // ignore non-JSON frames
      }
    }
    if (parsedFrames > 0) {
      return {
        text: assembled,
        format: "sse",
        echoedModel,
        inputTokens,
        outputTokens,
        reasoningTokens,
        frameCount: parsedFrames,
      };
    }
  }

  // 2. Check full JSON response object (avoid misinterpreting plain JSON integer arrays like `[12, 88, ...]`)
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const obj = asRecord(JSON.parse(trimmed));
      if (obj) {
        const extracted = extractTextFromJsonPayload(obj);
        if (extracted.text.trim().length > 0) {
          return {
            text: extracted.text,
            format: "json",
            echoedModel: extracted.echoedModel,
            inputTokens: extracted.inputTokens,
            outputTokens: extracted.outputTokens,
            reasoningTokens: extracted.reasoningTokens,
          };
        }
      }
    } catch {
      // fall through to plain text
    }
  }

  return { text: trimmed, format: "plain" };
}

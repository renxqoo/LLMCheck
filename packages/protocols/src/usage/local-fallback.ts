import type { ProtocolId, UsageMetrics } from "@llmcheck/spec";
import { parseJsonObject } from "../json.ts";
import { countTokensForModel } from "../tokenizer/counter.ts";

export interface LocalUsageWireSource {
  readonly protocol?: ProtocolId | string;
  readonly statusCode?: number;
  readonly requestBodyPreview: string;
  readonly responseBodyPreview: string;
  readonly responseHeaders?: Record<string, string>;
  readonly sseFrames: readonly {
    readonly data: string;
    readonly isComment: boolean;
  }[];
}

const IMAGE_BLOB_FALLBACK_TOKENS = 258;
const DATA_URI_BASE64_RE =
  /data:(?:image|audio|video|application\/octet-stream)[^;,\s]*;base64,[A-Za-z0-9+/=]{128,}/gi;
const PURE_BASE64_RE = /^[A-Za-z0-9+/=]{512,}$/;

function isBinaryContentType(headers?: Record<string, string>): boolean {
  if (!headers) return false;
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === "content-type") {
      const lower = v.toLowerCase();
      return (
        lower.startsWith("image/") ||
        lower.startsWith("audio/") ||
        lower.startsWith("video/") ||
        lower.includes("application/octet-stream")
      );
    }
  }
  return false;
}

function collectRequestContent(
  value: unknown,
  texts: string[],
  mediaCount: { images: number },
  depth = 0,
): void {
  if (depth > 8 || value === null || value === undefined) return;
  if (typeof value === "string") {
    if (PURE_BASE64_RE.test(value) && /[+/=]/.test(value)) {
      mediaCount.images += 1;
      return;
    }
    DATA_URI_BASE64_RE.lastIndex = 0;
    const stripped = value.replace(DATA_URI_BASE64_RE, () => {
      mediaCount.images += 1;
      return "";
    });
    if (stripped.trim().length > 0) texts.push(stripped);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectRequestContent(item, texts, mediaCount, depth + 1);
    }
    return;
  }
  if (typeof value !== "object") return;
  const obj = value as Record<string, unknown>;
  if (
    obj.type === "image_url" ||
    obj.type === "input_image" ||
    obj.type === "image" ||
    "inlineData" in obj ||
    "inline_data" in obj
  ) {
    mediaCount.images += 1;
    return;
  }
  for (const key of [
    "system",
    "systemInstruction",
    "instructions",
    "prompt",
    "input",
    "messages",
    "contents",
    "parts",
    "content",
    "text",
    "arguments",
    "output",
  ]) {
    if (key in obj) {
      collectRequestContent(obj[key], texts, mediaCount, depth + 1);
    }
  }
  if ("tools" in obj && Array.isArray(obj.tools) && obj.tools.length > 0) {
    texts.push(JSON.stringify(obj.tools));
  }
}

function collectResponseContent(
  body: Record<string, unknown>,
  texts: string[],
): void {
  // OpenAI Chat (JSON & SSE)
  if (Array.isArray(body.choices)) {
    for (const c of body.choices) {
      if (!c || typeof c !== "object") continue;
      const choice = c as Record<string, unknown>;
      for (const containerKey of ["delta", "message"]) {
        const node = choice[containerKey];
        if (!node || typeof node !== "object") continue;
        const rec = node as Record<string, unknown>;
        for (const field of [
          "content",
          "reasoning_content",
          "reasoning",
          "refusal",
        ]) {
          if (typeof rec[field] === "string" && rec[field]) {
            texts.push(rec[field]);
          }
        }
        if (Array.isArray(rec.tool_calls)) {
          for (const tc of rec.tool_calls) {
            const fn =
              tc && typeof tc === "object"
                ? (tc as Record<string, unknown>).function
                : undefined;
            if (fn && typeof fn === "object") {
              const f = fn as Record<string, unknown>;
              if (typeof f.name === "string") texts.push(f.name);
              if (typeof f.arguments === "string") texts.push(f.arguments);
            }
          }
        }
      }
    }
  }

  // OpenAI Responses (SSE & JSON)
  if (typeof body.type === "string" && typeof body.delta === "string") {
    texts.push(body.delta);
  }
  if (Array.isArray(body.output)) {
    for (const item of body.output) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.arguments === "string") texts.push(rec.arguments);
      if (Array.isArray(rec.content)) {
        for (const part of rec.content) {
          if (!part || typeof part !== "object") continue;
          const p = part as Record<string, unknown>;
          if (typeof p.text === "string") texts.push(p.text);
        }
      }
    }
  }

  // Anthropic Messages (SSE & JSON)
  if (body.delta && typeof body.delta === "object") {
    const d = body.delta as Record<string, unknown>;
    for (const field of ["text", "thinking", "partial_json"]) {
      if (typeof d[field] === "string" && d[field]) texts.push(d[field]);
    }
  }
  if (Array.isArray(body.content)) {
    for (const block of body.content) {
      if (!block || typeof block !== "object") continue;
      const b = block as Record<string, unknown>;
      for (const field of ["text", "thinking"]) {
        if (typeof b[field] === "string" && b[field]) texts.push(b[field]);
      }
      if (b.input && typeof b.input === "object") {
        texts.push(JSON.stringify(b.input));
      }
    }
  }

  // Gemini GenerateContent (JSON & SSE)
  if (Array.isArray(body.candidates)) {
    for (const cand of body.candidates) {
      if (!cand || typeof cand !== "object") continue;
      const content = (cand as Record<string, unknown>).content;
      if (!content || typeof content !== "object") continue;
      const parts = (content as Record<string, unknown>).parts;
      if (!Array.isArray(parts)) continue;
      for (const part of parts) {
        if (!part || typeof part !== "object") continue;
        const p = part as Record<string, unknown>;
        if (typeof p.text === "string" && p.text) texts.push(p.text);
        if (p.functionCall && typeof p.functionCall === "object") {
          texts.push(JSON.stringify(p.functionCall));
        }
      }
    }
  }
}

/**
 * Estimates fallback token usage locally from captured 2xx wire exchanges when
 * an upstream relay omits `usage` entirely. Used strictly for budget protection
 * (`BudgetGuard`) and never overwrites audited `CaseResult.usage`.
 */
export function estimateLocalUsageFromWires(
  wires: readonly LocalUsageWireSource[],
  model: string,
): UsageMetrics | undefined {
  let inputTokens = 0;
  let outputTokens = 0;

  for (const wire of wires) {
    if (
      wire.statusCode === undefined ||
      wire.statusCode < 200 ||
      wire.statusCode >= 300
    ) {
      continue;
    }
    if (
      wire.sseFrames.length === 0 &&
      isBinaryContentType(wire.responseHeaders)
    ) {
      continue;
    }

    // Request tokens
    if (
      wire.requestBodyPreview &&
      !wire.requestBodyPreview.startsWith("[binary ")
    ) {
      const reqJson = parseJsonObject(wire.requestBodyPreview);
      if (reqJson) {
        const texts: string[] = [];
        const media = { images: 0 };
        collectRequestContent(reqJson, texts, media);
        const joined = texts.join("\n").trim();
        if (joined.length > 0) {
          inputTokens += countTokensForModel(joined, model).tokens;
        }
        inputTokens += media.images * IMAGE_BLOB_FALLBACK_TOKENS;
      } else {
        DATA_URI_BASE64_RE.lastIndex = 0;
        const sanitized = wire.requestBodyPreview
          .replace(DATA_URI_BASE64_RE, "")
          .trim();
        if (sanitized.length > 0) {
          inputTokens += countTokensForModel(sanitized, model).tokens;
        }
      }
    }

    // Response tokens
    const outTexts: string[] = [];
    if (wire.sseFrames.length > 0) {
      for (const frame of wire.sseFrames) {
        if (frame.isComment || !frame.data || frame.data === "[DONE]") continue;
        const parsed = parseJsonObject(frame.data);
        if (parsed) collectResponseContent(parsed, outTexts);
      }
    } else if (
      wire.responseBodyPreview &&
      !wire.responseBodyPreview.startsWith("[binary ")
    ) {
      const respJson = parseJsonObject(wire.responseBodyPreview);
      if (respJson) collectResponseContent(respJson, outTexts);
    }

    const joinedOut = outTexts.join("").trim();
    if (joinedOut.length > 0) {
      outputTokens += countTokensForModel(joinedOut, model).tokens;
    }
  }

  if (inputTokens <= 0 && outputTokens <= 0) return undefined;
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
  };
}

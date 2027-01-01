import { isProtocolError, type UsageMetrics } from "@llmcheck/spec";
import { parseJsonObject, parseToolArguments } from "../json.ts";
import type {
  NormalizedCitation,
  NormalizedContentPart,
  NormalizedMessage,
  NormalizedRequest,
  NormalizedResponse,
  NormalizedToolCall,
  TokenLogprobEntry,
} from "../types.ts";
import { isCacheExclusiveUsage } from "../usage/accounting.ts";
import type {
  BuiltHttpRequest,
  ProtocolAdapter,
  RawTimings,
  SseFrameInput,
  SseParseInput,
  StreamFrameClassification,
} from "./adapter.ts";
import {
  asRecord,
  buildAuthHeaders,
  probeUrl,
  buildErrorResponse,
  computeCappedTokenLimit,
  computeFramingTokens,
  computeOpenAiMultimodalTokens,
  EMPTY_STREAM_FRAME_CLASSIFICATION,
  finalizeSseViolations,
  hasAnyUsageField,
  isHttpSuccess,
  primaryCandidate,
} from "./helpers.ts";
import { readSseFrame } from "./sse-frame.ts";
import { createStreamAccounting } from "./stream-accounting.ts";

function mapFinishReason(raw?: string): NormalizedResponse["finishReason"] {
  switch (raw) {
    case "stop":
      return "stop";
    case "length":
      return "length";
    case "tool_calls":
    case "function_call":
      return "tool_calls";
    case "content_filter":
      return "content_filter";
    default:
      return raw ? "unknown" : undefined;
  }
}

function serializeMessageContent(
  content: string | NormalizedContentPart[],
): unknown {
  if (typeof content === "string") return content;
  return content.map((part) => {
    if (part.type === "text") {
      return { type: "text", text: part.text ?? "" };
    }
    if (part.type === "image_base64") {
      return {
        type: "image_url",
        image_url: {
          url: `data:${part.mimeType ?? "image/png"};base64,${part.data ?? ""}`,
        },
      };
    }
    if (part.type === "image_url") {
      return { type: "image_url", image_url: { url: part.url ?? "" } };
    }
    if (part.type === "audio_base64") {
      return {
        type: "input_audio",
        input_audio: {
          data: part.data ?? "",
          format: (part.mimeType ?? "audio/wav").includes("mp3")
            ? "mp3"
            : "wav",
        },
      };
    }
    if (part.type === "document_base64") {
      return {
        type: "file",
        file: {
          filename: part.filename ?? "document.pdf",
          file_data: `data:${part.mimeType ?? "application/pdf"};base64,${part.data ?? ""}`,
        },
      };
    }
    return { type: "text", text: part.text ?? "" };
  });
}

function serializeMessages(
  system: string | undefined,
  messages: NormalizedMessage[],
  systemRole: "system" | "developer" = "system",
): unknown[] {
  const out: unknown[] = [];
  if (system) {
    out.push({ role: systemRole, content: system });
  }
  for (const msg of messages) {
    if (msg.role === "tool") {
      out.push({
        role: "tool",
        tool_call_id: msg.toolCallId ?? "call_0",
        content:
          typeof msg.content === "string"
            ? msg.content
            : JSON.stringify(msg.content),
      });
      continue;
    }
    const base: Record<string, unknown> = {
      role: msg.role,
      content: serializeMessageContent(msg.content),
    };
    if (msg.role === "assistant" && msg.toolCalls && msg.toolCalls.length > 0) {
      if (msg.thinkingText !== undefined) {
        base.reasoning_content = msg.thinkingText;
      }
      base.tool_calls = msg.toolCalls.map((tc) => ({
        id: tc.id,
        type: "function",
        function: { name: tc.name, arguments: tc.argumentsRaw },
        ...(tc.thoughtSignature
          ? { thought_signature: tc.thoughtSignature }
          : {}),
      }));
    }
    out.push(base);
  }
  return out;
}

export function buildOpenAiChatRequest(
  baseUrl: string,
  apiKey: string,
  req: NormalizedRequest,
): BuiltHttpRequest {
  const url = probeUrl(
    { baseUrl, apiKey, authScheme: req.authScheme },
    "/v1/chat/completions",
  );
  const headers = buildAuthHeaders(apiKey, req.authScheme, "bearer", {
    "content-type": "application/json",
    ...(req.headers ?? {}),
  });

  const body: Record<string, unknown> = {
    model: req.model,
    messages: serializeMessages(req.system, req.messages, req.systemRole),
    stream: Boolean(req.stream),
  };

  if (req.stream) {
    body.stream_options = { include_usage: true };
  }
  if (req.maxTokens !== undefined) {
    const useCompletionTokensField =
      req.maxTokensField === "max_completion_tokens" ||
      (req.maxTokensField === "auto" && /^(?:o1|o3|o4|gpt-5)/i.test(req.model));
    if (useCompletionTokensField) {
      body.max_completion_tokens = req.maxTokens;
    } else {
      body.max_tokens = req.maxTokens;
    }
  }
  if (req.temperature !== undefined) body.temperature = req.temperature;
  if (req.topP !== undefined) body.top_p = req.topP;
  if (req.seed !== undefined) body.seed = req.seed;
  if (req.stop && req.stop.length > 0) body.stop = req.stop;
  if (req.frequencyPenalty !== undefined) {
    body.frequency_penalty = req.frequencyPenalty;
  }
  if (req.presencePenalty !== undefined) {
    body.presence_penalty = req.presencePenalty;
  }
  if (req.n !== undefined) body.n = req.n;
  if (req.serviceTier) body.service_tier = req.serviceTier;
  if (req.logprobs) {
    body.logprobs = true;
    body.top_logprobs = req.topLogprobs ?? 5;
  }
  if (req.tools && req.tools.length > 0) {
    if (req.toolChoice) {
      body.tool_choice =
        typeof req.toolChoice === "string"
          ? req.toolChoice
          : { type: "function", function: { name: req.toolChoice.name } };
    }
    if (req.parallelToolCalls !== undefined) {
      body.parallel_tool_calls = req.parallelToolCalls;
    }
    body.tools = req.tools.map((t) => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
        ...(t.strict !== undefined ? { strict: t.strict } : {}),
      },
    }));
  }
  if (req.builtInTools?.some((t) => t.type === "web_search")) {
    body.web_search_options = {};
  }
  if (req.responseJsonSchema) {
    body.response_format = {
      type: "json_schema",
      json_schema: {
        name: req.responseJsonSchema.name,
        strict: true,
        schema: req.responseJsonSchema.schema,
      },
    };
  }
  if (
    req.thinking?.enabled &&
    req.thinking.effort &&
    req.thinking.effort !== "none"
  ) {
    body.reasoning_effort = req.thinking.effort;
  } else if (req.thinking?.enabled === false) {
    body.reasoning_effort = "none";
  }
  if (req.promptCacheKey) {
    body.prompt_cache_key = req.promptCacheKey;
  }
  if (req.extraBody) {
    Object.assign(body, req.extraBody);
  }

  return { url, headers, body };
}

export function parseChatUsage(
  raw: Record<string, unknown> | undefined,
): UsageMetrics {
  if (!raw) return {};
  const promptDetails = asRecord(raw.prompt_tokens_details);
  const completionDetails = asRecord(raw.completion_tokens_details);
  return {
    inputTokens:
      typeof raw.prompt_tokens === "number" ? raw.prompt_tokens : undefined,
    outputTokens:
      typeof raw.completion_tokens === "number"
        ? raw.completion_tokens
        : undefined,
    reasoningTokens:
      typeof completionDetails?.reasoning_tokens === "number"
        ? completionDetails.reasoning_tokens
        : undefined,
    cacheReadInputTokens:
      typeof promptDetails?.cached_tokens === "number"
        ? promptDetails.cached_tokens
        : undefined,
    totalTokens:
      typeof raw.total_tokens === "number" ? raw.total_tokens : undefined,
  };
}

function parseToolCalls(rawCalls: unknown): NormalizedToolCall[] {
  if (!Array.isArray(rawCalls)) return [];
  return rawCalls.map((item, idx) => {
    const obj = asRecord(item) ?? {};
    const fn = asRecord(obj.function) ?? {};
    const argsRaw =
      typeof fn.arguments === "string"
        ? fn.arguments
        : JSON.stringify(fn.arguments ?? {});
    const { parsed, jsonValid } = parseToolArguments(argsRaw);
    return {
      id: typeof obj.id === "string" ? obj.id : `call_${idx}`,
      ...(typeof obj.id !== "string" ? { missingCallId: true } : {}),
      name: typeof fn.name === "string" ? fn.name : "",
      argumentsRaw: argsRaw,
      ...(typeof obj.thought_signature === "string"
        ? { thoughtSignature: obj.thought_signature }
        : {}),
      argumentsParsed: parsed,
      jsonValid,
    };
  });
}

function parseLogprobs(raw: unknown): TokenLogprobEntry[] | undefined {
  const obj = asRecord(raw);
  if (!obj || !Array.isArray(obj.content)) return undefined;
  const entries: TokenLogprobEntry[] = [];
  for (const item of obj.content) {
    const entry = asRecord(item);
    if (
      !entry ||
      typeof entry.token !== "string" ||
      typeof entry.logprob !== "number"
    ) {
      continue;
    }
    const topLogprobs = Array.isArray(entry.top_logprobs)
      ? entry.top_logprobs.flatMap((t) => {
          const rec = asRecord(t);
          return rec &&
            typeof rec.token === "string" &&
            typeof rec.logprob === "number"
            ? [{ token: rec.token, logprob: rec.logprob }]
            : [];
        })
      : undefined;
    entries.push({
      token: entry.token,
      logprob: entry.logprob,
      topLogprobs,
    });
  }
  return entries;
}

function parseChatAnnotations(raw: unknown): NormalizedCitation[] {
  if (!Array.isArray(raw)) return [];
  const citations: NormalizedCitation[] = [];
  for (const item of raw) {
    const obj = asRecord(item);
    if (!obj) continue;
    const urlCite = asRecord(obj.url_citation) ?? obj;
    const url = typeof urlCite.url === "string" ? urlCite.url : undefined;
    const title = typeof urlCite.title === "string" ? urlCite.title : undefined;
    if (url || title) citations.push({ url, title });
  }
  return citations;
}

function chatText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((item) => {
      const part = asRecord(item);
      return typeof part?.text === "string" &&
        (!part.type || part.type === "text" || part.type === "output_text")
        ? part.text
        : "";
    })
    .join("");
}

export function parseOpenAiChatJson(
  statusCode: number,
  rawBodyText: string,
  headers: Record<string, string>,
  timings: RawTimings,
): NormalizedResponse {
  const parsed = parseJsonObject(rawBodyText);
  if (!parsed) {
    return buildErrorResponse({
      protocol: "openai-chat",
      statusCode,
      errorBody: rawBodyText,
      rawBodyText,
      headers,
      timings,
    });
  }

  if (!isHttpSuccess(statusCode) || isProtocolError(parsed)) {
    return buildErrorResponse({
      protocol: "openai-chat",
      statusCode,
      errorBody: parsed.error ?? parsed,
      rawBodyText,
      headers,
      timings,
    });
  }

  const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
  const first = primaryCandidate(choices) ?? {};
  const message = asRecord(first.message) ?? {};
  const text = chatText(message.content);
  const refusal =
    typeof message.refusal === "string" && message.refusal
      ? message.refusal
      : undefined;
  const thinkingText =
    typeof message.reasoning_content === "string"
      ? message.reasoning_content
      : typeof message.reasoning === "string"
        ? message.reasoning
        : undefined;
  const rawFinish =
    typeof first.finish_reason === "string" ? first.finish_reason : undefined;
  const citations = parseChatAnnotations(message.annotations);

  return {
    protocol: "openai-chat",
    statusCode,
    ok: true,
    responseId: typeof parsed.id === "string" ? parsed.id : undefined,
    echoedModel: typeof parsed.model === "string" ? parsed.model : undefined,
    systemFingerprint:
      typeof parsed.system_fingerprint === "string"
        ? parsed.system_fingerprint
        : undefined,
    text,
    refusal,
    thinkingText,
    toolCalls: parseToolCalls(message.tool_calls),
    ...(citations.length > 0 ? { citations } : {}),
    finishReason: refusal ? "content_filter" : mapFinishReason(rawFinish),
    rawFinishReason: rawFinish,
    usage: parseChatUsage(asRecord(parsed.usage)),
    logprobs: parseLogprobs(first.logprobs),
    rawBodyText,
    headers,
    ttftMs: timings.ttftMs,
    totalMs: timings.totalMs,
    aborted: false,
  };
}

export function parseOpenAiChatSse(params: {
  statusCode: number;
  frames: SseFrameInput[];
  utf8Corrupted: boolean;
  invalidJsonFrames: number;
  hasDoneSentinel: boolean;
  abortedEarly: boolean;
  rawBodyText: string;
  headers: Record<string, string>;
  ttftMs?: number;
  totalMs: number;
}): NormalizedResponse {
  let responseId: string | undefined;
  let echoedModel: string | undefined;
  let systemFingerprint: string | undefined;
  let rawFinish: string | undefined;
  const textParts: string[] = [];
  const refusalParts: string[] = [];
  const thinkingParts: string[] = [];
  const logprobs: TokenLogprobEntry[] = [];
  const citations: NormalizedCitation[] = [];
  const toolAcc = new Map<
    number,
    { id: string; name: string; args: string; thoughtSignature?: string }
  >();
  const violations: string[] = [];
  const accounting = createStreamAccounting("chat", violations);
  let embeddedError: unknown;
  let done = false;

  for (const frame of params.frames) {
    const { payload: chunk, error } = readSseFrame(frame, violations);
    if (error) embeddedError = error;
    if (frame.isComment) continue;
    if (done) {
      violations.push("Received data after [DONE]");
      continue;
    }
    if (frame.data.trim() === "[DONE]") done = true;
    if (!chunk) continue;
    if (!responseId && typeof chunk.id === "string") responseId = chunk.id;
    if (!echoedModel && typeof chunk.model === "string") {
      echoedModel = chunk.model;
    }
    if (!systemFingerprint && typeof chunk.system_fingerprint === "string") {
      systemFingerprint = chunk.system_fingerprint;
    }
    const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
    accounting.candidates(choices);
    if (chunk.usage != null) {
      const usageRec = asRecord(chunk.usage);
      if (!usageRec) {
        violations.push("Invalid Chat usage metadata");
      } else {
        accounting.record(parseChatUsage(usageRec));
      }
    }
    const first = primaryCandidate(choices);
    if (!first) continue;
    if (typeof first.finish_reason === "string") {
      rawFinish = first.finish_reason;
    }
    const delta = asRecord(first.delta);
    if (delta) {
      const text = chatText(delta.content);
      if (text) textParts.push(text);
      if (typeof delta.refusal === "string" && delta.refusal.length > 0) {
        refusalParts.push(delta.refusal);
      }
      if (
        typeof delta.reasoning_content === "string" &&
        delta.reasoning_content.length > 0
      ) {
        thinkingParts.push(delta.reasoning_content);
      } else if (
        typeof delta.reasoning === "string" &&
        delta.reasoning.length > 0
      ) {
        thinkingParts.push(delta.reasoning);
      }
      if (Array.isArray(delta.annotations)) {
        citations.push(...parseChatAnnotations(delta.annotations));
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const item of delta.tool_calls) {
          const rawTc = asRecord(item);
          if (!rawTc) continue;
          const idx = typeof rawTc.index === "number" ? rawTc.index : 0;
          const existing = toolAcc.get(idx) ?? { id: "", name: "", args: "" };
          if (
            typeof rawTc.thought_signature === "string" &&
            rawTc.thought_signature
          ) {
            if (
              existing.thoughtSignature &&
              existing.thoughtSignature !== rawTc.thought_signature
            ) {
              violations.push("Conflicting tool thought signatures");
            } else {
              existing.thoughtSignature = rawTc.thought_signature;
            }
          }
          if (typeof rawTc.id === "string" && rawTc.id) existing.id = rawTc.id;
          const fn = asRecord(rawTc.function);
          if (typeof fn?.name === "string") existing.name += fn.name;
          if (typeof fn?.arguments === "string") existing.args += fn.arguments;
          toolAcc.set(idx, existing);
        }
      }
    }
    const chunkLogprobs = parseLogprobs(first.logprobs);
    if (chunkLogprobs) logprobs.push(...chunkLogprobs);
  }

  const toolCalls: NormalizedToolCall[] = Array.from(toolAcc.entries())
    .sort(([a], [b]) => a - b)
    .map(([idx, tc]) => {
      const { parsed, jsonValid } = parseToolArguments(tc.args);
      return {
        id: tc.id || `call_${idx}`,
        ...(!tc.id ? { missingCallId: true } : {}),
        name: tc.name,
        argumentsRaw: tc.args,
        ...(tc.thoughtSignature
          ? { thoughtSignature: tc.thoughtSignature }
          : {}),
        argumentsParsed: parsed,
        jsonValid,
      };
    });

  const usage = accounting.finish(params.abortedEarly);
  const refusal = refusalParts.join("") || undefined;
  const toolCallJsonBroken = toolCalls.some((tc) => !tc.jsonValid);
  if (!params.abortedEarly && !params.hasDoneSentinel) {
    violations.push("Missing SSE terminal sentinel data: [DONE]");
  }
  if (
    !params.abortedEarly &&
    textParts.length === 0 &&
    !refusal &&
    thinkingParts.length === 0 &&
    toolCalls.length === 0 &&
    !rawFinish
  ) {
    violations.push("Empty OpenAI Chat SSE stream with no finish_reason");
  }

  const streamValidation = finalizeSseViolations({
    violations,
    frameCount: params.frames.length,
    hasEndMarker: params.hasDoneSentinel,
    utf8Corrupted: params.utf8Corrupted,
    invalidJsonFrames: params.invalidJsonFrames,
    toolCallJsonBroken,
    abortedEarly: params.abortedEarly,
    utf8Message:
      "Corrupted UTF-8 replacement character detected across SSE chunks",
    toolJsonMessage:
      "Assembled streaming tool_calls arguments contain invalid JSON",
  });

  return {
    protocol: "openai-chat",
    statusCode: params.statusCode,
    ok: isHttpSuccess(params.statusCode) && !embeddedError,
    responseId,
    echoedModel,
    systemFingerprint,
    text: textParts.join(""),
    refusal,
    thinkingText: thinkingParts.length > 0 ? thinkingParts.join("") : undefined,
    toolCalls,
    ...(citations.length > 0 ? { citations } : {}),
    finishReason: refusal ? "content_filter" : mapFinishReason(rawFinish),
    rawFinishReason: rawFinish,
    usage,
    logprobs: logprobs.length > 0 ? logprobs : undefined,
    errorBody: embeddedError,
    streamValidation,
    rawBodyText: params.rawBodyText,
    headers: params.headers,
    ttftMs: params.ttftMs,
    totalMs: params.totalMs,
    aborted: params.abortedEarly,
  };
}

function classifyChatStreamFrame(
  frame: { readonly data: string; readonly isComment?: boolean },
  parsedPayload?: Record<string, unknown>,
): StreamFrameClassification {
  if (frame.isComment) return EMPTY_STREAM_FRAME_CLASSIFICATION;
  const obj = parsedPayload ?? parseJsonObject(frame.data.trim());
  if (!obj) return EMPTY_STREAM_FRAME_CLASSIFICATION;
  const choice = primaryCandidate(obj.choices);
  const delta = asRecord(choice?.delta);
  if (!delta) return EMPTY_STREAM_FRAME_CLASSIFICATION;
  const reasoning =
    typeof delta.reasoning_content === "string"
      ? delta.reasoning_content
      : typeof delta.reasoning === "string"
        ? delta.reasoning
        : "";
  const visibleChars =
    chatText(delta.content).length +
    (typeof delta.refusal === "string" ? delta.refusal.length : 0);
  const toolCalls = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
  const hasTool = toolCalls.length > 0;
  let toolArgChars = 0;
  for (const tc of toolCalls) {
    const fn = asRecord(asRecord(tc)?.function);
    if (typeof fn?.arguments === "string") {
      toolArgChars += fn.arguments.length;
    }
  }
  const hasReasoning = reasoning.length > 0;
  const visibleCount = visibleChars + toolArgChars;
  const hasVisible = visibleChars > 0 || hasTool;
  return {
    hasReasoning,
    hasVisible,
    outputChars: reasoning.length + visibleCount,
    ...(hasReasoning && hasVisible ? { visibleChars: visibleCount } : {}),
  };
}

function parseChatWireUsage(
  payload: Record<string, unknown>,
): UsageMetrics | null {
  const raw = asRecord(payload.usage);
  if (!raw) return null;
  if (
    ("input_tokens" in raw || "output_tokens" in raw) &&
    !("prompt_tokens" in raw || "completion_tokens" in raw)
  ) {
    return null;
  }
  const parsed = parseChatUsage(raw);
  return hasAnyUsageField(parsed) ? parsed : null;
}

function capChatOutputTokens(
  body: Record<string, unknown>,
  limit: number,
): Record<string, unknown> | "conflict" {
  if ("max_completion_tokens" in body && "max_tokens" in body) {
    return "conflict";
  }
  const field =
    "max_completion_tokens" in body ? "max_completion_tokens" : "max_tokens";
  const cap = computeCappedTokenLimit(body[field], limit);
  if (cap === "conflict") return "conflict";
  return { ...body, [field]: cap };
}

export const openAiChatAdapter: ProtocolAdapter = {
  id: "openai-chat",
  defaultAuthScheme: "bearer",
  buildRequest: buildOpenAiChatRequest,
  parseJson: parseOpenAiChatJson,
  parseSse: (input: SseParseInput) =>
    parseOpenAiChatSse({
      ...input,
      hasDoneSentinel: Boolean(input.hasDoneSentinel),
    }),
  classifyStreamFrame: classifyChatStreamFrame,
  parseWireUsage: parseChatWireUsage,
  isCacheExclusiveUsage: (usage) => isCacheExclusiveUsage(usage, "openai-chat"),
  estimateFramingTokens: (input) =>
    computeFramingTokens(input, { perMessageOverhead: 4, wrapperPerTool: 14 }),
  estimateMultimodalTokens: computeOpenAiMultimodalTokens,
  matchesRequestPath: (pathname) => pathname.endsWith("/chat/completions"),
  capOutputTokens: capChatOutputTokens,
};

import type { UsageMetrics } from "@llmcheck/spec";
import { joinGeminiUrl } from "@llmcheck/wire-proxy";
import { parseJsonObject } from "../json.ts";
import type {
  NormalizedCitation,
  NormalizedContentPart,
  NormalizedMessage,
  NormalizedRequest,
  NormalizedResponse,
  NormalizedServerToolUse,
  NormalizedToolCall,
  TokenLogprobEntry,
} from "../types.ts";
import { isCacheExclusiveUsage } from "../usage/accounting.ts";
import type {
  BuiltHttpRequest,
  MultimodalTokenBreakdown,
  MultimodalTokenInput,
  ProtocolAdapter,
  RawTimings,
  SseFrameInput,
  SseParseInput,
  StreamFrameClassification,
} from "./adapter.ts";
import {
  asRecord,
  buildAuthHeaders,
  buildErrorResponse,
  computeCappedTokenLimit,
  computeFramingTokens,
  EMPTY_STREAM_FRAME_CLASSIFICATION,
  finalizeSseViolations,
  hasAnyUsageField,
} from "./helpers.ts";
import { readSseFrame } from "./sse-frame.ts";
import { createStreamAccounting } from "./stream-accounting.ts";

function buildGeminiUrl(
  baseUrl: string,
  model: string,
  stream: boolean,
  apiKey: string,
  useQueryKey: boolean,
): string {
  const bareModel = model.replace(/^models\//, "");
  const action = stream ? "streamGenerateContent" : "generateContent";
  const params = new URLSearchParams();
  if (stream) params.set("alt", "sse");
  if (useQueryKey) params.set("key", apiKey);
  const qs = params.toString();
  return joinGeminiUrl(
    baseUrl,
    `/models/${encodeURIComponent(bareModel)}:${action}`,
    qs ? `?${qs}` : "",
  );
}

function mapFinishReason(raw?: string): NormalizedResponse["finishReason"] {
  switch (raw) {
    case "STOP":
      return "stop";
    case "MAX_TOKENS":
      return "length";
    case "SAFETY":
    case "RECITATION":
    case "PROHIBITED_CONTENT":
      return "content_filter";
    default:
      return raw ? "unknown" : undefined;
  }
}

function serializeParts(
  msg: NormalizedMessage,
  nativeIds: Set<string>,
): unknown[] {
  if (msg.role === "assistant" && msg.geminiParts?.length) {
    return msg.geminiParts;
  }
  const signature = msg.toolCalls?.some(
    (call) => call.thoughtSignature === msg.thinkingSignature,
  )
    ? undefined
    : msg.thinkingSignature;
  const parts: unknown[] = [];

  if (msg.role === "tool") {
    const responseObj: Record<string, unknown> =
      typeof msg.content === "string"
        ? (parseJsonObject(msg.content) ?? { result: msg.content })
        : { result: msg.content };
    return [
      {
        functionResponse: {
          ...(msg.toolCallId && nativeIds.has(msg.toolCallId)
            ? { id: msg.toolCallId }
            : {}),
          name: msg.toolName ?? "tool",
          response: responseObj,
        },
      },
    ];
  }

  if (msg.role === "assistant" && msg.thinkingText) {
    parts.push({
      thought: true,
      text: msg.thinkingText ?? "",
      ...(signature ? { thoughtSignature: signature } : {}),
    });
  }

  if (typeof msg.content === "string") {
    if (msg.content.length > 0) {
      parts.push({
        text: msg.content,
        ...(msg.role === "assistant" && signature && !msg.thinkingText
          ? { thoughtSignature: signature }
          : {}),
      });
    }
  } else {
    for (const part of msg.content as NormalizedContentPart[]) {
      if (part.type === "text") {
        parts.push({ text: part.text ?? "" });
      } else if (
        part.type === "image_base64" ||
        part.type === "audio_base64" ||
        part.type === "document_base64" ||
        part.type === "video_base64"
      ) {
        const defaultMime =
          part.type === "image_base64"
            ? "image/png"
            : part.type === "audio_base64"
              ? "audio/wav"
              : part.type === "document_base64"
                ? "application/pdf"
                : "video/mp4";
        parts.push({
          inlineData: {
            mimeType: part.mimeType ?? defaultMime,
            data: part.data ?? "",
          },
        });
      } else if (part.type === "image_url") {
        parts.push({
          fileData: {
            mimeType: part.mimeType ?? "image/png",
            fileUri: part.url ?? "",
          },
        });
      }
    }
  }

  if (msg.role === "assistant" && msg.toolCalls && msg.toolCalls.length > 0) {
    for (const tc of msg.toolCalls) {
      parts.push({
        functionCall: {
          ...(!tc.syntheticId && tc.id ? { id: tc.id } : {}),
          name: tc.name,
          args: tc.argumentsParsed ?? {},
        },
        ...(tc.thoughtSignature
          ? { thoughtSignature: tc.thoughtSignature }
          : {}),
      });
    }
  }

  return parts.length > 0 ? parts : [{ text: "" }];
}

export function buildGeminiGenerateRequest(
  baseUrl: string,
  apiKey: string,
  req: NormalizedRequest,
): BuiltHttpRequest {
  const useQueryKey = req.authScheme === "query-key";
  const url = buildGeminiUrl(
    baseUrl,
    req.model,
    Boolean(req.stream),
    apiKey,
    useQueryKey,
  );
  const headers = buildAuthHeaders(apiKey, req.authScheme, "x-goog-api-key", {
    "content-type": "application/json",
    ...(req.headers ?? {}),
  });

  const generationConfig: Record<string, unknown> = {};
  if (req.maxTokens !== undefined) {
    generationConfig.maxOutputTokens = req.maxTokens;
  }
  if (req.temperature !== undefined) {
    generationConfig.temperature = req.temperature;
  }
  if (req.topP !== undefined) generationConfig.topP = req.topP;
  if (req.stop && req.stop.length > 0) {
    generationConfig.stopSequences = req.stop;
  }
  if (req.seed !== undefined) generationConfig.seed = req.seed;
  if (req.n !== undefined) generationConfig.candidateCount = req.n;
  if (req.frequencyPenalty !== undefined) {
    generationConfig.frequencyPenalty = req.frequencyPenalty;
  }
  if (req.presencePenalty !== undefined) {
    generationConfig.presencePenalty = req.presencePenalty;
  }
  if (req.logprobs) {
    generationConfig.responseLogprobs = true;
    generationConfig.logprobs = req.topLogprobs ?? 5;
  }
  if (req.responseJsonSchema) {
    generationConfig.responseMimeType = "application/json";
    generationConfig.responseSchema = req.responseJsonSchema.schema;
  }
  if (req.thinking?.enabled) {
    generationConfig.thinkingConfig = {
      thinkingBudget: req.thinking.budgetTokens ?? 2048,
      includeThoughts: req.thinking.includeThoughts ?? true,
    };
  } else if (req.thinking?.enabled === false) {
    generationConfig.thinkingConfig = {
      thinkingBudget: 0,
      includeThoughts: false,
    };
  }

  // Merge consecutive role="tool" messages into a single Gemini "user" turn with multiple functionResponse parts
  const contents: Array<{ role: string; parts: unknown[] }> = [];
  const nativeIds = new Set<string>();
  for (const m of req.messages) {
    if (m.role === "assistant") {
      nativeIds.clear();
      for (const call of m.toolCalls ?? []) {
        if (!call.syntheticId) nativeIds.add(call.id);
      }
    }
    const role = m.role === "assistant" ? "model" : "user";
    const parts = serializeParts(m, nativeIds);
    const prev = contents[contents.length - 1];
    if (m.role === "tool" && prev && prev.role === "user") {
      prev.parts.push(...parts);
    } else {
      contents.push({ role, parts });
    }
  }

  const body: Record<string, unknown> = {
    contents,
    ...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {}),
  };

  if (req.system) {
    body.systemInstruction = { parts: [{ text: req.system }] };
  }
  const geminiTools: unknown[] = [];
  if (req.tools && req.tools.length > 0) {
    geminiTools.push({
      functionDeclarations: req.tools.map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      })),
    });
    if (req.toolChoice) {
      body.toolConfig = {
        functionCallingConfig:
          req.toolChoice === "required"
            ? { mode: "ANY" }
            : typeof req.toolChoice === "string"
              ? { mode: req.toolChoice.toUpperCase() }
              : { mode: "ANY", allowedFunctionNames: [req.toolChoice.name] },
      };
    }
  }
  if (req.builtInTools && req.builtInTools.length > 0) {
    for (const bt of req.builtInTools) {
      if (bt.type === "web_search") {
        geminiTools.push({ googleSearch: {} });
      } else if (bt.type === "code_execution") {
        geminiTools.push({ codeExecution: {} });
      }
    }
  }
  if (geminiTools.length > 0) body.tools = geminiTools;
  if (req.extraBody) {
    const config = asRecord(req.extraBody.generationConfig);
    Object.assign(body, req.extraBody);
    if (config) {
      body.generationConfig = { ...generationConfig, ...config };
    }
  }

  return { url, headers, body };
}

export function parseGeminiUsage(
  raw: Record<string, unknown> | undefined,
): UsageMetrics {
  if (!raw) return {};
  return {
    inputTokens:
      typeof raw.promptTokenCount === "number"
        ? raw.promptTokenCount
        : undefined,
    outputTokens:
      typeof raw.candidatesTokenCount === "number"
        ? raw.candidatesTokenCount
        : undefined,
    reasoningTokens:
      typeof raw.thoughtsTokenCount === "number"
        ? raw.thoughtsTokenCount
        : undefined,
    cacheReadInputTokens:
      typeof raw.cachedContentTokenCount === "number"
        ? raw.cachedContentTokenCount
        : undefined,
    totalTokens:
      typeof raw.totalTokenCount === "number" ? raw.totalTokenCount : undefined,
  };
}

interface CandidateAccumulator {
  geminiParts: Record<string, unknown>[];
  textParts: string[];
  thinkingParts: string[];
  toolCalls: NormalizedToolCall[];
  serverToolUses: NormalizedServerToolUse[];
  citations: NormalizedCitation[];
  logprobs: TokenLogprobEntry[];
  thoughtSignature?: string;
  rawFinish?: string;
  echoedModel?: string;
  responseId?: string;
}

function extractCandidateParts(
  payload: Record<string, unknown>,
  acc: CandidateAccumulator,
): void {
  if (typeof payload.modelVersion === "string") {
    acc.echoedModel = payload.modelVersion;
  }
  if (typeof payload.responseId === "string") {
    acc.responseId = payload.responseId;
  }
  const candidates = Array.isArray(payload.candidates)
    ? payload.candidates
    : [];
  const first = asRecord(candidates[0]);
  if (!first) return;
  if (typeof first.finishReason === "string") {
    acc.rawFinish = first.finishReason;
  }
  const grounding = asRecord(first.groundingMetadata);
  if (
    Array.isArray(grounding?.webSearchQueries) &&
    grounding.webSearchQueries.length > 0
  ) {
    acc.serverToolUses.push({ type: "web_search", name: "googleSearch" });
  }
  if (Array.isArray(grounding?.groundingChunks)) {
    for (const chunk of grounding.groundingChunks) {
      const web = asRecord(asRecord(chunk)?.web);
      if (
        web &&
        (typeof web.uri === "string" || typeof web.title === "string")
      ) {
        acc.citations.push({
          url: typeof web.uri === "string" ? web.uri : undefined,
          title: typeof web.title === "string" ? web.title : undefined,
        });
      }
    }
  }
  const lpResult = asRecord(first.logprobsResult);
  if (Array.isArray(lpResult?.chosenCandidates)) {
    const topGroups = Array.isArray(lpResult.topCandidates)
      ? lpResult.topCandidates
      : [];
    for (let i = 0; i < lpResult.chosenCandidates.length; i++) {
      const c = asRecord(lpResult.chosenCandidates[i]);
      if (
        !c ||
        typeof c.token !== "string" ||
        typeof c.logProbability !== "number"
      ) {
        continue;
      }
      const group = asRecord(topGroups[i]);
      const rawTopList = Array.isArray(group?.candidates)
        ? group.candidates
        : [];
      const topLogprobs: Array<{ token: string; logprob: number }> = [];
      for (const t of rawTopList) {
        const tc = asRecord(t);
        if (
          tc &&
          typeof tc.token === "string" &&
          typeof tc.logProbability === "number"
        ) {
          topLogprobs.push({ token: tc.token, logprob: tc.logProbability });
        }
      }
      acc.logprobs.push({
        token: c.token,
        logprob: c.logProbability,
        ...(topLogprobs.length > 0 ? { topLogprobs } : {}),
      });
    }
  }
  const content = asRecord(first.content);
  if (!Array.isArray(content?.parts)) return;

  for (const rawPart of content.parts) {
    const part = asRecord(rawPart);
    if (!part) continue;
    acc.geminiParts.push(part);
    const sig =
      typeof part.thoughtSignature === "string"
        ? part.thoughtSignature
        : typeof part.thought_signature === "string"
          ? part.thought_signature
          : undefined;
    if (sig && sig.length > 0) acc.thoughtSignature = sig;

    if (part.thought === true && typeof part.text === "string") {
      acc.thinkingParts.push(part.text);
    } else if (typeof part.text === "string") {
      acc.textParts.push(part.text);
    }

    if (asRecord(part.executableCode)) {
      acc.serverToolUses.push({
        type: "code_execution",
        name: "codeExecution",
      });
    }

    const fc = asRecord(part.functionCall);
    if (fc) {
      const argsObj = fc.args === undefined ? {} : asRecord(fc.args);
      const nativeId =
        typeof fc.id === "string" && fc.id.length ? fc.id : undefined;
      acc.toolCalls.push({
        id: nativeId ?? `gemini_fc_${acc.toolCalls.length}`,
        syntheticId: !nativeId,
        name: typeof fc.name === "string" ? fc.name : "",
        argumentsRaw: JSON.stringify(fc.args ?? {}),
        argumentsParsed: argsObj,
        jsonValid: argsObj !== undefined,
        thoughtSignature: sig,
      });
    }
  }
}

export function parseGeminiGenerateJson(
  statusCode: number,
  rawBodyText: string,
  headers: Record<string, string>,
  timings: RawTimings,
): NormalizedResponse {
  const parsed = parseJsonObject(rawBodyText);
  if (!parsed) {
    return buildErrorResponse({
      protocol: "gemini-generate",
      statusCode,
      errorBody: rawBodyText,
      rawBodyText,
      headers,
      timings,
    });
  }

  if (statusCode >= 400 || parsed.error) {
    return buildErrorResponse({
      protocol: "gemini-generate",
      statusCode,
      errorBody: parsed.error ?? parsed,
      rawBodyText,
      headers,
      timings,
    });
  }

  const acc: CandidateAccumulator = {
    geminiParts: [],
    textParts: [],
    thinkingParts: [],
    toolCalls: [],
    serverToolUses: [],
    citations: [],
    logprobs: [],
  };
  extractCandidateParts(parsed, acc);

  return {
    protocol: "gemini-generate",
    statusCode,
    ok: true,
    responseId: acc.responseId,
    echoedModel: acc.echoedModel,
    text: acc.textParts.join(""),
    thinkingText:
      acc.thinkingParts.length > 0 ? acc.thinkingParts.join("") : undefined,
    thinkingSignature: acc.thoughtSignature,
    geminiParts: acc.geminiParts,
    toolCalls: acc.toolCalls,
    ...(acc.serverToolUses.length > 0
      ? { serverToolUses: acc.serverToolUses }
      : {}),
    ...(acc.citations.length > 0 ? { citations: acc.citations } : {}),
    ...(acc.logprobs.length > 0 ? { logprobs: acc.logprobs } : {}),
    finishReason:
      acc.toolCalls.length > 0 && acc.rawFinish === "STOP"
        ? "tool_calls"
        : mapFinishReason(acc.rawFinish),
    rawFinishReason: acc.rawFinish,
    usage: parseGeminiUsage(asRecord(parsed.usageMetadata)),
    rawBodyText,
    headers,
    ttftMs: timings.ttftMs,
    totalMs: timings.totalMs,
    aborted: false,
  };
}

export function parseGeminiGenerateSse(params: {
  statusCode: number;
  frames: SseFrameInput[];
  utf8Corrupted: boolean;
  invalidJsonFrames: number;
  abortedEarly: boolean;
  rawBodyText: string;
  headers: Record<string, string>;
  ttftMs?: number;
  totalMs: number;
}): NormalizedResponse {
  const acc: CandidateAccumulator = {
    geminiParts: [],
    textParts: [],
    thinkingParts: [],
    toolCalls: [],
    serverToolUses: [],
    citations: [],
    logprobs: [],
  };
  const violations: string[] = [];
  const accounting = createStreamAccounting("gemini", violations);
  let embeddedError: unknown;

  for (const frame of params.frames) {
    const { payload: chunk, error } = readSseFrame(frame, violations);
    if (error) embeddedError = error;
    if (!chunk) continue;
    accounting.candidates(chunk.candidates);
    if (chunk.usageMetadata != null) {
      const counts = asRecord(chunk.usageMetadata);
      if (!counts) {
        violations.push("Invalid Gemini usage metadata");
      } else {
        accounting.record(
          parseGeminiUsage(counts),
          counts.toolUsePromptTokenCount,
        );
      }
    }
    extractCandidateParts(chunk, acc);
  }

  const usage = accounting.finish();
  if (!params.abortedEarly && !acc.rawFinish) {
    violations.push("Missing finishReason in Gemini SSE stream");
  }
  const toolCallJsonBroken = acc.toolCalls.some((tc) => !tc.jsonValid);
  const streamValidation = finalizeSseViolations({
    violations,
    frameCount: params.frames.length,
    hasEndMarker: Boolean(acc.rawFinish),
    utf8Corrupted: params.utf8Corrupted,
    invalidJsonFrames: params.invalidJsonFrames,
    toolCallJsonBroken,
    abortedEarly: params.abortedEarly,
    utf8Message: "Corrupted UTF-8 sequence in Gemini SSE stream",
    toolJsonMessage: "One or more Gemini functionCall arguments are invalid",
  });

  return {
    protocol: "gemini-generate",
    statusCode: params.statusCode,
    ok: params.statusCode < 400 && !embeddedError,
    responseId: acc.responseId,
    echoedModel: acc.echoedModel,
    text: acc.textParts.join(""),
    thinkingText:
      acc.thinkingParts.length > 0 ? acc.thinkingParts.join("") : undefined,
    thinkingSignature: acc.thoughtSignature,
    geminiParts: acc.geminiParts,
    toolCalls: acc.toolCalls,
    ...(acc.serverToolUses.length > 0
      ? { serverToolUses: acc.serverToolUses }
      : {}),
    ...(acc.citations.length > 0 ? { citations: acc.citations } : {}),
    ...(acc.logprobs.length > 0 ? { logprobs: acc.logprobs } : {}),
    finishReason:
      acc.toolCalls.length > 0 && acc.rawFinish === "STOP"
        ? "tool_calls"
        : mapFinishReason(acc.rawFinish),
    rawFinishReason: acc.rawFinish,
    usage,
    errorBody: embeddedError,
    streamValidation,
    rawBodyText: params.rawBodyText,
    headers: params.headers,
    ttftMs: params.ttftMs,
    totalMs: params.totalMs,
    aborted: params.abortedEarly,
  };
}

function classifyGeminiStreamFrame(
  frame: { readonly data: string; readonly isComment?: boolean },
  parsedPayload?: Record<string, unknown>,
): StreamFrameClassification {
  if (frame.isComment) return EMPTY_STREAM_FRAME_CLASSIFICATION;
  const obj = parsedPayload ?? parseJsonObject(frame.data.trim());
  if (!obj) return EMPTY_STREAM_FRAME_CLASSIFICATION;
  const cand = Array.isArray(obj.candidates)
    ? asRecord(obj.candidates[0])
    : undefined;
  const contentObj = asRecord(cand?.content);
  const parts = Array.isArray(contentObj?.parts) ? contentObj.parts : [];
  let hasReasoning = false;
  let hasVisible = false;
  let outputChars = 0;
  let visibleChars = 0;
  for (const rawPart of parts) {
    const part = asRecord(rawPart);
    if (!part) continue;
    if (
      part.thought === true &&
      typeof part.text === "string" &&
      part.text.length > 0
    ) {
      hasReasoning = true;
      outputChars += part.text.length;
    } else if (
      (typeof part.text === "string" && part.text.length > 0) ||
      part.functionCall
    ) {
      hasVisible = true;
      const len = typeof part.text === "string" ? part.text.length : 10;
      outputChars += len;
      visibleChars += len;
    }
  }
  return {
    hasReasoning,
    hasVisible,
    outputChars,
    ...(hasReasoning && hasVisible ? { visibleChars } : {}),
  };
}

function parseGeminiWireUsage(
  payload: Record<string, unknown>,
): UsageMetrics | null {
  const raw = asRecord(payload.usageMetadata);
  if (!raw) return null;
  const parsed = parseGeminiUsage(raw);
  return hasAnyUsageField(parsed) ? parsed : null;
}

function estimateGeminiMultimodalTokens(
  input: MultimodalTokenInput,
): MultimodalTokenBreakdown {
  let imageTokens = 0;
  for (const img of input.images ?? []) {
    const w = Math.max(1, img.width);
    const h = Math.max(1, img.height);
    if (w <= 384 && h <= 384) {
      imageTokens += 258;
    } else {
      imageTokens += Math.ceil(w / 768) * Math.ceil(h / 768) * 258;
    }
  }
  const pdfTokens = Math.max(0, input.pdfPages ?? 0) * 258;
  const audioTokens = Math.ceil(Math.max(0, input.audioDurationSec ?? 0) * 32);
  return {
    totalTokens: imageTokens + pdfTokens + audioTokens,
    breakdown: { images: imageTokens, pdf: pdfTokens, audio: audioTokens },
  };
}

function capGeminiOutputTokens(
  body: Record<string, unknown>,
  limit: number,
): Record<string, unknown> | "conflict" {
  if ("generationConfig" in body && "generation_config" in body) {
    return "conflict";
  }
  const configKey =
    "generation_config" in body ? "generation_config" : "generationConfig";
  const rawTarget =
    configKey in body && body[configKey] !== undefined ? body[configKey] : {};
  const target = asRecord(rawTarget);
  if (!target) return "conflict";
  if ("max_output_tokens" in target && "maxOutputTokens" in target) {
    return "conflict";
  }
  const field =
    "max_output_tokens" in target ? "max_output_tokens" : "maxOutputTokens";
  const cap = computeCappedTokenLimit(target[field], limit);
  if (cap === "conflict") return "conflict";
  return {
    ...body,
    [configKey]: { ...target, [field]: cap },
  };
}

export const geminiGenerateAdapter: ProtocolAdapter = {
  id: "gemini-generate",
  defaultAuthScheme: "x-goog-api-key",
  buildRequest: buildGeminiGenerateRequest,
  parseJson: parseGeminiGenerateJson,
  parseSse: (input: SseParseInput) => parseGeminiGenerateSse(input),
  classifyStreamFrame: classifyGeminiStreamFrame,
  parseWireUsage: parseGeminiWireUsage,
  isCacheExclusiveUsage: (usage) =>
    isCacheExclusiveUsage(usage, "gemini-generate"),
  estimateFramingTokens: (input) =>
    computeFramingTokens(input, { perMessageOverhead: 4, wrapperPerTool: 14 }),
  estimateMultimodalTokens: estimateGeminiMultimodalTokens,
  matchesRequestPath: (pathname) =>
    /:(?:streamGenerateContent|generateContent)$/.test(pathname),
  capOutputTokens: capGeminiOutputTokens,
};

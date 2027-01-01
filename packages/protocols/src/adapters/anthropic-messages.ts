import {
  isProtocolError,
  omitsSamplingTemperature,
  usesAdaptiveThinking,
  type UsageMetrics,
} from "@llmcheck/spec";
import { parseJsonObject, parseToolArguments } from "../json.ts";
import type {
  AnthropicThinkingReplayBlock,
  NormalizedCitation,
  NormalizedContentPart,
  NormalizedMessage,
  NormalizedRequest,
  NormalizedResponse,
  NormalizedServerToolUse,
  NormalizedToolCall,
} from "../types.ts";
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
  probeUrl,
  buildErrorResponse,
  computeCappedTokenLimit,
  computeFramingTokens,
  EMPTY_STREAM_FRAME_CLASSIFICATION,
  finalizeSseViolations,
  hasAnyUsageField,
  isHttpSuccess,
} from "./helpers.ts";
import { readSseFrame } from "./sse-frame.ts";

function mapStopReason(raw?: string): NormalizedResponse["finishReason"] {
  switch (raw) {
    case "end_turn":
    case "stop_sequence":
      return "stop";
    case "max_tokens":
      return "length";
    case "tool_use":
      return "tool_calls";
    case "refusal":
      return "content_filter";
    default:
      return raw ? "unknown" : undefined;
  }
}

function thinkingFields(blocks: AnthropicThinkingReplayBlock[]) {
  if (!blocks.length) return {};
  let thinkingText = "";
  let thinkingSignature: string | undefined;
  let redactedThinking: string | undefined;
  for (const block of blocks) {
    if (block.type === "redacted_thinking") {
      redactedThinking = block.data;
    } else {
      thinkingText += block.thinking;
      if (block.signature) thinkingSignature = block.signature;
    }
  }
  return {
    anthropicThinkingBlocks: blocks,
    thinkingText: thinkingText || undefined,
    thinkingSignature,
    redactedThinking,
  };
}

function serializeBlocks(msg: NormalizedMessage): unknown {
  const blocks: unknown[] = [];

  if (
    msg.role === "assistant" &&
    msg.anthropicThinkingBlocks &&
    msg.anthropicThinkingBlocks.length > 0
  ) {
    // The flat signature represents only the last signed block. Explicit
    // overrides of that field must leave earlier blocks intact.
    const native = msg.anthropicThinkingBlocks;
    const target =
      native.findLast((b) => b.type === "thinking" && b.signature) ??
      native.findLast((b) => b.type === "thinking");
    for (const tb of native) {
      if (tb.type === "thinking") {
        blocks.push({
          type: "thinking",
          thinking: tb.thinking,
          signature:
            tb === target
              ? (msg.thinkingSignature ?? tb.signature)
              : tb.signature,
        });
      } else {
        blocks.push({ type: "redacted_thinking", data: tb.data });
      }
    }
  } else {
    if (
      msg.role === "assistant" &&
      (msg.thinkingText || msg.thinkingSignature)
    ) {
      blocks.push({
        type: "thinking",
        thinking: msg.thinkingText ?? "",
        signature: msg.thinkingSignature ?? "",
      });
    }
    if (msg.role === "assistant" && msg.redactedThinking) {
      blocks.push({
        type: "redacted_thinking",
        data: msg.redactedThinking,
      });
    }
  }

  if (typeof msg.content === "string") {
    if (msg.role === "tool") {
      return [
        {
          type: "tool_result",
          tool_use_id: msg.toolCallId ?? "toolu_0",
          content: msg.content,
          ...(msg.toolIsError ? { is_error: true } : {}),
        },
      ];
    }
    if (msg.content.length > 0) {
      blocks.push({ type: "text", text: msg.content });
    }
  } else {
    for (const part of msg.content as NormalizedContentPart[]) {
      if (part.type === "text") {
        blocks.push({ type: "text", text: part.text ?? "" });
      } else if (part.type === "image_base64") {
        blocks.push({
          type: "image",
          source: {
            type: "base64",
            media_type: part.mimeType ?? "image/png",
            data: part.data ?? "",
          },
        });
      } else if (part.type === "image_url") {
        blocks.push({
          type: "image",
          source: { type: "url", url: part.url ?? "" },
        });
      } else if (part.type === "document_base64") {
        blocks.push({
          type: "document",
          source: {
            type: "base64",
            media_type: part.mimeType ?? "application/pdf",
            data: part.data ?? "",
          },
        });
      } else if (part.type === "thinking") {
        blocks.push({
          type: "thinking",
          thinking: part.text ?? "",
          signature: part.signature ?? "",
        });
      } else if (part.type === "redacted_thinking") {
        blocks.push({ type: "redacted_thinking", data: part.data ?? "" });
      }
    }
  }

  if (msg.role === "assistant" && msg.toolCalls && msg.toolCalls.length > 0) {
    for (const tc of msg.toolCalls) {
      blocks.push({
        type: "tool_use",
        id: tc.id,
        name: tc.name,
        input: tc.argumentsParsed ?? {},
      });
    }
  }

  return blocks.length > 0 ? blocks : [{ type: "text", text: "" }];
}

export function buildAnthropicMessagesRequest(
  baseUrl: string,
  apiKey: string,
  req: NormalizedRequest,
): BuiltHttpRequest {
  const url = probeUrl(
    { baseUrl, apiKey, authScheme: req.authScheme },
    "/v1/messages",
  );
  const headers = buildAuthHeaders(apiKey, req.authScheme, "x-api-key", {
    "content-type": "application/json",
    "anthropic-version": "2023-06-01",
    ...(req.headers ?? {}),
  });

  // Merge consecutive role="tool" messages into a single Anthropic "user" turn with multiple tool_result blocks
  const messages: Array<{ role: string; content: unknown[] }> = [];
  for (const m of req.messages) {
    const role = m.role === "tool" ? "user" : m.role;
    const blocks = serializeBlocks(m) as unknown[];
    const prev = messages[messages.length - 1];
    if (m.role === "tool" && prev && prev.role === "user") {
      prev.content.push(...blocks);
    } else {
      messages.push({ role, content: blocks });
    }
  }

  const adaptive = req.thinking?.enabled && usesAdaptiveThinking(req.model);
  const thinkingBudget =
    req.thinking?.enabled && !adaptive
      ? Math.max(1024, req.thinking.budgetTokens ?? 2048)
      : undefined;
  const body: Record<string, unknown> = {
    model: req.model,
    // Messages requires max_tokens. Validate the final thinking budget after extraBody.
    max_tokens: req.maxTokens ?? (thinkingBudget ?? 0) + 1024,
    messages,
    stream: Boolean(req.stream),
  };

  if (req.system) {
    body.system = req.promptCache
      ? [
          {
            type: "text",
            text: req.system,
            cache_control: { type: "ephemeral" },
          },
        ]
      : req.system;
  }

  const skipSamplingParams = omitsSamplingTemperature(req.model);
  if (adaptive) {
    body.thinking = { type: "adaptive" };
    body.output_config = {
      effort:
        req.thinking?.effort && req.thinking.effort !== "none"
          ? req.thinking.effort
          : "medium",
    };
  } else if (thinkingBudget !== undefined) {
    body.thinking = {
      type: "enabled",
      budget_tokens: thinkingBudget,
    };
  } else if (req.temperature !== undefined) {
    // Still forward out-of-range temperatures (e.g. negative-suite temperature=99)
    // while omitting normal sampling temperatures on Claude 4.7/5.x models that reject them.
    const outOfRange = req.temperature < 0 || req.temperature > 2;
    if (!skipSamplingParams || outOfRange) {
      body.temperature = req.temperature;
    }
  }

  if (req.thinking?.enabled === false) body.thinking = { type: "disabled" };
  if (
    req.topP !== undefined &&
    !req.thinking?.enabled &&
    (!skipSamplingParams || req.topP < 0 || req.topP > 1)
  ) {
    body.top_p = req.topP;
  }
  if (req.stop && req.stop.length > 0) body.stop_sequences = req.stop;
  if (req.serviceTier) body.service_tier = req.serviceTier;

  const serializedTools: unknown[] = [];
  if (req.tools && req.tools.length > 0) {
    for (const t of req.tools) {
      serializedTools.push({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
      });
    }
    if (req.toolChoice || req.parallelToolCalls === false) {
      const choiceType =
        req.toolChoice === "required"
          ? "any"
          : typeof req.toolChoice === "string"
            ? req.toolChoice
            : req.toolChoice
              ? "tool"
              : "auto";
      const choiceObj: Record<string, unknown> =
        typeof req.toolChoice === "object" && req.toolChoice
          ? { type: "tool", name: req.toolChoice.name }
          : { type: choiceType };
      if (req.parallelToolCalls === false && choiceType !== "none") {
        choiceObj.disable_parallel_tool_use = true;
      }
      body.tool_choice = choiceObj;
    }
  }
  if (req.builtInTools && req.builtInTools.length > 0) {
    for (const bt of req.builtInTools) {
      if (bt.type === "web_search") {
        serializedTools.push({
          type: "web_search_20250305",
          name: "web_search",
        });
      } else if (bt.type === "code_execution") {
        serializedTools.push({
          type: "code_execution_20250522",
          name: "code_execution",
        });
      }
    }
  }
  if (serializedTools.length > 0) body.tools = serializedTools;

  if (req.responseJsonSchema) {
    body.output_config = {
      ...asRecord(body.output_config),
      format: {
        type: "json_schema",
        schema: req.responseJsonSchema.schema,
      },
    };
  }

  if (req.extraBody) {
    const outputConfig = asRecord(body.output_config);
    Object.assign(body, req.extraBody);
    const override = asRecord(req.extraBody.output_config);
    if (override) {
      body.output_config = { ...outputConfig, ...override };
    }
  }

  // Enforce Anthropic API invariant even after extraBody overrides:
  // when thinking.type === "enabled", budget_tokens >= 1024 and max_tokens > budget_tokens.
  const rawThinking = asRecord(body.thinking);
  if (rawThinking?.type === "enabled") {
    const finalThinking: Record<string, unknown> = { ...rawThinking };
    const rawBudget = finalThinking.budget_tokens;
    const safeBudget =
      typeof rawBudget === "number" && Number.isFinite(rawBudget)
        ? Math.max(1024, Math.floor(rawBudget))
        : 2048;
    finalThinking.budget_tokens = safeBudget;
    body.thinking = finalThinking;
    const rawMax = body.max_tokens;
    const safeMax =
      typeof rawMax === "number" && Number.isFinite(rawMax)
        ? Math.floor(rawMax)
        : 0;
    if (safeMax <= safeBudget) {
      body.max_tokens = safeBudget + 1024;
    }
  }

  return { url, headers, body };
}

export function parseMessagesUsage(
  raw: Record<string, unknown> | undefined,
): UsageMetrics {
  if (!raw) return {};
  const inputTokens =
    typeof raw.input_tokens === "number" ? raw.input_tokens : undefined;
  const outputTokens =
    typeof raw.output_tokens === "number" ? raw.output_tokens : undefined;
  const cacheCreate =
    typeof raw.cache_creation_input_tokens === "number"
      ? raw.cache_creation_input_tokens
      : undefined;
  const cacheRead =
    typeof raw.cache_read_input_tokens === "number"
      ? raw.cache_read_input_tokens
      : undefined;
  const outDetails = asRecord(raw.output_tokens_details);
  const reasoningTokens =
    typeof outDetails?.thinking_tokens === "number"
      ? outDetails.thinking_tokens
      : typeof outDetails?.reasoning_tokens === "number"
        ? outDetails.reasoning_tokens
        : typeof raw.thinking_tokens === "number"
          ? raw.thinking_tokens
          : typeof raw.reasoning_tokens === "number"
            ? raw.reasoning_tokens
            : undefined;
  return {
    inputTokens,
    outputTokens,
    reasoningTokens,
    cacheCreationInputTokens: cacheCreate,
    cacheReadInputTokens: cacheRead,
    totalTokens:
      inputTokens !== undefined && outputTokens !== undefined
        ? inputTokens + outputTokens + (cacheCreate ?? 0) + (cacheRead ?? 0)
        : undefined,
  };
}

export function parseAnthropicMessagesJson(
  statusCode: number,
  rawBodyText: string,
  headers: Record<string, string>,
  timings: RawTimings,
): NormalizedResponse {
  const parsed = parseJsonObject(rawBodyText);
  if (!parsed) {
    return buildErrorResponse({
      protocol: "anthropic-messages",
      statusCode,
      errorBody: rawBodyText,
      rawBodyText,
      headers,
      timings,
    });
  }

  if (!isHttpSuccess(statusCode) || isProtocolError(parsed)) {
    return buildErrorResponse({
      protocol: "anthropic-messages",
      statusCode,
      errorBody: parsed.error ?? parsed,
      rawBodyText,
      headers,
      timings,
    });
  }

  const content = Array.isArray(parsed.content) ? parsed.content : [];
  const textParts: string[] = [];
  const toolCalls: NormalizedToolCall[] = [];
  const serverToolUses: NormalizedServerToolUse[] = [];
  const citations: NormalizedCitation[] = [];
  const anthropicThinkingBlocks: AnthropicThinkingReplayBlock[] = [];

  for (const rawBlock of content) {
    const block = asRecord(rawBlock);
    if (!block) continue;
    if (block.type === "text" && typeof block.text === "string") {
      textParts.push(block.text);
      if (Array.isArray(block.citations)) {
        for (const c of block.citations) {
          const cite = asRecord(c);
          if (!cite) continue;
          citations.push({
            url: typeof cite.url === "string" ? cite.url : undefined,
            title: typeof cite.title === "string" ? cite.title : undefined,
            citedText:
              typeof cite.cited_text === "string" ? cite.cited_text : undefined,
          });
        }
      }
    } else if (block.type === "server_tool_use") {
      serverToolUses.push({
        type: "server_tool_use",
        id: typeof block.id === "string" ? block.id : undefined,
        name: typeof block.name === "string" ? block.name : undefined,
      });
    } else if (block.type === "thinking") {
      anthropicThinkingBlocks.push({
        type: "thinking",
        thinking: typeof block.thinking === "string" ? block.thinking : "",
        signature: typeof block.signature === "string" ? block.signature : "",
      });
    } else if (
      block.type === "redacted_thinking" &&
      typeof block.data === "string"
    ) {
      anthropicThinkingBlocks.push({
        type: "redacted_thinking",
        data: block.data,
      });
    } else if (block.type === "tool_use") {
      const inputObj = asRecord(block.input);
      toolCalls.push({
        id:
          typeof block.id === "string" ? block.id : `toolu_${toolCalls.length}`,
        missingCallId: typeof block.id !== "string" || !block.id,
        name: typeof block.name === "string" ? block.name : "",
        argumentsRaw: JSON.stringify(block.input ?? {}),
        argumentsParsed: inputObj,
        jsonValid: inputObj !== undefined,
      });
    }
  }

  const rawStop =
    typeof parsed.stop_reason === "string" ? parsed.stop_reason : undefined;
  return {
    protocol: "anthropic-messages",
    statusCode,
    ok: true,
    responseId: typeof parsed.id === "string" ? parsed.id : undefined,
    echoedModel: typeof parsed.model === "string" ? parsed.model : undefined,
    text: textParts.join(""),
    ...thinkingFields(anthropicThinkingBlocks),
    toolCalls,
    ...(serverToolUses.length > 0 ? { serverToolUses } : {}),
    ...(citations.length > 0 ? { citations } : {}),
    finishReason: mapStopReason(rawStop),
    rawFinishReason: rawStop,
    usage: parseMessagesUsage(asRecord(parsed.usage)),
    rawBodyText,
    headers,
    ttftMs: timings.ttftMs,
    totalMs: timings.totalMs,
    aborted: false,
  };
}

export function parseAnthropicMessagesSse(params: {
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
  let responseId: string | undefined;
  let echoedModel: string | undefined;
  let rawStop: string | undefined;
  let usage: UsageMetrics = {};
  const textParts: string[] = [];
  const serverToolUses: NormalizedServerToolUse[] = [];
  const citations: NormalizedCitation[] = [];
  const anthropicThinkingBlocks: AnthropicThinkingReplayBlock[] = [];
  const activeThinkingByIndex = new Map<
    number,
    { thinking: string; signature: string }
  >();
  const openBlocks = new Set<number>();
  const seenBlocks = new Set<number>();
  let sawMessageDelta = false;
  const serverToolIndices = new Set<number>();
  const toolAcc = new Map<
    number,
    { id: string; name: string; args: string; missingCallId?: boolean }
  >();
  const violations: string[] = [];
  let sawMessageStart = false;
  let sawMessageStop = false;
  let embeddedError: unknown;

  for (const frame of params.frames) {
    const { payload, error } = readSseFrame(frame, violations);
    if (error) embeddedError = error;
    if (!payload) continue;
    const type =
      typeof payload.type === "string" ? payload.type : (frame.event ?? "");
    if (type === "ping") continue;
    if (sawMessageStop) {
      violations.push(
        `Unexpected Anthropic SSE event "${type}" received after message_stop`,
      );
      continue;
    }
    if (!sawMessageStart && type !== "message_start") {
      violations.push("Received data before message_start");
    }
    if (type === "message_start") {
      if (sawMessageStart) violations.push("Duplicate message_start");
      sawMessageStart = true;
      const msg = asRecord(payload.message);
      if (msg) {
        if (typeof msg.id === "string") responseId = msg.id;
        if (typeof msg.model === "string") echoedModel = msg.model;
        const msgUsage = asRecord(msg.usage);
        if (msgUsage) {
          usage = { ...usage, ...parseMessagesUsage(msgUsage) };
        }
      }
    } else if (type === "content_block_start") {
      const idx = payload.index;
      if (
        typeof idx !== "number" ||
        !Number.isSafeInteger(idx) ||
        idx < 0 ||
        seenBlocks.has(idx) ||
        sawMessageDelta
      ) {
        violations.push("Invalid, duplicate or late content_block_start");
        continue;
      }
      seenBlocks.add(idx);
      openBlocks.add(idx);
      const block = asRecord(payload.content_block);
      if (block?.type === "text" && typeof block.text === "string") {
        textParts.push(block.text);
      } else if (block?.type === "tool_use") {
        toolAcc.set(idx, {
          id: typeof block.id === "string" ? block.id : `toolu_${idx}`,
          missingCallId: typeof block.id !== "string" || !block.id,
          name: typeof block.name === "string" ? block.name : "",
          args: "",
        });
      } else if (block?.type === "server_tool_use") {
        serverToolIndices.add(idx);
        serverToolUses.push({
          type: "server_tool_use",
          id: typeof block.id === "string" ? block.id : undefined,
          name: typeof block.name === "string" ? block.name : undefined,
        });
      } else if (block?.type === "thinking") {
        const current: AnthropicThinkingReplayBlock = {
          type: "thinking",
          thinking: typeof block.thinking === "string" ? block.thinking : "",
          signature: typeof block.signature === "string" ? block.signature : "",
        };
        anthropicThinkingBlocks.push(current);
        activeThinkingByIndex.set(idx, current);
      } else if (
        block?.type === "redacted_thinking" &&
        typeof block.data === "string"
      ) {
        anthropicThinkingBlocks.push({
          type: "redacted_thinking",
          data: block.data,
        });
      }
    } else if (type === "content_block_delta") {
      const idx = payload.index;
      if (typeof idx !== "number" || !openBlocks.has(idx)) {
        violations.push("Received content_block_delta for unopened block");
        continue;
      }
      const delta = asRecord(payload.delta);
      if (!delta) continue;
      if (delta.type === "text_delta" && typeof delta.text === "string") {
        textParts.push(delta.text);
      } else if (
        delta.type === "thinking_delta" &&
        typeof delta.thinking === "string"
      ) {
        const cur = activeThinkingByIndex.get(idx);
        if (cur) cur.thinking += delta.thinking;
      } else if (
        delta.type === "signature_delta" &&
        typeof delta.signature === "string"
      ) {
        const cur = activeThinkingByIndex.get(idx);
        if (cur) cur.signature += delta.signature;
      } else if (delta.type === "citations_delta") {
        const cite = asRecord(delta.citation);
        if (cite) {
          citations.push({
            url: typeof cite.url === "string" ? cite.url : undefined,
            title: typeof cite.title === "string" ? cite.title : undefined,
            citedText:
              typeof cite.cited_text === "string" ? cite.cited_text : undefined,
          });
        }
      } else if (
        delta.type === "input_json_delta" &&
        typeof delta.partial_json === "string"
      ) {
        if (!serverToolIndices.has(idx)) {
          const tc = toolAcc.get(idx) ?? {
            id: `toolu_${idx}`,
            missingCallId: true,
            name: "",
            args: "",
          };
          tc.args += delta.partial_json;
          toolAcc.set(idx, tc);
        }
      }
    } else if (type === "content_block_stop") {
      const idx = typeof payload.index === "number" ? payload.index : -1;
      activeThinkingByIndex.delete(idx);
      serverToolIndices.delete(idx);
      if (!openBlocks.has(idx)) {
        violations.push(
          `Received content_block_stop for unopened block index ${idx}`,
        );
      } else {
        openBlocks.delete(idx);
      }
    } else if (type === "message_delta") {
      if (openBlocks.size)
        violations.push("Received message_delta before content_block_stop");
      sawMessageDelta = true;
      const delta = asRecord(payload.delta);
      if (typeof delta?.stop_reason === "string") rawStop = delta.stop_reason;
      const usageRec = asRecord(payload.usage);
      if (usageRec) {
        const deltaUsage = parseMessagesUsage(usageRec);
        const mergeMax = (
          prev: number | undefined,
          next: number | undefined,
        ): number | undefined => {
          if (next === undefined) return prev;
          return prev !== undefined ? Math.max(prev, next) : next;
        };
        usage = {
          ...usage,
          ...(deltaUsage.outputTokens !== undefined
            ? {
                outputTokens: mergeMax(
                  usage.outputTokens,
                  deltaUsage.outputTokens,
                ),
              }
            : {}),
          ...(deltaUsage.reasoningTokens !== undefined
            ? {
                reasoningTokens: mergeMax(
                  usage.reasoningTokens,
                  deltaUsage.reasoningTokens,
                ),
              }
            : {}),
          ...(deltaUsage.inputTokens !== undefined
            ? {
                inputTokens: mergeMax(
                  usage.inputTokens,
                  deltaUsage.inputTokens,
                ),
              }
            : {}),
          ...(deltaUsage.cacheCreationInputTokens !== undefined
            ? {
                cacheCreationInputTokens: mergeMax(
                  usage.cacheCreationInputTokens,
                  deltaUsage.cacheCreationInputTokens,
                ),
              }
            : {}),
          ...(deltaUsage.cacheReadInputTokens !== undefined
            ? {
                cacheReadInputTokens: mergeMax(
                  usage.cacheReadInputTokens,
                  deltaUsage.cacheReadInputTokens,
                ),
              }
            : {}),
        };
      }
    } else if (type === "message_stop") {
      sawMessageStop = true;
    }
  }

  if (!params.abortedEarly && !sawMessageStart) {
    violations.push("Missing Anthropic message_start SSE event");
  }
  if (!params.abortedEarly && !sawMessageStop) {
    violations.push("Missing Anthropic message_stop SSE event");
  }
  if (!params.abortedEarly && openBlocks.size > 0) {
    violations.push(
      `Unclosed Anthropic content blocks: ${Array.from(openBlocks).join(",")}`,
    );
  }

  const toolCalls: NormalizedToolCall[] = Array.from(toolAcc.entries())
    .sort(([a], [b]) => a - b)
    .map(([, tc]) => {
      const raw = tc.args.length > 0 ? tc.args : "{}";
      const { parsed: argsParsed, jsonValid } = parseToolArguments(raw);
      return {
        id: tc.id,
        missingCallId: tc.missingCallId,
        name: tc.name,
        argumentsRaw: raw,
        argumentsParsed: argsParsed,
        jsonValid,
      };
    });

  const toolCallJsonBroken = toolCalls.some((tc) => !tc.jsonValid);
  const streamValidation = finalizeSseViolations({
    violations,
    frameCount: params.frames.length,
    hasEndMarker: sawMessageStop,
    utf8Corrupted: params.utf8Corrupted,
    invalidJsonFrames: params.invalidJsonFrames,
    toolCallJsonBroken,
    abortedEarly: params.abortedEarly,
    utf8Message: "Corrupted UTF-8 sequence in Anthropic SSE stream",
    toolJsonMessage: "Invalid JSON in Anthropic tool_use input_json_delta",
  });

  if (usage.inputTokens !== undefined && usage.outputTokens !== undefined) {
    usage.totalTokens =
      usage.inputTokens +
      usage.outputTokens +
      (usage.cacheCreationInputTokens ?? 0) +
      (usage.cacheReadInputTokens ?? 0);
  }

  return {
    protocol: "anthropic-messages",
    statusCode: params.statusCode,
    ok: isHttpSuccess(params.statusCode) && !embeddedError,
    responseId,
    echoedModel,
    text: textParts.join(""),
    ...thinkingFields(anthropicThinkingBlocks),
    toolCalls,
    ...(serverToolUses.length > 0 ? { serverToolUses } : {}),
    ...(citations.length > 0 ? { citations } : {}),
    finishReason: mapStopReason(rawStop),
    rawFinishReason: rawStop,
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

function classifyAnthropicStreamFrame(
  frame: {
    readonly event?: string;
    readonly data: string;
    readonly isComment?: boolean;
  },
  parsedPayload?: Record<string, unknown>,
): StreamFrameClassification {
  if (frame.isComment) return EMPTY_STREAM_FRAME_CLASSIFICATION;
  const obj = parsedPayload ?? parseJsonObject(frame.data.trim());
  if (!obj) return EMPTY_STREAM_FRAME_CLASSIFICATION;
  const evType =
    (typeof obj.type === "string" ? obj.type : undefined) ?? frame.event ?? "";
  if (evType === "content_block_start") {
    const block = asRecord(obj.content_block);
    if (block?.type === "tool_use") {
      // Parameterless tool calls emit content_block_start without input_json_delta;
      // mark as first visible output so TTFT/TTFC are still measured accurately.
      return {
        hasReasoning: false,
        hasVisible: true,
        outputChars: 0,
        onlyIfFirstVisible: true,
      };
    }
    return EMPTY_STREAM_FRAME_CLASSIFICATION;
  }
  if (evType !== "content_block_delta") {
    return EMPTY_STREAM_FRAME_CLASSIFICATION;
  }
  const delta = asRecord(obj.delta);
  if (
    delta?.type === "thinking_delta" &&
    typeof delta.thinking === "string" &&
    delta.thinking.length > 0
  ) {
    return {
      hasReasoning: true,
      hasVisible: false,
      outputChars: delta.thinking.length,
    };
  }
  if (
    delta?.type === "text_delta" &&
    typeof delta.text === "string" &&
    delta.text.length > 0
  ) {
    return {
      hasReasoning: false,
      hasVisible: true,
      outputChars: delta.text.length,
    };
  }
  if (
    delta?.type === "input_json_delta" &&
    typeof delta.partial_json === "string" &&
    delta.partial_json.length > 0
  ) {
    return {
      hasReasoning: false,
      hasVisible: true,
      outputChars: delta.partial_json.length,
    };
  }
  return EMPTY_STREAM_FRAME_CLASSIFICATION;
}

function parseAnthropicWireUsage(
  payload: Record<string, unknown>,
): UsageMetrics | null {
  const msgUsage = asRecord(asRecord(payload.message)?.usage);
  const raw = msgUsage ?? asRecord(payload.usage);
  if (!raw) return null;
  if (!msgUsage && asRecord(payload.response)) return null;
  if ("prompt_tokens" in raw && !("input_tokens" in raw)) return null;
  if ("input_tokens_details" in raw) return null;
  const parsed = parseMessagesUsage(raw);
  return hasAnyUsageField(parsed) ? parsed : null;
}

function estimateAnthropicMultimodalTokens(
  input: MultimodalTokenInput,
): MultimodalTokenBreakdown {
  let imageTokens = 0;
  for (const img of input.images ?? []) {
    const w = Math.max(1, img.width);
    const h = Math.max(1, img.height);
    const longEdge = Math.max(w, h);
    const scale = longEdge > 1568 ? 1568 / longEdge : 1;
    imageTokens += Math.ceil((w * scale * (h * scale)) / 750);
  }
  const pdfTokens = Math.max(0, input.pdfPages ?? 0) * 1500;
  const audioTokens = Math.ceil(Math.max(0, input.audioDurationSec ?? 0) * 32);
  return {
    totalTokens: imageTokens + pdfTokens + audioTokens,
    breakdown: { images: imageTokens, pdf: pdfTokens, audio: audioTokens },
  };
}

function capAnthropicOutputTokens(
  body: Record<string, unknown>,
  limit: number,
): Record<string, unknown> | "conflict" {
  const cap = computeCappedTokenLimit(body.max_tokens, limit);
  if (cap === "conflict") return "conflict";

  const thinking = asRecord(body.thinking);
  if (thinking?.type === "enabled") {
    if (cap <= 1024) return "conflict";
    const budget = thinking.budget_tokens;
    if (
      typeof budget !== "number" ||
      !Number.isSafeInteger(budget) ||
      budget < 1024
    ) {
      return "conflict";
    }
    return {
      ...body,
      max_tokens: cap,
      thinking: { ...thinking, budget_tokens: Math.min(budget, cap - 1) },
    };
  }

  return { ...body, max_tokens: cap };
}

export const anthropicMessagesAdapter: ProtocolAdapter = {
  id: "anthropic-messages",
  defaultAuthScheme: "x-api-key",
  buildRequest: buildAnthropicMessagesRequest,
  parseJson: parseAnthropicMessagesJson,
  parseSse: (input: SseParseInput) => parseAnthropicMessagesSse(input),
  classifyStreamFrame: classifyAnthropicStreamFrame,
  parseWireUsage: parseAnthropicWireUsage,
  isCacheExclusiveUsage: () => true,
  estimateFramingTokens: (input) =>
    computeFramingTokens(input, { perMessageOverhead: 5, wrapperPerTool: 28 }),
  estimateMultimodalTokens: estimateAnthropicMultimodalTokens,
  matchesRequestPath: (pathname) => pathname.endsWith("/messages"),
  capOutputTokens: capAnthropicOutputTokens,
};

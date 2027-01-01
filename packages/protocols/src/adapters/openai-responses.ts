import {
  RESPONSES_MIN_OUTPUT_TOKENS,
  isProtocolError,
  type UsageMetrics,
} from "@llmcheck/spec";
import { parseJsonObject, parseToolArguments } from "../json.ts";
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
} from "./helpers.ts";
import { readSseFrame } from "./sse-frame.ts";

function serializeInputParts(
  content: string | NormalizedContentPart[],
): unknown {
  if (typeof content === "string") return content;
  return content.map((p) => {
    if (p.type === "image_base64") {
      return {
        type: "input_image",
        image_url: `data:${p.mimeType ?? "image/png"};base64,${p.data ?? ""}`,
      };
    }
    if (p.type === "image_url") {
      return { type: "input_image", image_url: p.url ?? "" };
    }
    if (p.type === "document_base64") {
      return {
        type: "input_file",
        filename: p.filename ?? "document.pdf",
        file_data: `data:${p.mimeType ?? "application/pdf"};base64,${p.data ?? ""}`,
      };
    }
    if (p.type === "audio_base64") {
      return {
        type: "input_audio",
        input_audio: {
          data: p.data ?? "",
          format: (p.mimeType ?? "audio/wav").includes("mp3") ? "mp3" : "wav",
        },
      };
    }
    return { type: "input_text", text: p.text ?? "" };
  });
}

function serializeInputItems(messages: NormalizedMessage[]): unknown[] {
  const items: unknown[] = [];
  for (const msg of messages) {
    if (msg.role === "assistant" && msg.encryptedReasoning) {
      items.push({
        type: "reasoning",
        id: msg.encryptedReasoning.id ?? "rs_prev",
        encrypted_content: msg.encryptedReasoning.encryptedContent,
        summary: [],
      });
    }
    if (msg.role === "assistant" && msg.toolCalls && msg.toolCalls.length > 0) {
      for (const tc of msg.toolCalls) {
        items.push({
          type: "function_call",
          call_id: tc.id,
          name: tc.name,
          arguments: tc.argumentsRaw,
        });
      }
      if (typeof msg.content === "string" && msg.content.length > 0) {
        items.push({ role: "assistant", content: msg.content });
      }
      continue;
    }
    if (msg.role === "tool") {
      items.push({
        type: "function_call_output",
        call_id: msg.toolCallId ?? "call_0",
        output:
          typeof msg.content === "string"
            ? msg.content
            : JSON.stringify(msg.content),
      });
      continue;
    }
    items.push({
      role: msg.role,
      content: serializeInputParts(msg.content),
    });
  }
  return items;
}

export function buildOpenAiResponsesRequest(
  baseUrl: string,
  apiKey: string,
  req: NormalizedRequest,
): BuiltHttpRequest {
  const url = probeUrl(
    { baseUrl, apiKey, authScheme: req.authScheme },
    "/v1/responses",
  );
  const headers = buildAuthHeaders(apiKey, req.authScheme, "bearer", {
    "content-type": "application/json",
    ...(req.headers ?? {}),
  });

  const body: Record<string, unknown> = {
    model: req.model,
    input: serializeInputItems(req.messages),
    stream: Boolean(req.stream),
    store: req.store ?? false,
  };

  if (req.system) body.instructions = req.system;
  if (req.maxTokens !== undefined) body.max_output_tokens = req.maxTokens;
  if (req.temperature !== undefined) body.temperature = req.temperature;
  if (req.topP !== undefined) body.top_p = req.topP;
  if (req.serviceTier) body.service_tier = req.serviceTier;
  if (req.previousResponseId) {
    body.previous_response_id = req.previousResponseId;
  }

  const serializedTools: unknown[] = [];
  if (req.tools && req.tools.length > 0) {
    if (req.toolChoice) {
      body.tool_choice =
        typeof req.toolChoice === "string"
          ? req.toolChoice
          : { type: "function", name: req.toolChoice.name };
    }
    if (req.parallelToolCalls !== undefined) {
      body.parallel_tool_calls = req.parallelToolCalls;
    }
    for (const t of req.tools) {
      serializedTools.push({
        type: "function",
        name: t.name,
        description: t.description,
        parameters: t.parameters,
        ...(t.strict !== undefined ? { strict: t.strict } : {}),
      });
    }
  }
  if (req.builtInTools && req.builtInTools.length > 0) {
    for (const bt of req.builtInTools) {
      if (bt.type === "web_search") {
        serializedTools.push({ type: "web_search_preview" });
      } else if (bt.type === "code_execution") {
        serializedTools.push({
          type: "code_interpreter",
          container: { type: "auto" },
        });
      } else if (bt.type === "file_search") {
        serializedTools.push({
          type: "file_search",
          ...(bt.vectorStoreIds ? { vector_store_ids: bt.vectorStoreIds } : {}),
        });
      }
    }
  }
  if (serializedTools.length > 0) {
    body.tools = serializedTools;
  }
  if (req.responseJsonSchema) {
    body.text = {
      format: {
        type: "json_schema",
        name: req.responseJsonSchema.name,
        strict: true,
        schema: req.responseJsonSchema.schema,
      },
    };
  }
  const includeFields: string[] = [];
  if (req.thinking?.enabled) {
    body.reasoning = {
      effort:
        req.thinking.effort && req.thinking.effort !== "none"
          ? req.thinking.effort
          : "medium",
      summary: "auto",
    };
    includeFields.push("reasoning.encrypted_content");
  } else if (req.thinking?.enabled === false) {
    body.reasoning = { effort: "none" };
  }
  if (req.logprobs) {
    body.top_logprobs = req.topLogprobs ?? 5;
    includeFields.push("message.output_text.logprobs");
  }
  if (includeFields.length > 0) {
    body.include = includeFields;
  }
  if (req.promptCacheKey) {
    body.prompt_cache_key = req.promptCacheKey;
  }
  if (req.extraBody) {
    const extraInclude = req.extraBody.include;
    Object.assign(body, req.extraBody);
    if (Array.isArray(extraInclude) && includeFields.length > 0) {
      body.include = Array.from(
        new Set([
          ...includeFields,
          ...extraInclude.filter((x): x is string => typeof x === "string"),
        ]),
      );
    }
  }

  return { url, headers, body };
}

function responsesReasoningTokens(
  raw: Record<string, unknown>,
): number | undefined {
  const details = asRecord(raw.output_tokens_details);
  if (raw.output_tokens_details != null) {
    return typeof details?.reasoning_tokens === "number"
      ? details.reasoning_tokens
      : undefined;
  }
  const total = raw.output_tokens;
  if (
    typeof total !== "number" ||
    !Number.isSafeInteger(total) ||
    total !== raw.completion_tokens
  ) {
    return undefined;
  }
  const completion = asRecord(raw.completion_tokens_details);
  const count = completion?.reasoning_tokens;
  return typeof count === "number" &&
    Number.isSafeInteger(count) &&
    count >= 0 &&
    count <= total
    ? count
    : undefined;
}

export function parseResponsesUsage(
  raw: Record<string, unknown> | undefined,
): UsageMetrics {
  if (!raw) return {};
  const inputDetails = asRecord(raw.input_tokens_details);
  return {
    inputTokens:
      typeof raw.input_tokens === "number" ? raw.input_tokens : undefined,
    outputTokens:
      typeof raw.output_tokens === "number" ? raw.output_tokens : undefined,
    reasoningTokens: responsesReasoningTokens(raw),
    cacheCreationInputTokens:
      typeof inputDetails?.cache_write_tokens === "number"
        ? inputDetails.cache_write_tokens
        : undefined,
    cacheReadInputTokens:
      typeof inputDetails?.cached_tokens === "number"
        ? inputDetails.cached_tokens
        : undefined,
    totalTokens:
      typeof raw.total_tokens === "number" ? raw.total_tokens : undefined,
  };
}

function mapStatusToFinish(
  status: string | undefined,
  incompleteReason: string | undefined,
  hasToolCalls: boolean,
  refusal?: string,
): NormalizedResponse["finishReason"] {
  if (refusal) return "content_filter";
  if (status === "incomplete" && incompleteReason === "max_output_tokens") {
    return "length";
  }
  if (status === "incomplete" && incompleteReason === "content_filter") {
    return "content_filter";
  }
  if (hasToolCalls) return "tool_calls";
  if (status === "completed") return "stop";
  return status ? "unknown" : undefined;
}

function isServerToolCallType(type: unknown): type is string {
  return (
    type === "web_search_call" ||
    type === "code_interpreter_call" ||
    type === "file_search_call"
  );
}

function responseOutput(parsed: Record<string, unknown>) {
  const output = Array.isArray(parsed.output) ? parsed.output : [];
  let refusal: string | undefined;
  const textParts: string[] = [];
  const thinkingParts: string[] = [];
  const toolCalls: NormalizedToolCall[] = [];
  const serverToolUses: NormalizedServerToolUse[] = [];
  const citations: NormalizedCitation[] = [];
  const logprobs: TokenLogprobEntry[] = [];
  let encryptedReasoning: { id?: string; encryptedContent: string } | undefined;

  if (typeof parsed.output_text === "string" && output.length === 0) {
    textParts.push(parsed.output_text);
  }

  for (const rawItem of output) {
    const item = asRecord(rawItem);
    if (!item) continue;
    if (item.type === "reasoning") {
      if (
        typeof item.encrypted_content === "string" &&
        item.encrypted_content.length > 0
      ) {
        encryptedReasoning = {
          id: typeof item.id === "string" ? item.id : undefined,
          encryptedContent: item.encrypted_content,
        };
      }
      if (Array.isArray(item.summary)) {
        for (const s of item.summary) {
          const rec = asRecord(s);
          if (typeof rec?.text === "string") {
            thinkingParts.push(rec.text);
          }
        }
      }
    } else if (item.type === "message" && Array.isArray(item.content)) {
      for (const c of item.content) {
        const part = asRecord(c);
        if (!part) continue;
        if (part.type === "refusal") {
          if (typeof part.refusal === "string")
            refusal = (refusal ?? "") + part.refusal;
          continue;
        }
        if (typeof part.text === "string") textParts.push(part.text);
        if (Array.isArray(part.annotations)) {
          for (const ann of part.annotations) {
            const a = asRecord(ann);
            if (
              a &&
              (typeof a.url === "string" || typeof a.title === "string")
            ) {
              citations.push({
                url: typeof a.url === "string" ? a.url : undefined,
                title: typeof a.title === "string" ? a.title : undefined,
              });
            }
          }
        }
        if (Array.isArray(part.logprobs)) {
          for (const lp of part.logprobs) {
            const entry = asRecord(lp);
            if (
              entry &&
              typeof entry.token === "string" &&
              typeof entry.logprob === "number"
            ) {
              const topLps = Array.isArray(entry.top_logprobs)
                ? entry.top_logprobs.flatMap((t) => {
                    const rec = asRecord(t);
                    return rec &&
                      typeof rec.token === "string" &&
                      typeof rec.logprob === "number"
                      ? [{ token: rec.token, logprob: rec.logprob }]
                      : [];
                  })
                : undefined;
              logprobs.push({
                token: entry.token,
                logprob: entry.logprob,
                ...(topLps && topLps.length > 0 ? { topLogprobs: topLps } : {}),
              });
            }
          }
        }
      }
    } else if (isServerToolCallType(item.type)) {
      serverToolUses.push({
        type: item.type,
        id: typeof item.id === "string" ? item.id : undefined,
        status: typeof item.status === "string" ? item.status : undefined,
      });
    } else if (item.type === "function_call") {
      const argsRaw =
        typeof item.arguments === "string" ? item.arguments : "{}";
      const { parsed: argsParsed, jsonValid } = parseToolArguments(argsRaw);
      toolCalls.push({
        ...(typeof item.call_id !== "string" ? { missingCallId: true } : {}),
        id:
          typeof item.call_id === "string"
            ? item.call_id
            : typeof item.id === "string"
              ? item.id
              : `call_${toolCalls.length}`,
        name: typeof item.name === "string" ? item.name : "",
        argumentsRaw: argsRaw,
        argumentsParsed: argsParsed,
        jsonValid,
      });
    }
  }

  return {
    text: textParts.length ? textParts.join("") : undefined,
    refusal,
    thinkingText:
      thinkingParts.length > 0 ? thinkingParts.join("\n") : undefined,
    thinkingSignature: encryptedReasoning?.encryptedContent,
    encryptedReasoning,
    toolCalls,
    ...(serverToolUses.length > 0 ? { serverToolUses } : {}),
    ...(citations.length > 0 ? { citations } : {}),
    ...(logprobs.length > 0 ? { logprobs } : {}),
  };
}

export function parseOpenAiResponsesJson(
  statusCode: number,
  rawBodyText: string,
  headers: Record<string, string>,
  timings: RawTimings,
): NormalizedResponse {
  const parsed = parseJsonObject(rawBodyText);
  if (!parsed) {
    return buildErrorResponse({
      protocol: "openai-responses",
      statusCode,
      errorBody: rawBodyText,
      rawBodyText,
      headers,
      timings,
    });
  }

  if (!isHttpSuccess(statusCode) || isProtocolError(parsed)) {
    return buildErrorResponse({
      protocol: "openai-responses",
      statusCode,
      errorBody: parsed.error ?? parsed,
      rawBodyText,
      headers,
      timings,
    });
  }

  const output = responseOutput(parsed);
  const rawStatus =
    typeof parsed.status === "string" ? parsed.status : undefined;
  const incompleteDetails = asRecord(parsed.incomplete_details);
  const incompleteReason =
    typeof incompleteDetails?.reason === "string"
      ? incompleteDetails.reason
      : undefined;

  return {
    protocol: "openai-responses",
    statusCode,
    ok: true,
    responseId: typeof parsed.id === "string" ? parsed.id : undefined,
    echoedModel: typeof parsed.model === "string" ? parsed.model : undefined,
    ...output,
    text: output.text ?? "",
    finishReason: mapStatusToFinish(
      rawStatus,
      incompleteReason,
      output.toolCalls.length > 0,
      output.refusal,
    ),
    rawFinishReason: incompleteReason ?? rawStatus,
    usage: parseResponsesUsage(asRecord(parsed.usage)),
    rawBodyText,
    headers,
    ttftMs: timings.ttftMs,
    totalMs: timings.totalMs,
    aborted: false,
  };
}

// Deltas from different output items may interleave. Final summaries describe
// the same content again, so replace each indexed part instead of appending it.
function responseParts(violations: string[]) {
  const parts = new Map<
    string,
    { output: number; content: number; text: string; done: boolean }
  >();
  function add(output: number, content: number, value: unknown, done: boolean) {
    if (typeof value !== "string") return;
    const key = output + ":" + content;
    const part = parts.get(key) ?? { output, content, text: "", done: false };
    if (part.done && !done)
      violations.push("Received a delta after its content part finished");
    if (done && part.text && part.text !== value)
      violations.push("Final content disagrees with streamed output");
    part.text = done ? value : part.text + value;
    part.done = done;
    parts.set(key, part);
  }
  function finish(snapshot?: string) {
    const text = [...parts.values()]
      .sort((a, b) => a.output - b.output || a.content - b.content)
      .map((p) => p.text)
      .join("");
    if (parts.size && snapshot !== undefined && text !== snapshot)
      violations.push("Terminal response disagrees with streamed output");
    return snapshot ?? text;
  }
  return { add, finish };
}

export function parseOpenAiResponsesSse(params: {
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
  let usage: UsageMetrics = {};
  let encryptedReasoning: { id?: string; encryptedContent: string } | undefined;
  const violations: string[] = [];
  const textParts = responseParts(violations);
  const refusalParts = responseParts(violations);
  function finishPart(output: number, index: number, value: unknown) {
    const part = asRecord(value);
    if (part?.type === "refusal")
      refusalParts.add(output, index, part.refusal, true);
    else textParts.add(output, index, part?.text, true);
  }
  let terminal: ReturnType<typeof responseOutput> | undefined;
  const thinkingParts: string[] = [];
  const serverToolUses: NormalizedServerToolUse[] = [];
  const citations: NormalizedCitation[] = [];
  const logprobs: TokenLogprobEntry[] = [];
  const toolAcc = new Map<string, { id: string; name: string; args: string }>();
  const toolKeyAlias = new Map<string, string>();
  const resolveToolKey = (itemId?: string, callId?: string): string => {
    if (itemId && toolKeyAlias.has(itemId)) return toolKeyAlias.get(itemId)!;
    if (callId && toolKeyAlias.has(callId)) return toolKeyAlias.get(callId)!;
    const key = itemId ?? callId ?? `fc_${toolAcc.size}`;
    if (itemId) toolKeyAlias.set(itemId, key);
    if (callId) toolKeyAlias.set(callId, key);
    return key;
  };
  let sawCreated = false;
  let sawTerminal = false;
  let rawStatus: string | undefined;
  let incompleteReason: string | undefined;
  let embeddedError: unknown;

  for (const frame of params.frames) {
    const { payload, error } = readSseFrame(frame, violations);
    if (error) embeddedError = error;
    if (!payload) continue;
    const eventType =
      typeof payload.type === "string" ? payload.type : (frame.event ?? "");
    if (
      !sawCreated &&
      eventType.startsWith("response.") &&
      eventType !== "response.created"
    ) {
      violations.push("Received data before response.created");
    }
    if (sawTerminal) {
      violations.push("Received data after terminal Responses event");
      continue;
    }
    const outputIndex =
      typeof payload.output_index === "number" ? payload.output_index : 0;
    const contentIndex =
      typeof payload.content_index === "number" ? payload.content_index : 0;
    if (eventType === "response.created") {
      if (sawCreated) violations.push("Duplicate response.created event");
      sawCreated = true;
      const resp = asRecord(payload.response);
      if (typeof resp?.id === "string") responseId = resp.id;
      if (typeof resp?.model === "string") echoedModel = resp.model;
    } else if (eventType === "response.output_text.delta") {
      textParts.add(outputIndex, contentIndex, payload.delta, false);
      if (Array.isArray(payload.logprobs)) {
        for (const lp of payload.logprobs) {
          const entry = asRecord(lp);
          if (
            entry &&
            typeof entry.token === "string" &&
            typeof entry.logprob === "number"
          ) {
            const topLogprobs = Array.isArray(entry.top_logprobs)
              ? entry.top_logprobs
                  .map((t) => asRecord(t))
                  .filter(
                    (t): t is Record<string, unknown> =>
                      Boolean(t) &&
                      typeof t!.token === "string" &&
                      typeof t!.logprob === "number",
                  )
                  .map((t) => ({
                    token: String(t.token),
                    logprob: Number(t.logprob),
                  }))
              : undefined;
            logprobs.push({
              token: entry.token,
              logprob: entry.logprob,
              ...(topLogprobs && topLogprobs.length > 0 ? { topLogprobs } : {}),
            });
          }
        }
      }
    } else if (eventType === "response.content_part.done") {
      finishPart(outputIndex, contentIndex, payload.part);
    } else if (eventType === "response.output_text.done") {
      textParts.add(outputIndex, contentIndex, payload.text, true);
    } else if (eventType === "response.refusal.delta") {
      refusalParts.add(outputIndex, contentIndex, payload.delta, false);
    } else if (eventType === "response.refusal.done") {
      refusalParts.add(outputIndex, contentIndex, payload.refusal, true);
    } else if (eventType === "response.reasoning_summary_text.delta") {
      if (typeof payload.delta === "string" && payload.delta.length > 0) {
        thinkingParts.push(payload.delta);
      }
    } else if (
      eventType === "response.output_item.added" ||
      eventType === "response.output_item.done"
    ) {
      const item = asRecord(payload.item);
      if (
        eventType === "response.output_item.done" &&
        item?.type === "message" &&
        Array.isArray(item.content)
      ) {
        for (const [index, value] of item.content.entries()) {
          finishPart(outputIndex, index, value);
        }
      } else if (item?.type === "function_call") {
        const itemId = typeof item.id === "string" ? item.id : undefined;
        const callId =
          typeof item.call_id === "string" ? item.call_id : undefined;
        const key = resolveToolKey(itemId, callId);
        const existing = toolAcc.get(key) ?? {
          id: callId ?? "",
          name: "",
          args: "",
        };
        if (callId) existing.id = callId;
        if (typeof item.name === "string" && item.name) {
          existing.name = item.name;
        }
        if (typeof item.arguments === "string") {
          if (
            eventType === "response.output_item.done" &&
            item.arguments.length > 0
          ) {
            existing.args = item.arguments;
          } else if (item.arguments.length > existing.args.length) {
            existing.args = item.arguments;
          }
        }
        toolAcc.set(key, existing);
      } else if (
        item?.type === "reasoning" &&
        typeof item.encrypted_content === "string" &&
        item.encrypted_content.length > 0
      ) {
        encryptedReasoning = {
          id: typeof item.id === "string" ? item.id : undefined,
          encryptedContent: item.encrypted_content,
        };
      } else if (
        eventType === "response.output_item.done" &&
        isServerToolCallType(item?.type)
      ) {
        serverToolUses.push({
          type: item.type,
          id: typeof item.id === "string" ? item.id : undefined,
          status: typeof item.status === "string" ? item.status : undefined,
        });
      }
    } else if (eventType === "response.output_text.annotation.added") {
      const ann = asRecord(payload.annotation);
      if (
        ann &&
        (typeof ann.url === "string" || typeof ann.title === "string")
      ) {
        citations.push({
          url: typeof ann.url === "string" ? ann.url : undefined,
          title: typeof ann.title === "string" ? ann.title : undefined,
        });
      }
    } else if (eventType === "response.function_call_arguments.delta") {
      const itemId =
        typeof payload.item_id === "string" ? payload.item_id : undefined;
      const callId =
        typeof payload.call_id === "string" ? payload.call_id : undefined;
      const key = resolveToolKey(itemId, callId);
      const existing = toolAcc.get(key) ?? {
        id: callId ?? "",
        name: "",
        args: "",
      };
      if (callId) existing.id = callId;
      if (typeof payload.delta === "string") existing.args += payload.delta;
      toolAcc.set(key, existing);
    } else if (eventType === "response.function_call_arguments.done") {
      const itemId =
        typeof payload.item_id === "string" ? payload.item_id : undefined;
      const callId =
        typeof payload.call_id === "string" ? payload.call_id : undefined;
      const key = resolveToolKey(itemId, callId);
      const existing = toolAcc.get(key) ?? {
        id: callId ?? "",
        name: "",
        args: "",
      };
      if (callId) existing.id = callId;
      if (typeof payload.name === "string" && payload.name) {
        existing.name = payload.name;
      }
      if (
        typeof payload.arguments === "string" &&
        payload.arguments.length > 0
      ) {
        existing.args = payload.arguments;
      }
      toolAcc.set(key, existing);
    } else if (
      eventType === "response.completed" ||
      eventType === "response.incomplete" ||
      eventType === "response.failed"
    ) {
      sawTerminal = true;
      const resp = asRecord(payload.response);
      if (resp) {
        if (typeof resp.id === "string") {
          if (responseId && responseId !== resp.id)
            violations.push("Response ID changed during stream");
          responseId = resp.id;
        }
        if (typeof resp.model === "string") echoedModel = resp.model;
        if (typeof resp.status === "string") rawStatus = resp.status;
        const inc = asRecord(resp.incomplete_details);
        if (typeof inc?.reason === "string") incompleteReason = inc.reason;
        const usageRec = asRecord(resp.usage);
        if (usageRec) usage = parseResponsesUsage(usageRec);
        if (rawStatus && eventType !== "response." + rawStatus)
          violations.push(
            "Responses terminal event disagrees with response status",
          );
        terminal = responseOutput(resp);
        encryptedReasoning = terminal.encryptedReasoning ?? encryptedReasoning;
      }
    }
  }

  if (!params.abortedEarly && !sawCreated) {
    violations.push("Missing response.created lifecycle event");
  }
  if (!params.abortedEarly && !sawTerminal) {
    violations.push(
      "Missing terminal response.completed / response.incomplete event",
    );
  }

  const toolCalls: NormalizedToolCall[] = terminal?.toolCalls.length
    ? terminal.toolCalls
    : Array.from(toolAcc.entries()).map(([key, tc]) => {
        const { parsed: argsParsed, jsonValid } = parseToolArguments(tc.args);
        return {
          id: tc.id || key,
          ...(!tc.id ? { missingCallId: true } : {}),
          name: tc.name,
          argumentsRaw: tc.args,
          argumentsParsed: argsParsed,
          jsonValid,
        };
      });

  const refusal = refusalParts.finish(terminal?.refusal) || undefined;
  const text = textParts.finish(terminal?.text);
  const toolCallJsonBroken = toolCalls.some((tc) => !tc.jsonValid);
  const streamValidation = finalizeSseViolations({
    violations,
    frameCount: params.frames.length,
    hasEndMarker: sawTerminal,
    utf8Corrupted: params.utf8Corrupted,
    invalidJsonFrames: params.invalidJsonFrames,
    toolCallJsonBroken,
    abortedEarly: params.abortedEarly,
    utf8Message: "Corrupted UTF-8 sequence in SSE stream",
    toolJsonMessage: "Invalid JSON in Responses function_call arguments",
  });

  return {
    protocol: "openai-responses",
    statusCode: params.statusCode,
    ok: isHttpSuccess(params.statusCode) && !embeddedError,
    responseId,
    echoedModel,
    text,
    refusal,
    thinkingText:
      thinkingParts.length > 0
        ? thinkingParts.join("")
        : terminal?.thinkingText,
    thinkingSignature: encryptedReasoning?.encryptedContent,
    encryptedReasoning,
    toolCalls,
    serverToolUses: serverToolUses.length
      ? serverToolUses
      : terminal?.serverToolUses,
    citations: citations.length ? citations : terminal?.citations,
    logprobs: terminal?.logprobs ?? (logprobs.length ? logprobs : undefined),
    finishReason: mapStatusToFinish(
      rawStatus,
      incompleteReason,
      toolCalls.length > 0,
      refusal,
    ),
    rawFinishReason: incompleteReason ?? rawStatus,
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

function classifyResponsesStreamFrame(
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
  const deltaStr = typeof obj.delta === "string" ? obj.delta : "";
  if (
    evType === "response.reasoning_summary_text.delta" &&
    deltaStr.length > 0
  ) {
    return {
      hasReasoning: true,
      hasVisible: false,
      outputChars: deltaStr.length,
    };
  }
  if (
    (evType === "response.output_text.delta" ||
      evType === "response.refusal.delta" ||
      evType === "response.function_call_arguments.delta") &&
    deltaStr.length > 0
  ) {
    return {
      hasReasoning: false,
      hasVisible: true,
      outputChars: deltaStr.length,
    };
  }
  let summary: unknown;
  if (evType === "response.refusal.done") summary = obj.refusal;
  else if (evType === "response.output_text.done") summary = obj.text;
  else if (evType === "response.content_part.done") {
    const part = asRecord(obj.part);
    summary = part?.type === "refusal" ? part.refusal : part?.text;
  } else if (
    evType === "response.output_item.done" ||
    evType === "response.completed" ||
    evType === "response.incomplete"
  ) {
    const output = responseOutput(
      evType === "response.output_item.done"
        ? { output: [obj.item] }
        : (asRecord(obj.response) ?? {}),
    );
    summary =
      output.text || output.refusal || output.toolCalls[0]?.argumentsRaw;
  }
  if (typeof summary === "string" && summary) {
    return {
      hasReasoning: false,
      hasVisible: true,
      outputChars: summary.length,
      onlyIfFirstVisible: true,
    };
  }
  return EMPTY_STREAM_FRAME_CLASSIFICATION;
}

function parseResponsesWireUsage(
  payload: Record<string, unknown>,
): UsageMetrics | null {
  const respUsage = asRecord(asRecord(payload.response)?.usage);
  const raw = respUsage ?? asRecord(payload.usage);
  if (!raw) return null;
  if (!respUsage && asRecord(payload.message)) return null;
  if ("prompt_tokens" in raw && !("input_tokens" in raw)) return null;
  if (
    "cache_creation_input_tokens" in raw ||
    "cache_read_input_tokens" in raw
  ) {
    return null;
  }
  const parsed = parseResponsesUsage(raw);
  return hasAnyUsageField(parsed) ? parsed : null;
}

function capResponsesOutputTokens(
  body: Record<string, unknown>,
  limit: number,
): Record<string, unknown> | "conflict" {
  const cap = computeCappedTokenLimit(
    body.max_output_tokens,
    limit,
    RESPONSES_MIN_OUTPUT_TOKENS,
  );
  if (cap === "conflict") return "conflict";
  return { ...body, max_output_tokens: cap };
}

export const openAiResponsesAdapter: ProtocolAdapter = {
  id: "openai-responses",
  defaultAuthScheme: "bearer",
  buildRequest: buildOpenAiResponsesRequest,
  parseJson: parseOpenAiResponsesJson,
  parseSse: (input: SseParseInput) => parseOpenAiResponsesSse(input),
  classifyStreamFrame: classifyResponsesStreamFrame,
  parseWireUsage: parseResponsesWireUsage,
  isCacheExclusiveUsage: (usage) =>
    isCacheExclusiveUsage(usage, "openai-responses"),
  estimateFramingTokens: (input) =>
    computeFramingTokens(input, { perMessageOverhead: 4, wrapperPerTool: 14 }),
  estimateMultimodalTokens: computeOpenAiMultimodalTokens,
  matchesRequestPath: (pathname) => pathname.endsWith("/responses"),
  capOutputTokens: capResponsesOutputTokens,
};

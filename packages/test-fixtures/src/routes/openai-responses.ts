import { extractLastText, VALID_SIG, type MockRouteContext } from "../modes.ts";
import { solvePrompt } from "../prompt-solver.ts";
import {
  applyFakeStreamingDelay,
  resolveToolTriggers,
  splitTextIntoStreamChunks,
} from "../tool-triggers.ts";

export async function handleOpenAiResponses(
  ctx: MockRouteContext,
  body: Record<string, unknown>,
  reqIndex: number,
): Promise<Response> {
  const model = String(body.model ?? "gpt-5");
  const input = body.input;
  const inputArr = Array.isArray(input)
    ? (input as Array<Record<string, unknown>>)
    : [];
  const rawStr = JSON.stringify(input ?? "");
  const lastText =
    typeof input === "string" ? input : extractLastText(inputArr);
  const isLongTurn = inputArr.length >= 3 && rawStr.length > 4000;
  const stream = Boolean(body.stream);
  const reasoning = body.reasoning as { effort?: string } | undefined;
  const maxTokens =
    typeof body.max_output_tokens === "number" ? body.max_output_tokens : 512;

  // Validate tampered encrypted_content replay
  const replayedReasoning = inputArr.find(
    (i) => i.type === "reasoning" && typeof i.encrypted_content === "string",
  );
  if (
    replayedReasoning &&
    replayedReasoning.encrypted_content !== VALID_SIG &&
    ctx.mode !== "accept_tampered_signature"
  ) {
    return Response.json(
      {
        error: {
          message: "Invalid encrypted_content reasoning signature",
          type: "invalid_request_error",
        },
      },
      { status: 400 },
    );
  }

  let cacheRead = 0;
  if (
    typeof body.instructions === "string" &&
    body.instructions.length > 3000
  ) {
    const { cacheHit } = await ctx.applyCacheTiming(
      `resp:${body.instructions.slice(0, 200)}`,
    );
    if (cacheHit) cacheRead = 1800;
  }

  const tools = Array.isArray(body.tools) ? body.tools : [];
  const toolChoiceNone = body.tool_choice === "none";
  const hasWebSearch = tools.some(
    (t) =>
      t &&
      typeof t === "object" &&
      String((t as Record<string, unknown>).type ?? "").startsWith(
        "web_search",
      ),
  );
  const hasRespToolOutput = inputArr.some(
    (i) => i.type === "function_call_output",
  );
  const triggers = resolveToolTriggers({
    tools,
    lastText,
    hasToolResult: hasRespToolOutput,
    toolChoiceNone,
    forcePingTool: body.tool_choice === "required",
  });

  const thinkingText =
    reasoning && ctx.mode !== "ignore_thinking_effort"
      ? reasoning.effort === "high"
        ? "Detailed Responses reasoning chain calculating 48 km/h."
        : "Brief reasoning: 48."
      : "";
  const responsesSysText =
    typeof body.instructions === "string" ? body.instructions : "";
  const prevId =
    typeof body.previous_response_id === "string"
      ? body.previous_response_id
      : undefined;
  const recalledToken = prevId ? ctx.storedResponses.get(prevId) : undefined;
  if (body.store === true && lastText.includes("STATE_7492")) {
    ctx.storedResponses.set(`resp_${reqIndex}`, "STATE_7492");
  }
  const text = triggers.anyTool
    ? ""
    : recalledToken
      ? recalledToken
      : solvePrompt({
          mode: ctx.mode,
          prompt: lastText,
          isLongTurn,
          model,
          reqIndex,
          systemText: responsesSysText,
          fullHistoryText: rawStr,
        });
  const { inTok, outTok, thinkTok } = ctx.computeUsage(
    rawStr.length,
    text.length,
    thinkingText.length,
    { promptText: lastText, outputText: text, model },
  );
  const encrypted =
    reasoning &&
    ctx.mode !== "drop_thinking_signature" &&
    ctx.mode !== "ignore_thinking_effort"
      ? VALID_SIG
      : undefined;
  const isTrunc = maxTokens <= 16 && lastText.includes("500-word");
  const status =
    isTrunc && ctx.mode !== "wrong_finish_reason" ? "incomplete" : "completed";
  const incompleteDetails =
    status === "incomplete" ? { reason: "max_output_tokens" } : undefined;

  const output: unknown[] = [];
  if (thinkingText || encrypted) {
    output.push({
      type: "reasoning",
      id: `rs_${reqIndex}`,
      ...(encrypted ? { encrypted_content: encrypted } : {}),
      summary: thinkingText
        ? [{ type: "summary_text", text: thinkingText }]
        : [],
    });
  }
  if (hasWebSearch) {
    output.push({
      type: "web_search_call",
      id: `ws_${reqIndex}`,
      status: "completed",
    });
  }
  if (triggers.wantParallelTools) {
    output.push({
      type: "function_call",
      id: "fc_1",
      call_id: "call_w1",
      name: "get_weather",
      arguments:
        ctx.mode === "broken_tool_json" ? '{"city":' : '{"city":"Tokyo"}',
    });
    if (tools.length >= 2) {
      output.push({
        type: "function_call",
        id: "fc_2",
        call_id: "call_t1",
        name: "get_time",
        arguments: '{"timezone":"Asia/Tokyo"}',
      });
    }
  } else if (triggers.wantFetchTicket) {
    output.push({
      type: "function_call",
      id: "fc_fetch_tkt",
      call_id: "call_fetch_tkt_8841",
      name: "fetch_ticket",
      arguments: '{"ticket_id":"TKT-8841"}',
    });
  } else if (triggers.wantInspectArtifact) {
    output.push({
      type: "function_call",
      id: "fc_art_32k",
      call_id: "call_art_32k",
      name: "inspect_artifact",
      arguments: '{"id":"art_32k"}',
    });
  } else if (triggers.wantPingTool) {
    output.push({
      type: "function_call",
      id: "fc_ping",
      call_id: "call_ping_1",
      name: "ping_service",
      arguments: '{"service":"auth"}',
    });
  } else if (triggers.sandboxWrite) {
    output.push({
      type: "function_call",
      id: "fc_fix1",
      call_id: "call_fix_1",
      name: "write_file",
      arguments: JSON.stringify(triggers.sandboxWrite),
    });
  } else if (triggers.wantLookupTool) {
    output.push({
      type: "function_call",
      id: "fc_rate",
      call_id: "call_rate_1",
      name: "lookup_rate",
      arguments: '{"code":"USD_CNY"}',
    });
  } else {
    output.push({
      type: "message",
      id: `msg_${reqIndex}`,
      role: "assistant",
      content: [
        {
          type: "output_text",
          text,
          ...(hasWebSearch
            ? {
                annotations: [
                  {
                    type: "url_citation",
                    url: "https://developer.mozilla.org/en-US/docs/Web/HTTP/Status/200",
                    title: "200 OK - HTTP",
                  },
                ],
              }
            : {}),
        },
      ],
    });
  }

  const usageObj = {
    input_tokens: inTok,
    output_tokens: outTok + thinkTok,
    total_tokens: inTok + outTok + thinkTok,
    ...(cacheRead > 0
      ? { input_tokens_details: { cached_tokens: cacheRead } }
      : {}),
    ...(thinkTok > 0
      ? { output_tokens_details: { reasoning_tokens: thinkTok } }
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
        controller.enqueue(
          enc.encode(
            `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: `resp_${reqIndex}`, model } })}\n\n`,
          ),
        );
        if (triggers.wantParallelTools || triggers.sandboxWrite) {
          for (const item of output as Array<Record<string, unknown>>) {
            if (item.type === "function_call") {
              controller.enqueue(
                enc.encode(
                  `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", item })}\n\n`,
                ),
              );
            }
          }
        } else if (ctx.mode === "fake_streaming") {
          controller.enqueue(
            enc.encode(
              `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: text })}\n\n`,
            ),
          );
        } else {
          for (const slice of splitTextIntoStreamChunks(text)) {
            controller.enqueue(
              enc.encode(
                `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: slice })}\n\n`,
              ),
            );
          }
        }
        if (ctx.mode !== "missing_done") {
          controller.enqueue(
            enc.encode(
              `event: response.completed\ndata: ${JSON.stringify({
                type: "response.completed",
                response: {
                  id: `resp_${reqIndex}`,
                  model,
                  status,
                  incomplete_details: incompleteDetails,
                  output,
                  usage: usageObj,
                },
              })}\n\n`,
            ),
          );
        }
        controller.close();
      },
    });
    return new Response(s, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  }

  return Response.json({
    id: `resp_${reqIndex}`,
    model,
    status,
    incomplete_details: incompleteDetails,
    output,
    output_text: text,
    usage: usageObj,
  });
}

import { extractLastText, VALID_SIG, type MockRouteContext } from "../modes.ts";
import { solvePrompt } from "../prompt-solver.ts";
import {
  applyFakeStreamingDelay,
  applyStopSequences,
  resolveToolTriggers,
  splitTextIntoStreamChunks,
} from "../tool-triggers.ts";

export async function handleAnthropicMessages(
  ctx: MockRouteContext,
  body: Record<string, unknown>,
  reqIndex: number,
): Promise<Response> {
  const model = String(body.model ?? "claude-opus-4-6");
  const messages = (Array.isArray(body.messages) ? body.messages : []) as Array<
    Record<string, unknown>
  >;
  const rawStr = JSON.stringify(messages);
  const lastText = extractLastText(messages);
  const isLongTurn = messages.length >= 3 && rawStr.length > 4000;
  const stream = Boolean(body.stream);
  const thinkingCfg = body.thinking as
    { type?: string; budget_tokens?: number } | undefined;
  const maxTokens = typeof body.max_tokens === "number" ? body.max_tokens : 512;

  // Validate replayed thinking.signature
  for (const msg of messages) {
    if (Array.isArray(msg.content)) {
      for (const blk of msg.content as Array<Record<string, unknown>>) {
        if (
          blk.type === "thinking" &&
          typeof blk.signature === "string" &&
          blk.signature.length > 0 &&
          blk.signature !== VALID_SIG &&
          ctx.mode !== "accept_tampered_signature"
        ) {
          return Response.json(
            {
              type: "error",
              error: {
                type: "invalid_request_error",
                message: "Invalid thinking block signature",
              },
            },
            { status: 400 },
          );
        }
      }
    }
  }

  let cacheCreate = 0;
  let cacheRead = 0;
  const sysRaw =
    typeof body.system === "string"
      ? body.system
      : JSON.stringify(body.system ?? "");
  if (sysRaw.length > 3000) {
    const { cacheHit } = await ctx.applyCacheTiming(
      `ant:${sysRaw.slice(0, 200)}`,
    );
    if (cacheHit) cacheRead = 1900;
    else cacheCreate = 1900;
  }

  const tools = Array.isArray(body.tools) ? body.tools : [];
  const tcObj =
    body.tool_choice && typeof body.tool_choice === "object"
      ? (body.tool_choice as Record<string, unknown>)
      : undefined;
  const toolChoiceNone = tcObj?.type === "none";
  const stopSeqs = Array.isArray(body.stop_sequences)
    ? body.stop_sequences.filter((s): s is string => typeof s === "string")
    : [];
  const hasWebSearch = tools.some(
    (t) =>
      t &&
      typeof t === "object" &&
      String((t as Record<string, unknown>).type ?? "").startsWith(
        "web_search",
      ),
  );
  const hasAntToolResult = rawStr.includes("tool_result");
  const triggers = resolveToolTriggers({
    tools,
    lastText,
    hasToolResult: hasAntToolResult,
    toolChoiceNone,
    forcePingTool: tcObj?.type === "any",
  });

  const thinkingText =
    thinkingCfg?.type === "enabled" && ctx.mode !== "ignore_thinking_effort"
      ? (thinkingCfg.budget_tokens ?? 1024) > 2048
        ? "Deep extended thinking chain exploring harmonic mean carefully => 48 km/h."
        : "Short thinking => 48."
      : "";
  const sig =
    thinkingCfg?.type === "enabled" && ctx.mode !== "drop_thinking_signature"
      ? VALID_SIG
      : undefined;

  const rawText = triggers.anyTool
    ? ""
    : solvePrompt({
        mode: ctx.mode,
        prompt: lastText,
        isLongTurn,
        model,
        reqIndex,
        systemText: sysRaw,
        fullHistoryText: rawStr,
      });
  const text = applyStopSequences(rawText, stopSeqs);
  const { inTok, outTok, thinkTok } = ctx.computeUsage(
    rawStr.length,
    text.length,
    thinkingText.length,
    { promptText: lastText, outputText: text, model },
  );
  const stopReason = triggers.anyTool
    ? "tool_use"
    : maxTokens <= 16 && lastText.includes("500-word")
      ? ctx.mode === "wrong_finish_reason"
        ? "end_turn"
        : "max_tokens"
      : "end_turn";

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
            `event: message_start\ndata: ${JSON.stringify({
              type: "message_start",
              message: {
                id: `msg_${reqIndex}`,
                type: "message",
                role: "assistant",
                model,
                usage: {
                  input_tokens: inTok,
                  cache_creation_input_tokens: cacheCreate,
                  cache_read_input_tokens: cacheRead,
                },
              },
            })}\n\n`,
          ),
        );

        let idx = 0;
        if (thinkingText) {
          controller.enqueue(
            enc.encode(
              `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: idx, content_block: { type: "thinking", thinking: "" } })}\n\n`,
            ),
          );
          controller.enqueue(
            enc.encode(
              `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: idx, delta: { type: "thinking_delta", thinking: thinkingText } })}\n\n`,
            ),
          );
          if (sig) {
            controller.enqueue(
              enc.encode(
                `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: idx, delta: { type: "signature_delta", signature: sig } })}\n\n`,
              ),
            );
          }
          controller.enqueue(
            enc.encode(
              `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: idx })}\n\n`,
            ),
          );
          idx += 1;
        }

        if (triggers.wantParallelTools) {
          const p1 =
            ctx.mode === "broken_tool_json" ? '{"city":' : '{"city":"Tokyo"}';
          enqueueAnthropicToolUseBlock(
            controller,
            enc,
            idx,
            "toolu_1",
            "get_weather",
            p1,
          );
          if (tools.length >= 2) {
            idx += 1;
            enqueueAnthropicToolUseBlock(
              controller,
              enc,
              idx,
              "toolu_2",
              "get_time",
              '{"timezone":"Asia/Tokyo"}',
            );
          }
        } else if (triggers.sandboxWrite) {
          enqueueAnthropicToolUseBlock(
            controller,
            enc,
            idx,
            "toolu_fix1",
            "write_file",
            JSON.stringify(triggers.sandboxWrite),
          );
        } else {
          controller.enqueue(
            enc.encode(
              `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: idx, content_block: { type: "text", text: "" } })}\n\n`,
            ),
          );
          const slices =
            ctx.mode === "fake_streaming"
              ? [text]
              : splitTextIntoStreamChunks(text);
          for (const slice of slices) {
            controller.enqueue(
              enc.encode(
                `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: idx, delta: { type: "text_delta", text: slice } })}\n\n`,
              ),
            );
          }
          controller.enqueue(
            enc.encode(
              `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: idx })}\n\n`,
            ),
          );
        }

        controller.enqueue(
          enc.encode(
            `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: stopReason }, usage: { output_tokens: outTok + thinkTok } })}\n\n`,
          ),
        );
        if (ctx.mode !== "missing_done") {
          controller.enqueue(
            enc.encode(
              `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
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

  const content: unknown[] = [];
  if (thinkingText) {
    content.push({
      type: "thinking",
      thinking: thinkingText,
      ...(sig ? { signature: sig } : {}),
    });
  }
  if (hasWebSearch) {
    content.push({
      type: "server_tool_use",
      id: `srvtoolu_${reqIndex}`,
      name: "web_search",
      input: { query: "HTTP status 200" },
    });
  }
  if (triggers.wantFetchTicket) {
    content.push({
      type: "tool_use",
      id: "toolu_fetch_tkt_8841",
      name: "fetch_ticket",
      input: { ticket_id: "TKT-8841" },
    });
  } else if (triggers.wantInspectArtifact) {
    content.push({
      type: "tool_use",
      id: "toolu_art_32k",
      name: "inspect_artifact",
      input: { id: "art_32k" },
    });
  } else if (triggers.wantLookupTool) {
    content.push({
      type: "tool_use",
      id: "toolu_rate_1",
      name: "lookup_rate",
      input: { code: "USD_CNY" },
    });
  } else if (triggers.wantPingTool) {
    content.push({
      type: "tool_use",
      id: "toolu_ping_1",
      name: "ping_service",
      input: { service: "auth" },
    });
  } else if (text.length > 0) {
    content.push({
      type: "text",
      text,
      ...(hasWebSearch
        ? {
            citations: [
              {
                type: "web_search_result_location",
                url: "https://developer.mozilla.org/en-US/docs/Web/HTTP/Status/200",
                title: "200 OK - HTTP",
              },
            ],
          }
        : {}),
    });
  }

  return Response.json({
    id: `msg_${reqIndex}`,
    type: "message",
    role: "assistant",
    model,
    content,
    stop_reason: stopReason,
    usage: {
      input_tokens: inTok,
      output_tokens: outTok + thinkTok,
      cache_creation_input_tokens: cacheCreate,
      cache_read_input_tokens: cacheRead,
    },
  });
}

function enqueueAnthropicToolUseBlock(
  controller: ReadableStreamDefaultController<Uint8Array>,
  enc: TextEncoder,
  index: number,
  id: string,
  name: string,
  partialJson: string,
): void {
  controller.enqueue(
    enc.encode(
      `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index, content_block: { type: "tool_use", id, name, input: {} } })}\n\n`,
    ),
  );
  controller.enqueue(
    enc.encode(
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: partialJson } })}\n\n`,
    ),
  );
  controller.enqueue(
    enc.encode(
      `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index })}\n\n`,
    ),
  );
}

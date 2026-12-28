import { createTestPngBytes } from "@llmcheck/protocols";
import { extractLastText, VALID_SIG, type MockRouteContext } from "../modes.ts";
import { solvePrompt } from "../prompt-solver.ts";
import {
  applyFakeStreamingDelay,
  applyStopSequences,
  resolveToolTriggers,
  splitTextIntoStreamChunks,
} from "../tool-triggers.ts";

export async function handleGemini(
  ctx: MockRouteContext,
  path: string,
  body: Record<string, unknown>,
  reqIndex: number,
): Promise<Response> {
  const modelMatch = /\/models\/([^:]+):/.exec(path);
  const model = modelMatch
    ? decodeURIComponent(modelMatch[1]!)
    : "gemini-3-pro";
  const isStream = path.includes(":streamGenerateContent");
  const contents = (Array.isArray(body.contents) ? body.contents : []) as Array<
    Record<string, unknown>
  >;
  const rawStr = JSON.stringify(contents);
  const lastText = extractLastText(contents);
  const isLongTurn = contents.length >= 3 && rawStr.length > 4000;
  const genCfg = (body.generationConfig ?? {}) as Record<string, unknown>;
  const thinkingCfg = genCfg.thinkingConfig as
    { thinkingBudget?: number } | undefined;
  const maxTokens =
    typeof genCfg.maxOutputTokens === "number" ? genCfg.maxOutputTokens : 512;

  // Validate replayed thoughtSignature
  for (const c of contents) {
    if (Array.isArray(c.parts)) {
      for (const p of c.parts as Array<Record<string, unknown>>) {
        if (
          typeof p.thoughtSignature === "string" &&
          p.thoughtSignature !== VALID_SIG &&
          ctx.mode !== "accept_tampered_signature"
        ) {
          return Response.json(
            { error: { code: 400, message: "Invalid thoughtSignature" } },
            { status: 400 },
          );
        }
      }
    }
  }

  // Native Gemini image generation support
  if (
    Array.isArray(genCfg.responseModalities) &&
    genCfg.responseModalities.includes("IMAGE")
  ) {
    const png =
      ctx.mode === "corrupt_media"
        ? new Uint8Array(4)
        : createTestPngBytes(32, 32);
    return Response.json({
      modelVersion: model,
      candidates: [
        {
          content: {
            role: "model",
            parts: [
              {
                inlineData: {
                  mimeType: "image/png",
                  data: Buffer.from(png).toString("base64"),
                },
              },
            ],
          },
          finishReason: "STOP",
        },
      ],
    });
  }

  let cacheRead = 0;
  const sysRaw = JSON.stringify(body.systemInstruction ?? "");
  if (sysRaw.length > 3000) {
    const { cacheHit } = await ctx.applyCacheTiming(
      `gem:${sysRaw.slice(0, 200)}`,
    );
    if (cacheHit) cacheRead = 1800;
  }

  const tools = Array.isArray(body.tools) ? body.tools : [];
  const fnCallCfg =
    body.toolConfig &&
    typeof body.toolConfig === "object" &&
    (body.toolConfig as Record<string, unknown>).functionCallingConfig &&
    typeof (body.toolConfig as Record<string, unknown>)
      .functionCallingConfig === "object"
      ? ((body.toolConfig as Record<string, unknown>)
          .functionCallingConfig as Record<string, unknown>)
      : undefined;
  const toolChoiceNone = fnCallCfg?.mode === "NONE";
  const stopSeqs = Array.isArray(genCfg.stopSequences)
    ? genCfg.stopSequences.filter((s): s is string => typeof s === "string")
    : [];
  const hasGoogleSearch = tools.some(
    (t) => t && typeof t === "object" && "googleSearch" in (t as object),
  );
  const fnDecls = tools.flatMap((t) =>
    t &&
    typeof t === "object" &&
    Array.isArray((t as Record<string, unknown>).functionDeclarations)
      ? ((t as Record<string, unknown>).functionDeclarations as unknown[])
      : [],
  );
  const hasGemFnResp = rawStr.includes("functionResponse");
  const triggers = resolveToolTriggers({
    tools: fnDecls,
    lastText,
    hasToolResult: hasGemFnResp,
    toolChoiceNone,
    forcePingTool: fnCallCfg?.mode === "ANY",
  });

  const thinkingText =
    thinkingCfg && ctx.mode !== "ignore_thinking_effort"
      ? (thinkingCfg.thinkingBudget ?? 1024) > 2048
        ? "Extended Gemini reasoning trace deriving 48 km/h."
        : "Short thought: 48."
      : "";
  const sig =
    thinkingCfg && ctx.mode !== "drop_thinking_signature"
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
  const finishReason =
    maxTokens <= 16 && lastText.includes("500-word")
      ? ctx.mode === "wrong_finish_reason"
        ? "STOP"
        : "MAX_TOKENS"
      : "STOP";

  const parts: unknown[] = [];
  if (thinkingText) {
    parts.push({
      thought: true,
      text: thinkingText,
      ...(sig ? { thoughtSignature: sig } : {}),
    });
  }
  if (triggers.wantParallelTools) {
    parts.push({
      functionCall: { name: "get_weather", args: { city: "Tokyo" } },
      ...(sig ? { thoughtSignature: sig } : {}),
    });
    if (fnDecls.length >= 2) {
      parts.push({
        functionCall: { name: "get_time", args: { timezone: "Asia/Tokyo" } },
      });
    }
  } else if (triggers.wantFetchTicket) {
    parts.push({
      functionCall: {
        name: "fetch_ticket",
        args: { ticket_id: "TKT-8841" },
      },
    });
  } else if (triggers.wantInspectArtifact) {
    parts.push({
      functionCall: {
        name: "inspect_artifact",
        args: { id: "art_32k" },
      },
    });
  } else if (triggers.wantPingTool) {
    parts.push({
      functionCall: { name: "ping_service", args: { service: "auth" } },
      ...(sig ? { thoughtSignature: sig } : {}),
    });
  } else if (triggers.sandboxWrite) {
    parts.push({
      functionCall: {
        name: "write_file",
        args: triggers.sandboxWrite,
      },
      ...(sig ? { thoughtSignature: sig } : {}),
    });
  } else if (triggers.wantLookupTool) {
    parts.push({
      functionCall: { name: "lookup_rate", args: { code: "USD_CNY" } },
      ...(sig ? { thoughtSignature: sig } : {}),
    });
  } else if (text.length > 0) {
    parts.push({ text });
  }

  const payload = {
    responseId: `gem_${reqIndex}`,
    modelVersion: model,
    candidates: [
      {
        content: { role: "model", parts },
        finishReason,
        ...(hasGoogleSearch
          ? {
              groundingMetadata: {
                groundingChunks: [
                  {
                    web: {
                      uri: "https://developer.mozilla.org/en-US/docs/Web/HTTP/Status/200",
                      title: "200 OK - HTTP",
                    },
                  },
                ],
              },
            }
          : {}),
      },
    ],
    usageMetadata: {
      promptTokenCount: inTok,
      candidatesTokenCount: outTok,
      thoughtsTokenCount: thinkTok,
      cachedContentTokenCount: cacheRead,
      totalTokenCount: inTok + outTok + thinkTok,
    },
  };

  if (isStream) {
    await applyFakeStreamingDelay(ctx.mode);
    const enc = new TextEncoder();
    const s = new ReadableStream<Uint8Array>({
      start: (controller) => {
        if (lastText.includes("Keepalive hygiene probe")) {
          controller.enqueue(enc.encode(": keepalive\n\n"));
        }
        if (
          ctx.mode !== "fake_streaming" &&
          !triggers.wantParallelTools &&
          !triggers.sandboxWrite &&
          !triggers.wantLookupTool &&
          text.length > 40
        ) {
          const chunks = splitTextIntoStreamChunks(text);
          for (let i = 0; i < chunks.length; i++) {
            const isLast = i === chunks.length - 1;
            const chunkParts: unknown[] = [];
            if (i === 0 && thinkingText) {
              chunkParts.push({
                thought: true,
                text: thinkingText,
                ...(sig ? { thoughtSignature: sig } : {}),
              });
            }
            chunkParts.push({ text: chunks[i] });
            controller.enqueue(
              enc.encode(
                `data: ${JSON.stringify({
                  responseId: `gem_${reqIndex}`,
                  modelVersion: model,
                  candidates: [
                    {
                      content: { role: "model", parts: chunkParts },
                      ...(isLast ? { finishReason } : {}),
                    },
                  ],
                  ...(isLast ? { usageMetadata: payload.usageMetadata } : {}),
                })}\n\n`,
              ),
            );
          }
        } else {
          controller.enqueue(
            enc.encode(`data: ${JSON.stringify(payload)}\n\n`),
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

  return Response.json(payload);
}

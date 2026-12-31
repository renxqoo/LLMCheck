import { describe, expect, test } from "bun:test";
import {
  effectiveOutputTokens,
  mergeUsage,
  synthesizeWaterfallFromWires,
  type WireExchange,
} from "@llmcheck/spec";
import {
  anthropicMessagesAdapter,
  computeLatencyWaterfall,
  computeVerifiedCacheSavingsPct,
  executeRawProtocolRequest,
  extractUsageFromWires,
  HfBpeTokenizer,
  openAiChatAdapter,
  openAiResponsesAdapter,
} from "../src/index.ts";

describe("Data accuracy & measurement regressions (protocols + spec)", () => {
  test("C1a & C1b: decodeTps and tpotMs handle Anthropic extended thinking and OpenAI opaque reasoning accurately", () => {
    // C1a: Anthropic Extended Thinking (thinking frames streamed, reasoningTokens omitted by API)
    // Total generation window = ttfr(500ms) -> total(21_500ms) = 21_000ms for 2100 output tokens -> 100 tok/s, NOT 2100 tok/s!
    const anthropicFrames = [
      {
        seq: 0,
        receivedAtMs: 500,
        deltaMs: 100,
        event: "content_block_delta",
        data: JSON.stringify({
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: "Step 1..." },
        }),
        isComment: false,
        byteLength: 80,
      },
      {
        seq: 1,
        receivedAtMs: 20_500,
        deltaMs: 20_000,
        event: "content_block_delta",
        data: JSON.stringify({
          type: "content_block_delta",
          index: 1,
          delta: { type: "text_delta", text: "Final " },
        }),
        isComment: false,
        byteLength: 70,
      },
      {
        seq: 2,
        receivedAtMs: 21_500,
        deltaMs: 1000,
        event: "content_block_delta",
        data: JSON.stringify({
          type: "content_block_delta",
          index: 1,
          delta: { type: "text_delta", text: "answer." },
        }),
        isComment: false,
        byteLength: 70,
      },
    ];
    const anthropicWf = computeLatencyWaterfall({
      protocol: "anthropic-messages",
      ttfbMs: 400,
      ttftMs: 500,
      totalMs: 21_500,
      frames: anthropicFrames,
      usage: {
        inputTokens: 1000,
        outputTokens: 2100,
      },
      outputTextLength: 13,
    });
    expect(anthropicWf.thinkingDurationMs).toBe(20_000);
    expect(anthropicWf.decodeTps).toBe(100);
    expect(anthropicWf.tpotMs).toBe(10);

    // C1b: OpenAI Opaque Reasoning (no thinking frames, reasoningTokens=2000 inside outputTokens=2050)
    // Visible decode window = 1000ms for 50 visible tokens -> 50 tok/s & 20ms/tok, NOT 2050 tok/s!
    const openaiFrames = [
      {
        seq: 0,
        receivedAtMs: 1000,
        deltaMs: 800,
        data: JSON.stringify({
          id: "c1",
          choices: [{ index: 0, delta: { content: "Visible " } }],
        }),
        isComment: false,
        byteLength: 60,
      },
      {
        seq: 1,
        receivedAtMs: 2000,
        deltaMs: 1000,
        data: JSON.stringify({
          id: "c1",
          choices: [{ index: 0, delta: { content: "output." } }],
        }),
        isComment: false,
        byteLength: 60,
      },
    ];
    const openaiWf = computeLatencyWaterfall({
      protocol: "openai-chat",
      ttfbMs: 200,
      ttftMs: 1000,
      totalMs: 2000,
      frames: openaiFrames,
      usage: {
        inputTokens: 500,
        outputTokens: 2050,
        reasoningTokens: 2000,
      },
      outputTextLength: 15,
    });
    expect(openaiWf.decodeTps).toBe(50);
    expect(openaiWf.tpotMs).toBe(20);

    // C2 control-frame-only SSE stream must leave ttftMs undefined (never fabricate from raw first chunk)
    const emptySseWf = computeLatencyWaterfall({
      protocol: "openai-chat",
      ttfbMs: 40,
      ttftMs: 45,
      totalMs: 200,
      frames: [
        {
          seq: 0,
          receivedAtMs: 45,
          deltaMs: 45,
          data: JSON.stringify({
            id: "c-empty",
            choices: [{ index: 0, delta: { role: "assistant" } }],
          }),
          isComment: false,
          byteLength: 55,
        },
      ],
      usage: { inputTokens: 10, outputTokens: 0 },
      outputTextLength: 0,
    });
    expect(emptySseWf.ttftMs).toBeUndefined();
  });

  test("C2: raw-client SSE ttftMs reflects first token (ignoring control frames) and non-stream JSON leaves ttftMs undefined", async () => {
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { stream?: boolean };
        if (!body.stream) {
          await Bun.sleep(25);
          return Response.json({
            id: "chatcmpl-nonstream",
            model: "gpt-4o",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "OK" },
                finish_reason: "stop",
              },
            ],
            usage: {
              prompt_tokens: 10,
              completion_tokens: 2,
              total_tokens: 12,
            },
          });
        }
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          async start(controller) {
            // Control frame arrives immediately (TTFB ~ 5ms)
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({
                  id: "chatcmpl-sse",
                  model: "gpt-4o",
                  choices: [{ index: 0, delta: { role: "assistant" } }],
                })}\n\n`,
              ),
            );
            // Model prefill pause before first content token
            await Bun.sleep(120);
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({
                  id: "chatcmpl-sse",
                  model: "gpt-4o",
                  choices: [{ index: 0, delta: { content: "Hello" } }],
                })}\n\n`,
              ),
            );
            await Bun.sleep(20);
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({
                  id: "chatcmpl-sse",
                  model: "gpt-4o",
                  choices: [
                    {
                      index: 0,
                      delta: { content: " world" },
                      finish_reason: "stop",
                    },
                  ],
                  usage: {
                    prompt_tokens: 10,
                    completion_tokens: 4,
                    total_tokens: 14,
                  },
                })}\n\n`,
              ),
            );
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          },
        });
        return new Response(stream, {
          headers: { "content-type": "text/event-stream" },
        });
      },
    });

    try {
      const nonStream = await executeRawProtocolRequest(
        server.url.origin,
        "sk-local-test",
        {
          protocol: "openai-chat",
          model: "gpt-4o",
          messages: [{ role: "user", content: "hi" }],
          stream: false,
        },
      );
      expect(nonStream.ok).toBe(true);
      expect(nonStream.ttftMs).toBeUndefined();
      expect(nonStream.waterfall?.ttftMs).toBeUndefined();

      const streamed = await executeRawProtocolRequest(
        server.url.origin,
        "sk-local-test",
        {
          protocol: "openai-chat",
          model: "gpt-4o",
          messages: [{ role: "user", content: "hi" }],
          stream: true,
        },
      );
      expect(streamed.ok).toBe(true);
      expect(streamed.ttftMs).toBeDefined();
      // First real token arrived after >= 100ms sleep, well after initial control frame TTFB
      expect(streamed.ttftMs!).toBeGreaterThanOrEqual(90);
      expect(streamed.ttftMs).toBe(streamed.waterfall?.ttftMs);
    } finally {
      await server.stop(true);
    }
  });

  test("M1: Anthropic cached prefillTps, Anthropic SSE totalTokens recompute, and Gemini effectiveOutputTokens", () => {
    // Anthropic cached prefillTps uses effectiveInputTokens (24 + 6000 = 6024), NOT raw 24
    const wf = computeLatencyWaterfall({
      protocol: "anthropic-messages",
      ttfbMs: 500,
      ttftMs: 1000,
      totalMs: 2000,
      usage: {
        inputTokens: 24,
        cacheReadInputTokens: 6000,
        outputTokens: 100,
      },
      outputTextLength: 100,
    });
    expect(wf.prefillTps).toBe(6024);

    // Gemini effectiveOutputTokens adds thoughtsTokenCount even when totalTokens is omitted
    expect(
      effectiveOutputTokens(
        { inputTokens: 100, outputTokens: 200, reasoningTokens: 1300 },
        "gemini-generate",
      ),
    ).toBe(1500);

    // Anthropic extractUsageFromWires recomputes totalTokens across message_start + message_delta
    // and message_delta input_tokens=0 does NOT overwrite message_start input_tokens
    const anthWire: WireExchange = {
      id: "w-anth-1",
      runId: "r-1",
      caseId: "c-1",
      protocol: "anthropic-messages",
      traceMode: "compact",
      method: "POST",
      urlRedacted: "http://localhost/v1/messages",
      requestHeaders: {},
      requestBodyPreview: "",
      requestBodyTruncated: false,
      requestByteLength: 50,
      statusCode: 200,
      responseHeaders: { "content-type": "text/event-stream" },
      responseBodyPreview: "",
      responseBodyTruncated: false,
      responseByteLength: 300,
      sseFrames: [
        {
          seq: 0,
          receivedAtMs: 10,
          deltaMs: 10,
          event: "message_start",
          data: JSON.stringify({
            type: "message_start",
            message: {
              id: "msg_1",
              model: "claude-sonnet-4-6",
              usage: {
                input_tokens: 1000,
                cache_read_input_tokens: 2000,
                output_tokens: 1,
              },
            },
          }),
          isComment: false,
          byteLength: 100,
        },
        {
          seq: 1,
          receivedAtMs: 100,
          deltaMs: 90,
          event: "message_delta",
          data: JSON.stringify({
            type: "message_delta",
            delta: { stop_reason: "end_turn" },
            usage: {
              input_tokens: 0,
              output_tokens: 500,
            },
          }),
          isComment: false,
          byteLength: 80,
        },
      ],
      sseStats: {
        isEventStream: true,
        frameCount: 2,
        commentCount: 0,
        hasDoneSentinel: false,
        utf8ReplacementCount: 0,
        invalidJsonFrames: 0,
        stallCount: 0,
        totalStallMs: 0,
        abortedByClient: false,
        abortedMidStream: false,
      },
      timings: {
        startedAtMs: 0,
        completedAtMs: 100,
        totalMs: 100,
        chunkCount: 2,
      },
      createdAt: "2026-12-31T00:00:00Z",
    };

    const extracted = extractUsageFromWires([anthWire]);
    expect(extracted.inputTokens).toBe(1000);
    expect(extracted.cacheReadInputTokens).toBe(2000);
    expect(extracted.outputTokens).toBe(500);
    expect(extracted.totalTokens).toBe(3500);

    // Direct Anthropic adapter message_delta must also not clobber inputTokens with 0
    const parsed = anthropicMessagesAdapter.parseSse({
      statusCode: 200,
      frames: anthWire.sseFrames,
      utf8Corrupted: false,
      invalidJsonFrames: 0,
      abortedEarly: false,
      rawBodyText: "",
      headers: {},
      totalMs: 100,
    });
    expect(parsed.usage.inputTokens).toBe(1000);
    expect(parsed.usage.outputTokens).toBe(500);
    expect(parsed.usage.totalTokens).toBe(3500);
  });

  test("M2: synthesizeWaterfallFromWires pools ITL samples uniformly so itlP50Ms <= itlP95Ms <= maxItlMs", () => {
    const makeWire = (
      id: string,
      deltas: number[],
      ttftMs: number,
    ): WireExchange => {
      let t = ttftMs;
      const frames = [
        {
          seq: 0,
          receivedAtMs: t,
          deltaMs: ttftMs,
          data: "{}",
          isComment: false,
          byteLength: 2,
        },
        ...deltas.map((d, idx) => {
          t += d;
          return {
            seq: idx + 1,
            receivedAtMs: t,
            deltaMs: d,
            data: "{}",
            isComment: false,
            byteLength: 2,
          };
        }),
      ];
      const sorted = [...deltas].sort((a, b) => a - b);
      return {
        id,
        runId: "r1",
        caseId: "c1",
        protocol: "gemini-generate",
        traceMode: "compact",
        method: "POST",
        urlRedacted:
          "http://localhost/v1beta/models/gemini:streamGenerateContent",
        requestHeaders: {},
        requestBodyPreview: "",
        requestBodyTruncated: false,
        requestByteLength: 10,
        statusCode: 200,
        responseHeaders: { "content-type": "text/event-stream" },
        responseBodyPreview: "",
        responseBodyTruncated: false,
        responseByteLength: 100,
        sseFrames: frames,
        sseStats: {
          isEventStream: true,
          frameCount: frames.length,
          commentCount: 0,
          hasDoneSentinel: false,
          utf8ReplacementCount: 0,
          invalidJsonFrames: 0,
          stallCount: 0,
          totalStallMs: 0,
          abortedByClient: false,
          abortedMidStream: false,
        },
        timings: {
          startedAtMs: 0,
          completedAtMs: t,
          totalMs: t,
          chunkCount: frames.length,
          ttfbMs: ttftMs - 5,
          ttftMs,
          avgItlMs: deltas.reduce((a, b) => a + b, 0) / deltas.length,
          p50ItlMs: sorted[Math.floor(sorted.length / 2)],
          p95ItlMs:
            sorted[
              Math.min(sorted.length - 1, Math.ceil(0.95 * sorted.length) - 1)
            ],
          maxItlMs: sorted[sorted.length - 1],
        },
        createdAt: "2026-12-31T00:00:00Z",
      };
    };

    // Short 2-frame wire with single 500ms gap + long 50-frame wire with 10ms gaps
    const wShort = makeWire("w-short", [500], 100);
    const wLong = makeWire("w-long", Array<number>(49).fill(10), 100);

    const wf = synthesizeWaterfallFromWires(
      [wShort, wLong],
      2000,
      { inputTokens: 100, outputTokens: 50, reasoningTokens: 450 },
      "gemini-generate",
      { hasThinkingFrames: true },
    );
    expect(wf).toBeDefined();
    expect(wf!.itlP50Ms!).toBeLessThanOrEqual(wf!.itlP95Ms!);
    expect(wf!.itlP95Ms!).toBeLessThanOrEqual(wf!.maxItlMs!);
    expect(wf!.itlP50Ms).toBe(10);
    expect(wf!.itlP95Ms).toBe(10);
    expect(wf!.maxItlMs).toBe(500);
    // Gemini effectiveOutputTokens = 50 + 450 = 500 over ~990ms decode when thinking frames streamed
    expect(wf!.decodeTps!).toBeGreaterThan(400);

    // C1b in synthesizeWaterfallFromWires: opaque reasoning (hasThinkingFrames=false) subtracts reasoningTokens!
    const opaqueWire = makeWire("w-opaque", [500, 500], 15_000);
    const opaqueWf = synthesizeWaterfallFromWires(
      [opaqueWire],
      16_000,
      { inputTokens: 500, outputTokens: 2050, reasoningTokens: 2000 },
      "openai-chat",
      { hasThinkingFrames: false },
    );
    expect(opaqueWf?.decodeTps).toBe(50);
    expect(opaqueWf?.tpotMs).toBe(20);

    // Missing TTFT on one of two streaming wires must NOT divide total input by only 1 wire's TTFT!
    const missingTtftWire: WireExchange = {
      ...wShort,
      id: "w-no-ttft",
      timings: { ...wShort.timings, ttftMs: undefined },
    };
    const partialTtftWf = synthesizeWaterfallFromWires(
      [wLong, missingTtftWire],
      2000,
      { inputTokens: 10_000, outputTokens: 50 },
      "openai-chat",
    );
    expect(partialTtftWf?.prefillTps).toBeUndefined();
  });

  test("M6: computeVerifiedCacheSavingsPct deducts Anthropic 1.25x cache write surcharge", () => {
    // 1 write (10k) + 2 reads (10k each) = 30k total effective input on Claude Sonnet 4.6
    // Without write surcharge: 20k * 0.9 / 30k = 60%
    // With 1.25x write surcharge: (20k * 0.9 - 10k * 0.25) / 30k = 15.5k / 30k = 51.7%
    const netSavings = computeVerifiedCacheSavingsPct([
      {
        model: "claude-sonnet-4-6",
        effectiveInputTokens: 30_000,
        reportedCacheReadTokens: 20_000,
        verifiedCacheReadTokens: 20_000,
        cacheCreationTokens: 10_000,
      },
    ]);
    expect(netSavings).toBe(51.7);

    // Write-heavy (10k write, 1k read, 11k total): net cost INCREASES (-14.5%, NOT +8.2%)
    const writeHeavy = computeVerifiedCacheSavingsPct([
      {
        model: "claude-sonnet-4-6",
        effectiveInputTokens: 11_000,
        reportedCacheReadTokens: 1_000,
        verifiedCacheReadTokens: 1_000,
        cacheCreationTokens: 10_000,
      },
    ]);
    expect(writeHeavy).toBeDefined();
    expect(writeHeavy!).toBeLessThan(0);
  });

  test("MINOR-11 & S3: Unigram byte_fallback order, chat tool-call outputChars, responses top_logprobs, and mergeUsage undefined preservation", () => {
    // Unigram byte_fallback preserves UTF-8 byte order for "中" (0xE4 0xB8 0xAD)
    const tok = new HfBpeTokenizer("test-unigram", {
      model: {
        type: "Unigram",
        byte_fallback: true,
        unk_id: 0,
        vocab: [
          ["<unk>", 0],
          ["\u2581", -1],
          ["<0xE4>", -2],
          ["<0xB8>", -2],
          ["<0xAD>", -2],
        ],
      },
    });
    const ids = tok.encode("中");
    expect(ids).toEqual([1, 2, 3, 4]);

    // OpenAI Chat stream frame classifier counts tool_calls[].function.arguments
    const toolCls = openAiChatAdapter.classifyStreamFrame?.({
      data: JSON.stringify({
        id: "c1",
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call_1",
                  function: { name: "lookup", arguments: '{"q":"hello"}' },
                },
              ],
            },
          },
        ],
      }),
      isComment: false,
    });
    expect(toolCls?.hasVisible).toBe(true);
    expect(toolCls?.outputChars).toBe('{"q":"hello"}'.length);

    // OpenAI Responses streaming extracts top_logprobs from response.output_text.delta
    const respParsed = openAiResponsesAdapter.parseSse({
      statusCode: 200,
      frames: [
        {
          event: "response.output_text.delta",
          data: JSON.stringify({
            type: "response.output_text.delta",
            delta: "blue",
            logprobs: [
              {
                token: "blue",
                logprob: -0.1,
                top_logprobs: [
                  { token: "blue", logprob: -0.1 },
                  { token: "red", logprob: -2.3 },
                ],
              },
            ],
          }),
          isComment: false,
        },
      ],
      utf8Corrupted: false,
      invalidJsonFrames: 0,
      abortedEarly: false,
      rawBodyText: "",
      headers: {},
      totalMs: 40,
    });
    expect(respParsed.logprobs?.length).toBe(1);
    expect(respParsed.logprobs?.[0]?.topLogprobs?.length).toBe(2);

    // S3: mergeUsage preserves undefined instead of fabricating 0
    expect(mergeUsage({}, {})).toEqual({});
    const merged = mergeUsage({ inputTokens: 10, outputTokens: 5 }, {});
    expect(merged.inputTokens).toBe(10);
    expect(merged.cacheReadInputTokens).toBeUndefined();
    expect(merged.reasoningTokens).toBeUndefined();
  });
});
